/**
 * Real-ledger fixture for daemon acceptance tests.
 *
 * Every test gets a real SQLite ledger in a fresh temporary directory outside the
 * repository, a controllable clock, and a manual heartbeat scheduler — no real timers,
 * no wall-clock waits. The daemon under test is the real `@safepulse/daemon/node`
 * implementation against the real ledger adapter; nothing is mocked.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';
import type { IntentRecord, ReconciliationEvidence, RetryAuthorization } from '@safepulse/schema';

import {
  createCoordinator,
  type AgentCoordinator,
  type DaemonCoordinator,
  type DaemonEffectGate,
  type DaemonGatePoint,
  type DaemonIpcOptions,
  type HeartbeatScheduler,
  type OperatorCoordinator,
} from '@safepulse/daemon/node';

export const FIXTURE_BASE_TIME = Date.parse('2026-02-01T10:00:00Z');
const CREATED_AT = '2026-02-01T10:00:00Z';
const DISPATCHED_AT = '2026-02-01T10:00:05Z';
const DIGEST = 'a'.repeat(64);
const ANCHOR = 'anchor-preflight-0001';
const NATURAL_KEY = 'github:acme/widgets:pull-request';
const TTL_MS = 15_000;

export function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

export function code<T>(result: LedgerResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

export interface TestClock {
  now(): number;
  advance(ms: number): void;
}

export interface ManualScheduler extends HeartbeatScheduler {
  /** True between a successful start() and the matching stop(). */
  readonly running: boolean;
  /** Number of start() calls. */
  readonly startCount: number;
  /** Number of stop() calls. */
  readonly stopCount: number;
  /** When set, the next start() throws and the flag clears itself. */
  failNextStart: boolean;
  /** When set, the next stop() throws and the flag clears itself. */
  failNextStop: boolean;
  /** Fires the registered tick, if any. */
  tick(): void;
}

