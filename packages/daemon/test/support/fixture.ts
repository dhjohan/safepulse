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
import type { IntentRecord } from '@safepulse/schema';

import {
  createCoordinator,
  type AgentCoordinator,
  type DaemonCoordinator,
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
      tick = null;
      running = false;
    },
    tick: (): void => {
      tick?.();
    },
  };
  return scheduler;
}

export interface FixtureOptions {
  readonly ownerId?: string;
  readonly quiescenceTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
}

export interface DaemonFixture {
  readonly directory: string;
  readonly databasePath: string;
  readonly clock: TestClock;
  readonly scheduler: ManualScheduler;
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
  const ownerId = options.ownerId ?? 'daemon-test-owner';

  const created = createCoordinator({
    databasePath,
    ownerId,
    ...(options.quiescenceTimeoutMs === undefined
      ? {}
      : { quiescenceTimeoutMs: options.quiescenceTimeoutMs }),
    ...(options.heartbeatIntervalMs === undefined
      ? {}
      : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
    nowMs: () => clock.now(),
    scheduler,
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
} as const;