function createClock(): TestClock {
  let now = FIXTURE_BASE_TIME;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createManualScheduler(): ManualScheduler {
  let tick: (() => void) | null = null;
  let running = false;
  let startCount = 0;
  let stopCount = 0;
  let failNextStart = false;
  let failNextStop = false;
  const scheduler: ManualScheduler = {
    // Closures over local state: no shared `this`, fully inspectable by tests.
    get running() {
      return running;
    },
    get startCount() {
      return startCount;
    },
    get stopCount() {
      return stopCount;
    },
    get failNextStart(): boolean {
      return failNextStart;
    },
    set failNextStart(value: boolean) {
      failNextStart = value;
    },
    get failNextStop(): boolean {
      return failNextStop;
    },
    set failNextStop(value: boolean) {
      failNextStop = value;
    },
    start: (_intervalMs: number, onTick: () => void): void => {
      // Mirror the real contract: starting twice without a stop is not legal.
      if (tick !== null) {
        throw new Error('scheduler already started');
      }
      startCount += 1;
      if (failNextStart) {
        failNextStart = false;
        throw new Error('scheduler refused to start');
      }
      tick = onTick;
      running = true;
    },
    stop: (): void => {
      stopCount += 1;
      if (failNextStop) {
        failNextStop = false;
        throw new Error('scheduler refused to stop');
      }
      tick = null;
      running = false;
    },
    tick: (): void => {
      tick?.();
    },
  };
  return scheduler;
}

interface GateRule {
  readonly predicate: (point: DaemonGatePoint) => boolean;
  triggered: boolean;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly hitResolve: () => void;
}

export interface ManualEffectGate extends DaemonEffectGate {
  readonly hits: readonly DaemonGatePoint[];
  holdNext(predicate: (point: DaemonGatePoint) => boolean): {
    readonly hit: Promise<void>;
    readonly release: () => void;
  };
  failNext(predicate: (point: DaemonGatePoint) => boolean): void;
  waitForHit(predicate: (point: DaemonGatePoint) => boolean): Promise<void>;
  releaseAll(): void;
}

function createManualEffectGate(): ManualEffectGate {
  const rules: GateRule[] = [];
  const hits: DaemonGatePoint[] = [];
  const hitWaiters: {
    readonly predicate: (point: DaemonGatePoint) => boolean;
    readonly resolve: () => void;
  }[] = [];

  function addRule(
    predicate: (point: DaemonGatePoint) => boolean,
  ): GateRule & { readonly hit: Promise<void> } {
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // A failNext rule rejects at registration, but the matching gate point may
    // only be reached after real async work (e.g. a listener bind). Marking the
    // rejection handled up front keeps it from surfacing as an unhandled
    // rejection in that gap; waitGate still observes it when the rule fires.
    promise.catch(() => undefined);
    let resolveHit!: () => void;
    const hit = new Promise<void>((resolve) => {
      resolveHit = resolve;
    });
    const rule: GateRule & { readonly hit: Promise<void> } = {
      predicate,
      triggered: false,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      hitResolve: resolveHit,
      hit,
    };
    rules.push(rule);
    return rule;
  }

  return {
    hits,
    async wait(point: DaemonGatePoint): Promise<void> {
      hits.push(point);
      for (const waiter of [...hitWaiters]) {
        if (waiter.predicate(point)) {
          hitWaiters.splice(hitWaiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      }
      const rule = rules.find((candidate) => !candidate.triggered && candidate.predicate(point));
      if (rule === undefined) {
        return;
      }
      rule.triggered = true;
      rule.hitResolve();
      await rule.promise;
    },
    holdNext(predicate) {
      const rule = addRule(predicate);
      return {
        hit: rule.hit,
        release: () => {
          rule.resolve();
        },
      };
    },
    failNext(predicate) {
      const rule = addRule(predicate);
      rule.reject(new Error('effect gate fault injected'));
    },
    async waitForHit(predicate) {
      if (hits.some(predicate)) {
        return;
      }
      await new Promise<void>((resolve) => {
        hitWaiters.push({ predicate, resolve });
      });
    },
    releaseAll() {
      for (const rule of rules) {
        rule.resolve();
      }
    },
  };
}

export interface FixtureOptions {
  readonly ownerId?: string;
  readonly quiescenceTimeoutMs?: number;
  /** Bound on the coordinator's internal waits; defaults to its production value. */
  readonly operationWaitTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  /** Overrides the coordinator clock; the fixture clock still drives the competitor. */
  readonly nowMs?: () => number;
  /** IPC transport configuration for the fixture's coordinator (E3.3 binder). */
  readonly ipc?: DaemonIpcOptions;
}

export interface DaemonFixture {
  readonly directory: string;
  readonly databasePath: string;
  readonly clock: TestClock;
  readonly scheduler: ManualScheduler;
  readonly gate: ManualEffectGate;
  readonly coordinator: DaemonCoordinator;
  readonly agent: AgentCoordinator;
  readonly operator: OperatorCoordinator;
  /**
   * Opens a second, independent owner on the same database after the fixture's clock has
   * advanced past the lease TTL. Use to force the coordinator's next fenced operation to
   * fail with `E_LEDGER_OWNERSHIP_LOST`. The competitor is closed by {@link DaemonFixture.cleanup}.
   */
  acquireCompetitor(): LedgerStore;
  /** Closes every competitor acquired so far, letting the daemon's next open go through. */
  releaseCompetitors(): Promise<void>;
  /** Closes the coordinator (if not already STOPPED) and the competitor, then removes the directory. */
  cleanup(): Promise<void>;
}

export function createDaemonFixture(options: FixtureOptions = {}): DaemonFixture {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-daemon-'));
  const databasePath = join(directory, 'ledger.db');
  const clock = createClock();
  const scheduler = createManualScheduler();
  const gate = createManualEffectGate();
  const ownerId = options.ownerId ?? 'daemon-test-owner';

  const created = createCoordinator({
    databasePath,
    ownerId,
    ...(options.quiescenceTimeoutMs === undefined
      ? {}
      : { quiescenceTimeoutMs: options.quiescenceTimeoutMs }),
    ...(options.operationWaitTimeoutMs === undefined
      ? {}
      : { operationWaitTimeoutMs: options.operationWaitTimeoutMs }),
    ...(options.heartbeatIntervalMs === undefined
      ? {}
      : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
    ...(options.ipc === undefined ? {} : { ipc: options.ipc }),
    nowMs: options.nowMs ?? (() => clock.now()),
    scheduler,
    effectGate: gate,
  });
  if (!created.ok) {
    throw new Error(`fixture could not create the coordinator: ${created.error.code}`);
  }

  const competitors: LedgerStore[] = [];

  const fixture: DaemonFixture = {
    directory,
    databasePath,
    clock,
    scheduler,
    gate,
    coordinator: created.value,
    agent: created.value.agent,
    operator: created.value.operator,
    releaseCompetitors: async (): Promise<void> => {
      for (const store of competitors.splice(0)) {
        try {
          await store.close();
        } catch {
          // Best-effort teardown: a competitor that is already gone must not wedge the fixture.
        }
      }
    },
    acquireCompetitor: (): LedgerStore => {
      clock.advance(TTL_MS + 1_000);
      const competitor = unwrap(
        openLedgerStore(
          {
            databasePath,
            ownership: {
              ownerId: 'competitor-owner',
              ttlMs: TTL_MS,
              heartbeatIntervalMs: 5_000,
              nowMs: () => clock.now(),
            },
          },
          CREATED_AT,
        ),
      );
      competitors.push(competitor);
      return competitor;
    },
    cleanup: async (): Promise<void> => {
      gate.releaseAll();
      try {
        await created.value.close();
      } catch {
        // Best-effort teardown: the coordinator may already be stopped or closing.
      }
      await fixture.releaseCompetitors();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  return fixture;
}

export interface IntentOptions {
  readonly intentId: string;
  readonly naturalKey?: string;
  readonly targetId?: string;
  readonly createdAt?: string;
}

/** Mirrors the ledger integration fixtures: a valid INTENT_PREPARED candidate. */
export function buildIntent(options: IntentOptions): IntentRecord {
  return {
    version: 1,
    intentId: options.intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: options.targetId ?? 'target-pr-0001',
        naturalKey: options.naturalKey ?? NATURAL_KEY,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: options.createdAt ?? CREATED_AT,
    updatedAt: options.createdAt ?? CREATED_AT,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

/**
 * Prepares an intent through the agent facade and records its dispatch start.
 * The result carries everything a settlement call needs.
 */
export async function prepareAndDispatch(
  agent: AgentCoordinator,
  options: IntentOptions & { readonly requestId?: string },
): Promise<{
  readonly intentId: string;
  readonly requestId: string;
  readonly recordVersion: number;
}> {
  const prepared = await agent.prepareIntent({
    candidate: buildIntent(options),
  });
  if (!prepared.ok) {
    throw new Error(`prepareIntent failed: ${prepared.error.code}`);
  }
  const requestId = options.requestId ?? `request-${options.intentId}`;
  const dispatched = await agent.recordDispatchStart(
    {
      intentId: options.intentId,
      expectedRecordVersion: prepared.value.recordVersion,
      dispatchedAt: DISPATCHED_AT,
    },
    { requestId },
  );
  if (!dispatched.ok) {
    throw new Error(`recordDispatchStart failed: ${dispatched.error.code}`);
  }
  return {
    intentId: options.intentId,
    requestId,
    recordVersion: dispatched.value.recordVersion,
  };
}

export const ISO = {
  created: CREATED_AT,
  dispatched: DISPATCHED_AT,
  probed: '2026-02-01T10:00:10Z',
  unknown: '2026-02-01T10:00:20Z',
  humanRequested: '2026-02-01T10:00:30Z',
  reconciled: '2026-02-01T10:01:00Z',
  authorized: '2026-02-01T10:02:00Z',
  resolved: '2026-02-01T10:02:00Z',
  retryCreated: '2026-02-01T10:03:00Z',
  recovered: '2026-02-01T10:04:00Z',
} as const;

const EVIDENCE_DIGEST = 'b'.repeat(64);

/** Absence evidence anchored to the fixture intent's pre-dispatch observation. */
export function absenceEvidence(evidenceId = 'evidence-absence-0001'): ReconciliationEvidence {
  return {
    evidenceId,
    kind: 'absence',
    adapter: 'github',
    probedAt: ISO.probed,
    absenceClassification: 'NOT_FOUND',
    evidenceDigest: EVIDENCE_DIGEST,
    anchorRef: ANCHOR,
  };
}

/** Commit evidence anchored to the fixture intent's pre-dispatch observation. */
export function commitEvidence(evidenceId = 'evidence-commit-0001'): ReconciliationEvidence {
  return {
    evidenceId,
    kind: 'commit',
    adapter: 'github',
    observedAt: ISO.probed,
    evidenceDigest: EVIDENCE_DIGEST,
    upstreamResourceId: null,
    provenance: 'AUTOMATED_PROBE',
    anchorRef: ANCHOR,
  };
}

/** Inconclusive evidence: proves neither commit nor absence. */
export function inconclusiveEvidence(
  evidenceId = 'evidence-inconclusive-0001',
): ReconciliationEvidence {
  return {
    evidenceId,
    kind: 'inconclusive',
    adapter: 'github',
    probedAt: ISO.probed,
    reason: 'RATE_LIMITED_429',
    upstreamStatus: 429,
    anchorRef: ANCHOR,
  };
}

/** A retry grant bound to exactly one superseding intent. */
export function retryGrant(options: {
  readonly authorizationId: string;
  readonly originalIntentId: string;
  readonly supersedingIntentId: string;
  readonly naturalKeys: readonly string[];
}): RetryAuthorization {
  return {
    authorizationId: options.authorizationId,
    originalIntentId: options.originalIntentId,
    originalTargetNaturalKeys: [...options.naturalKeys],
    operatorId: 'operator-oncall-1',
    authorizedAt: ISO.authorized,
    justification: 'proven absent by an operator',
    supersedingIntentId: options.supersedingIntentId,
  };
}

/**
 * Drives one intent to `UNKNOWN_OUTCOME` through the agent facade: prepare, record the
 * dispatch start, then mark the ambiguous outcome (which also settles the coordinator's
 * outstanding entry). Returns the ledger's current record version.
 */
export async function prepareToUnknown(
  agent: AgentCoordinator,
  options: IntentOptions,
): Promise<{ readonly intentId: string; readonly recordVersion: number }> {
  const dispatched = await prepareAndDispatch(agent, options);
  const unknown = await agent.markUnknownOutcome({
    intentId: dispatched.intentId,
    expectedRecordVersion: dispatched.recordVersion,
    occurredAt: ISO.unknown,
    cause: 'COMMAND_FAILED_NONZERO',
  });
  if (!unknown.ok) {
    throw new Error(`markUnknownOutcome failed: ${unknown.error.code}`);
  }
  return { intentId: dispatched.intentId, recordVersion: unknown.value.recordVersion };
}

/** Drives one intent all the way to `RECONCILED_ABSENT` through the agent facade. */
export async function prepareToReconciledAbsent(
  agent: AgentCoordinator,
  options: IntentOptions & { readonly evidenceId?: string },
): Promise<{ readonly intentId: string; readonly recordVersion: number }> {
  const unknown = await prepareToUnknown(agent, options);
  const reconciled = await agent.reconcileAbsent({
    intentId: unknown.intentId,
    expectedRecordVersion: unknown.recordVersion,
    evidence: absenceEvidence(options.evidenceId),
    occurredAt: ISO.reconciled,
  });
  if (!reconciled.ok) {
    throw new Error(`reconcileAbsent failed: ${reconciled.error.code}`);
  }
  return { intentId: unknown.intentId, recordVersion: reconciled.value.recordVersion };
}
