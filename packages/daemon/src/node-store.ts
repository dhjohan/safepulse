/**
 * `@safepulse/daemon/node` — the store-backed coordinator adapter.
 *
 * This is the only entrypoint allowed to touch a file or a Node built-in. The coordinator
 * drives the pure lifecycle model in `lifecycle-model.ts`; this file owns the effects the
 * model emits: opening and closing the ledger, running recovery, the heartbeat timer, and
 * the outstanding-dispatch set.
 *
 * Two rules are load-bearing and are not negotiable locally:
 *
 * 1. An `E_LEDGER_*` failure is returned unchanged. It is never translated into a daemon
 *    code, and it is never converted into success.
 * 2. The daemon never settles, promotes, or retries anything the model did not emit as an
 *    effect, and it never emits an effect the model did not request. The model decides;
 *    this adapter executes.
 */

import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_OWNERSHIP_TTL_MS,
  isValidHeartbeatCadence,
  LEDGER_SCHEMA_VERSION,
} from '@safepulse/ledger';
import type {
  CommitRequest,
  EvidenceCommandRequest,
  GetIntentRequest,
  HumanResolutionCommandRequest,
  IntegrityReport,
  LedgerEngineInfo,
  LedgerIntent,
  LedgerResult,
  LedgerStore,
  CollisionDecision,
  CollisionQueryRequest,
  PrepareIntentRequest,
  RecordDispatchStartRequest,
  RecoveryReport,
  RecoveryRequest,
  RetentionPolicy,
  RetentionReport,
  RetryAuthorizationCommandRequest,
  SupersedingIntentCommandRequest,
  TargetEvidenceCommandRequest,
  UnknownOutcomeCommandRequest,
  LedgerClaim,
  LedgerRetryAuthorization,
} from '@safepulse/ledger';
import { openLedgerStore } from '@safepulse/ledger/node';

import {
  daemonFailure,
  daemonOk,
  type CoordinatorError,
  type CoordinatorResult,
  type DaemonErrorCode,
  type DaemonResult,
} from './errors.js';
import {
  admit,
  coordinatorContext,
  initialState,
  isDrained,
  projectStatus,
  transition,
  type CoordinatorEffect,
  type CoordinatorState,
  type DaemonAction,
  type DaemonEvent,
} from './lifecycle-model.js';
import type { DaemonStatus } from './index.js';

/** Everything a coordinator needs to be started. */
export interface DaemonOptions {
  readonly databasePath: string;
  readonly ownerId?: string;
  /** Defaults to the ledger's `DEFAULT_OWNERSHIP_TTL_MS`. */
  readonly ownershipTtlMs?: number;
  /** Defaults to the ledger's `DEFAULT_HEARTBEAT_INTERVAL_MS`. */
  readonly heartbeatIntervalMs?: number;
  /** Defaults to the contract's 30-second response timeout. */
  readonly quiescenceTimeoutMs?: number;
  readonly nowMs?: () => number;
  /** Drives renewal cadence. Injected so no test waits on a real timer. */
  readonly scheduler?: HeartbeatScheduler;
}

/** Renewal scheduling, owned by the daemon rather than by the ledger. */
export interface HeartbeatScheduler {
  start(intervalMs: number, onTick: () => void): void;
  stop(): void;
}

const DEFAULT_QUIESCENCE_TIMEOUT_MS = 30_000;

/** The ledger rejects this for durability reasons; so does the daemon. */
const MEMORY_PATH = ':memory:';

function isoOf(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

const REFUSAL_MESSAGES: Record<DaemonErrorCode, string> = {
  E_DAEMON_NOT_READY: 'the coordinator is not in a state that admits this operation',
  E_DAEMON_ALREADY_RUNNING: 'an operation of this kind is already in flight',
  E_DAEMON_SETTLEMENT_NOT_OUTSTANDING: 'the named dispatch is not recorded as outstanding',
  E_DAEMON_DISPATCHES_OUTSTANDING: 'dispatches are still outstanding',
  E_DAEMON_DRAIN_ABANDONED: 'the drain was abandoned before it completed',
  E_DAEMON_CONFIG: 'the daemon configuration was rejected',
  E_DAEMON_INVARIANT: 'an internal invariant was violated',
};

function refusal<T>(code: DaemonErrorCode): CoordinatorResult<T> {
  return daemonFailure(code, REFUSAL_MESSAGES[code], {}, ['operator-action']);
}

function isOwnershipLost(error: { readonly code: string }): boolean {
  return error.code === 'E_LEDGER_OWNERSHIP_LOST';
}

function invariantError(message: string): CoordinatorError {
  return {
    code: 'E_DAEMON_INVARIANT',
    message,
    details: {},
    agentActions: ['operator-action'],
  };
}

/**
 * Shared health and read surface. `heartbeat` renews an already-healthy lease (and can
 * discover ownership loss); it is not a read and is refused while DEGRADED. The remaining
 * methods observe state and grant nothing.
 */
export interface SharedDaemonOperations {
  status(): DaemonStatus;
  heartbeat(): Promise<CoordinatorResult<DaemonStatus>>;
  getIntent(request: GetIntentRequest): Promise<CoordinatorResult<LedgerIntent>>;
  listClaims(intentId: string): Promise<CoordinatorResult<readonly LedgerClaim[]>>;
}

/**
 * Lifecycle control. Operator-only (ADR 0008): `resume` re-enables mutations and
 * `reacquire` closes, reopens, and recovers, so none of these is a safe read an agent may
 * perform on its own behalf.
 */
export interface OperatorLifecycleOperations {
  quiesce(timeoutMs?: number): Promise<CoordinatorResult<DaemonStatus>>;
  resume(): Promise<CoordinatorResult<DaemonStatus>>;
  reacquire(): Promise<CoordinatorResult<DaemonStatus>>;
  shutdown(timeoutMs?: number): Promise<CoordinatorResult<DaemonStatus>>;
}

/**
 * The operator-facing surface. Everything a human with admin authority may do; nothing here
 * is reachable through the agent facade by type, not by runtime check.
 */
export interface OperatorCoordinator extends SharedDaemonOperations, OperatorLifecycleOperations {
  requestHumanResolution(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>>;
  resolveHuman(request: HumanResolutionCommandRequest): Promise<CoordinatorResult<LedgerIntent>>;
  registerRetryAuthorization(
    request: RetryAuthorizationCommandRequest,
  ): Promise<CoordinatorResult<LedgerRetryAuthorization>>;
  createSupersedingIntent(
    request: SupersedingIntentCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>>;
  runRecovery(request?: RecoveryRequest): Promise<CoordinatorResult<RecoveryReport>>;
  runRetention(policy: RetentionPolicy): Promise<CoordinatorResult<RetentionReport>>;
  inspectIntegrity(): Promise<CoordinatorResult<IntegrityReport>>;
  describe(): Promise<CoordinatorResult<LedgerEngineInfo>>;
}

/** The agent-facing surface. No administration, no resolution, no retention, no lifecycle. */
export interface AgentCoordinator extends SharedDaemonOperations {
  prepareIntent(request: PrepareIntentRequest): Promise<CoordinatorResult<LedgerIntent>>;
  recordDispatchStart(
    request: RecordDispatchStartRequest,
    meta: { readonly requestId: string },
  ): Promise<CoordinatorResult<LedgerIntent>>;
  commitDispatchedIntent(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>>;
  markUnknownOutcome(
    request: UnknownOutcomeCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>>;
  markFailedSafe(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>>;
  recordInconclusiveProbe(
    request: EvidenceCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>>;
  reconcileCommit(request: EvidenceCommandRequest): Promise<CoordinatorResult<LedgerIntent>>;
  reconcileAbsent(request: EvidenceCommandRequest): Promise<CoordinatorResult<LedgerIntent>>;
  applyTargetEvidence(
    request: TargetEvidenceCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>>;
  evaluateIntentCollision(
    request: CollisionQueryRequest,
  ): Promise<CoordinatorResult<CollisionDecision>>;
}

/** A coordinator that cannot do anything yet until `start()` succeeds. */
export interface DaemonCoordinator {
  readonly agent: AgentCoordinator;
  readonly operator: OperatorCoordinator;
  start(): Promise<CoordinatorResult<DaemonStatus>>;
  status(): DaemonStatus;
  close(): Promise<CoordinatorResult<DaemonStatus>>;
}

/**
 * Validates configuration without opening a store.
 *
 * Every rule here is checked **before** a database is opened, so a rejected configuration
 * cannot leave a lease being renewed for a daemon that never started. That is the property
 * ADR 0007's `createCoordinator`/`start` split exists for.
 */
export function validateDaemonOptions(options: DaemonOptions): DaemonResult<void> {
  if (typeof options.databasePath !== 'string' || options.databasePath === '') {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'a database path is required',
      { field: 'databasePath' },
      ['operator-action'],
    );
  }
  if (options.databasePath === MEMORY_PATH) {
    // An in-memory database cannot hold a WAL journal, so it cannot satisfy the ledger's
    // durability contract. Accepting it here would defer the failure to the store, where it
    // arrives as a storage error rather than a configuration error.
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'an in-memory database cannot satisfy the ledger durability contract',
      { field: 'databasePath', reason: 'UNSUPPORTED_IN_MEMORY' },
      ['operator-action'],
    );
  }

  const ttlMs = options.ownershipTtlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  // The ledger's own predicate, reused rather than re-derived, so the two can never
  // disagree about what is legal.
  if (!isValidHeartbeatCadence(ttlMs, heartbeatIntervalMs)) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'heartbeat interval must be at most one third of the lease lifetime',
      { field: 'heartbeatIntervalMs', ttlMs: String(ttlMs) },
      ['operator-action'],
    );
  }

  const quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
  if (!Number.isSafeInteger(quiescenceTimeoutMs) || quiescenceTimeoutMs <= 0) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'quiescence timeout must be a positive integer of milliseconds',
      { field: 'quiescenceTimeoutMs' },
      ['operator-action'],
    );
  }

  // A half-injected clock is worse than no injection: the coordinator would read one clock
  // and the store another, and expiry would mean two different things.
  const hasClock = options.nowMs !== undefined;
  const hasScheduler = options.scheduler !== undefined;
  if (hasClock !== hasScheduler) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'a clock and a scheduler must be supplied together',
      {
        field: hasClock ? 'scheduler' : 'nowMs',
        reason: hasClock ? 'MISSING_SCHEDULER' : 'MISSING_CLOCK',
      },
      ['operator-action'],
    );
  }

  return daemonOk(undefined);
}

/**
 * Creates a coordinator without opening a store.
 *
 * Returns a bounded result rather than throwing: a rejected configuration is an operator
 * problem with a fix, and it must not arrive as an exception from a constructor.
 */
export function createCoordinator(options: DaemonOptions): DaemonResult<DaemonCoordinator> {
  const validated = validateDaemonOptions(options);
  if (!validated.ok) {
    return validated;
  }
  const coordinator = new Coordinator(options);
  const agent: AgentCoordinator = {
    status: () => coordinator.status(),
    heartbeat: () => coordinator.heartbeat(),
    prepareIntent: (request) => coordinator.prepareIntent(request),
    getIntent: (request) => coordinator.getIntent(request),
    recordDispatchStart: (request, meta) => coordinator.recordDispatchStart(request, meta),
    commitDispatchedIntent: (request) => coordinator.commitDispatchedIntent(request),
    markUnknownOutcome: (request) => coordinator.markUnknownOutcome(request),
    markFailedSafe: (request) => coordinator.markFailedSafe(request),
    recordInconclusiveProbe: (request) => coordinator.recordInconclusiveProbe(request),
    reconcileCommit: (request) => coordinator.reconcileCommit(request),
    reconcileAbsent: (request) => coordinator.reconcileAbsent(request),
    applyTargetEvidence: (request) => coordinator.applyTargetEvidence(request),
    evaluateIntentCollision: (request) => coordinator.evaluateIntentCollision(request),
    listClaims: (intentId) => coordinator.listClaims(intentId),
  };
  const operator: OperatorCoordinator = {
    status: () => coordinator.status(),
    quiesce: (timeoutMs) => coordinator.quiesce(timeoutMs),
    resume: () => coordinator.resume(),
    reacquire: () => coordinator.reacquire(),
    shutdown: (timeoutMs) => coordinator.shutdown(timeoutMs),
    heartbeat: () => coordinator.heartbeat(),
    getIntent: (request) => coordinator.getIntent(request),
    listClaims: (intentId) => coordinator.listClaims(intentId),
    requestHumanResolution: (request) => coordinator.requestHumanResolution(request),
    resolveHuman: (request) => coordinator.resolveHuman(request),
    registerRetryAuthorization: (request) => coordinator.registerRetryAuthorization(request),
    createSupersedingIntent: (request) => coordinator.createSupersedingIntent(request),
    runRecovery: (request) => coordinator.runRecovery(request),
    runRetention: (policy) => coordinator.runRetention(policy),
    inspectIntegrity: () => coordinator.inspectIntegrity(),
    describe: () => coordinator.describe(),
  };
  return daemonOk({
    agent,
    operator,
    start: () => coordinator.start(),
    status: () => coordinator.status(),
    close: () => coordinator.close(),
  });
}

type WaitOutcome = 'settled' | 'timeout' | 'abandoned';

type RecoveryOutcome = {
  readonly recoveryId: number;
  readonly result: CoordinatorResult<RecoveryReport>;
} | null;

interface Waiter {
  readonly predicate: () => boolean;
  readonly resolve: (outcome: WaitOutcome) => void;
  readonly abandonable: boolean;
  readonly generation: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function createDefaultScheduler(): HeartbeatScheduler {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    start(intervalMs: number, onTick: () => void): void {
      if (timer !== undefined) {
        return;
      }
      timer = setInterval(onTick, intervalMs);
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}

/**
 * The stateful half of the node adapter: owns the mutable coordinator state, the store
 * handle, and the effect pump. All external methods fail closed: an unexpected throw is
 * reported as `E_DAEMON_INVARIANT`, never as success, and never as a silent no-op.
 */
class Coordinator {
  private state: CoordinatorState = initialState();
  private store: LedgerStore | null = null;
  private readonly databasePath: string;
  private readonly ownerId: string | undefined;
  private readonly ttlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly quiescenceTimeoutMs: number;
  private readonly now: () => number;
  private readonly scheduler: HeartbeatScheduler;

  private readonly waiters = new Set<Waiter>();
  /** Bumped every time an abandoned drain is signalled; waiters snapshot it at registration. */
  private abandonGeneration = 0;
  /** Set while a teardown store-close is failing; reset at the start of `close`/`shutdown`. */
  private teardownError: CoordinatorError | null = null;
  private heartbeatInFlight = false;
  private completingShutdown = false;
  /** Failure recorded during the current attempt/turn; read by start/reacquire/close. */
  private lastAttemptFailure: CoordinatorError | null = null;
  /** An explicit recovery request's timestamp, consumed by the recovery effect. */
  private pendingRecoveryRequestedAt: string | null = null;
  /** The recovery report from the recovery effect currently in flight, if any. */
  private lastRecovery: RecoveryOutcome = null;

  constructor(options: DaemonOptions) {
    this.databasePath = options.databasePath;
    // exactOptionalPropertyTypes-safe: omit the key entirely when no owner is pinned.
    this.ownerId = options.ownerId;
    this.ttlMs = options.ownershipTtlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
    this.now = options.nowMs ?? (() => Date.now());
    this.scheduler = options.scheduler ?? createDefaultScheduler();
  }

  status(): DaemonStatus {
    return projectStatus(this.state);
  }

  private context(outstandingTarget = false) {
    return coordinatorContext(this.state, outstandingTarget);
  }

  // ------------------------------------------------------------------ waiters

  private waitFor(
    predicate: () => boolean,
    timeoutMs: number | undefined,
    abandonable: boolean,
  ): Promise<WaitOutcome> {
    if (predicate()) {
      return Promise.resolve('settled');
    }
    return new Promise<WaitOutcome>((resolve) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        abandonable,
        generation: this.abandonGeneration,
        timer: undefined,
      };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          this.waiters.delete(waiter);
          resolve('timeout');
        }, timeoutMs);
      }
      this.waiters.add(waiter);
    });
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      const abandoned = waiter.abandonable && this.abandonGeneration > waiter.generation;
      if (abandoned || waiter.predicate()) {
        this.waiters.delete(waiter);
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer);
        }
        waiter.resolve(abandoned ? 'abandoned' : 'settled');
      }
    }
  }

  // ------------------------------------------------------------- event pump

  private async runEvent(event: DaemonEvent): Promise<void> {
    const { state, effects } = transition(this.state, event);
    this.state = state;
    for (const effect of effects) {
      await this.applyEffect(effect);
    }
    this.notifyWaiters();
    await this.maybeCompleteShutdown();
    this.notifyWaiters();
  }

  /**
   * Startup step 3: verify integrity before any recovery runs. A store whose records
   * cannot be verified is never used for recovery or traffic; the attempt fails and the
   * origin lifecycle is restored DEGRADED with every resource closed.
   */
  /** True while the recovery the effect belongs to can still advance; false when close or a
   * cancelled attempt has superseded it. Used to avoid reporting stale failures. */
  private recoveryIsLive(recoveryId: number): boolean {
    const current = this.state;
    const attempt = current.attempt;
    if (
      attempt !== null &&
      attempt.id === recoveryId &&
      attempt.disposition === 'ACTIVE' &&
      attempt.phase === 'RECOVERING'
    ) {
      return true;
    }
    return current.recovery !== null && current.recovery.id === recoveryId;
  }

  private isAttemptLive(attemptId: number, phase: 'VERIFYING'): boolean {
    const attempt = this.state.attempt;
    return (
      attempt !== null &&
      attempt.id === attemptId &&
      attempt.disposition === 'ACTIVE' &&
      attempt.phase === phase
    );
  }

  private async verifyIntegrity(store: LedgerStore, attemptId: number): Promise<void> {
    let report: LedgerResult<IntegrityReport> | null;
    try {
      report = await store.inspectIntegrity();
    } catch {
      report = null;
    }
    // The attempt may have been cancelled (close) or failed (lease loss) while the check ran.
    // A stale verdict must not overwrite the reason the attempt actually died.
    if (!this.isAttemptLive(attemptId, 'VERIFYING')) {
      return;
    }
    if (report !== null && report.ok && report.value.ok) {
      await this.runEvent({ kind: 'integrity-checked', attemptId });
      return;
    }
    this.lastAttemptFailure =
      report !== null && !report.ok
        ? report.error
        : {
            code: 'E_DAEMON_INVARIANT',
            message: 'the ledger failed its integrity check; refusing to start over it',
            details: report?.ok ? { problemCount: String(report.value.problems.length) } : {},
            agentActions: ['operator-action'],
          };
    await this.observeLedgerFailure(this.lastAttemptFailure);
    await this.runEvent({ kind: 'attempt-failed', attemptId, phase: 'VERIFYING' });
  }

  private async maybeCompleteShutdown(): Promise<void> {
    if (this.completingShutdown) {
      return;
    }
    const current = this.state;
    if (
      current.lifecycle === 'STOPPING' &&
      current.attempt === null &&
      isDrained(current) &&
      current.store.phase !== 'OPENING' &&
      current.store.phase !== 'CLOSING'
    ) {
      this.completingShutdown = true;
      try {
        await this.runEvent({ kind: 'shutdown-completed' });
      } finally {
        this.completingShutdown = false;
      }
    }
  }

  private async observeLedgerFailure(error: { readonly code: string }): Promise<void> {
    if (isOwnershipLost(error)) {
      await this.runEvent({ kind: 'lease-lost' });
    }
  }

  private async applyEffect(effect: CoordinatorEffect): Promise<void> {
    switch (effect.effect) {
      case 'open-store': {
        const ownership =
          this.ownerId === undefined
            ? { ttlMs: this.ttlMs, heartbeatIntervalMs: this.heartbeatIntervalMs, nowMs: this.now }
            : {
                ownerId: this.ownerId,
                ttlMs: this.ttlMs,
                heartbeatIntervalMs: this.heartbeatIntervalMs,
                nowMs: this.now,
              };
        const result = openLedgerStore(
          { databasePath: this.databasePath, ownership },
          isoOf(this.now()),
        );
        if (result.ok) {
          this.store = result.value;
          // openLedgerStore only succeeds for a store at LEDGER_SCHEMA_VERSION:
          // newer databases are refused, older ones are migrated up before return.
          await this.runEvent({
            kind: 'open-succeeded',
            attemptId: effect.attemptId,
            schemaVersion: LEDGER_SCHEMA_VERSION,
          });
          await this.verifyIntegrity(result.value, effect.attemptId);
        } else {
          this.lastAttemptFailure = result.error;
          await this.observeLedgerFailure(result.error);
          await this.runEvent({ kind: 'open-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'close-store': {
        const store = this.store;
        if (store === null) {
          // The model only emits close-store when it tracks a store. A missing handle means
          // internal state diverged; surface that as a failed close, never as a silent success.
          this.teardownError = invariantError('the store handle was lost during teardown');
          await this.runEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
          return;
        }
        try {
          const result = await store.close();
          if (result.ok) {
            this.store = null;
            this.teardownError = null;
            await this.runEvent({ kind: 'store-closed', attemptId: effect.attemptId });
          } else {
            this.teardownError = result.error;
            await this.observeLedgerFailure(result.error);
            await this.runEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
          }
        } catch {
          this.teardownError = invariantError('closing the store failed unexpectedly');
          await this.runEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'run-recovery': {
        const store = this.store;
        if (store === null) {
          this.lastRecovery = {
            recoveryId: effect.recoveryId,
            result: daemonFailure(
              'E_DAEMON_INVARIANT',
              'recovery was requested without a store',
              {},
              ['operator-action'],
            ),
          };
          await this.runEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
          return;
        }
        try {
          const recoveredAt = this.pendingRecoveryRequestedAt ?? isoOf(this.now());
          this.pendingRecoveryRequestedAt = null;
          const result = await store.runRecovery({ recoveredAt });
          this.lastRecovery = { recoveryId: effect.recoveryId, result };
          if (result.ok) {
            await this.runEvent({
              kind: 'recovery-completed-with',
              recoveryId: effect.recoveryId,
              recoveredIntentIds: result.value.recoveredIntentIds,
            });
          } else {
            if (this.recoveryIsLive(effect.recoveryId)) {
              this.lastAttemptFailure = result.error;
            }
            await this.observeLedgerFailure(result.error);
            await this.runEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
          }
        } catch {
          this.lastRecovery = {
            recoveryId: effect.recoveryId,
            result: daemonFailure('E_DAEMON_INVARIANT', 'recovery failed unexpectedly', {}, [
              'operator-action',
            ]),
          };
          await this.runEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
        }
        return;
      }
      case 'bind-listeners':
        // In E2 there are no listeners; the bind is an explicit no-op that still completes,
        // so readiness follows the same ordering it will in E3 with a real bind.
        await this.runEvent({ kind: 'listeners-bound', attemptId: effect.attemptId });
        return;
      case 'unbind-listeners':
        // Nothing is bound in E2; the unbind completes trivially.
        await this.runEvent({ kind: 'listeners-unbound', attemptId: effect.attemptId });
        return;
      case 'start-heartbeat': {
        try {
          this.scheduler.start(this.heartbeatIntervalMs, this.onHeartbeatTick);
          await this.runEvent({ kind: 'heartbeat-started', attemptId: effect.attemptId });
        } catch {
          this.lastAttemptFailure = invariantError('the heartbeat scheduler rejected start');
          await this.runEvent({ kind: 'heartbeat-start-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'stop-heartbeat':
        // No completion event exists for this effect; a stop that throws surfaces through the
        // calling operation as an E_DAEMON_INVARIANT failure rather than being swallowed.
        this.scheduler.stop();
        return;
      case 'settle-recovered-intent':
        // The ledger already promoted the record inside runRecovery; this effect only
        // releases the coordinator's own outstanding entry for exactly this intent.
        await this.runEvent({
          kind: 'recovered-intent-settled',
          recoveryId: effect.recoveryId,
          intentId: effect.intentId,
        });
        return;
      case 'resolve-drain-abandoned':
        this.abandonGeneration += 1;
        this.notifyWaiters();
        return;
    }
  }

  private readonly onHeartbeatTick = (): void => {
    void this.heartbeatOnce();
  };

  private async heartbeatOnce(): Promise<void> {
    if (this.heartbeatInFlight || this.state.heartbeat.phase !== 'RUNNING') {
      return;
    }
    const store = this.store;
    if (store === null) {
      await this.runEvent({ kind: 'lease-lost' });
      return;
    }
    this.heartbeatInFlight = true;
    try {
      const result = await store.heartbeat();
      if (!result.ok) {
        await this.observeLedgerFailure(result.error);
        // A transient non-ownership failure (busy, io) is not lease loss: the heartbeat
        // timer keeps running and the next tick retries. Only E_LEDGER_OWNERSHIP_LOST
        // degrades the coordinator, because only that means the fence is gone.
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  /** Reads the current teardown error without TS narrowing it to stale null. */
  private readTeardownError(): CoordinatorError | null {
    return this.teardownError;
  }

  private takeRecoveryOutcome(): RecoveryOutcome {
    const outcome = this.lastRecovery;
    this.lastRecovery = null;
    return outcome;
  }

  private invariantFailure(): CoordinatorResult<never> {
    return daemonFailure(
      'E_DAEMON_INVARIANT',
      'an internal invariant was violated; the coordinator did not complete the operation',
      {},
      ['operator-action'],
    );
  }

  private async runGuarded<T>(
    operation: () => Promise<CoordinatorResult<T>>,
  ): Promise<CoordinatorResult<T>> {
    this.lastAttemptFailure = null;
    try {
      return await operation();
    } catch {
      return this.invariantFailure();
    }
  }

  // ------------------------------------------------------------- operations

  async start(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const denied = this.deny('start');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'start-requested' });
      const failure = this.lastAttemptFailure;
      if (failure) {
        this.lastAttemptFailure = null;
        return { ok: false, error: failure };
      }
      // Never report success without a completed startup. If a close cancelled the
      // attempt mid-flight there is no failure to report, but there is also no READY.
      if (this.state.lifecycle !== 'READY') {
        return refusal('E_DAEMON_NOT_READY');
      }
      return daemonOk(this.status());
    });
  }

  async close(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      this.teardownError = null;
      const denied = this.deny('close');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'close-requested' });
      await this.waitFor(
        () => this.state.lifecycle === 'STOPPED' || this.readTeardownError() !== null,
        undefined,
        false,
      );
      const closeFailure = this.readTeardownError();
      if (closeFailure !== null) {
        return { ok: false, error: closeFailure };
      }
      return daemonOk(this.status());
    });
  }

  async quiesce(timeoutMs?: number): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const timeout = this.checkTimeout(timeoutMs);
      if (typeof timeout !== 'number') {
        return timeout;
      }
      const denied = this.deny('quiesce');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'quiesce-requested' });
      if (this.state.lifecycle !== 'QUIESCING') {
        return refusal('E_DAEMON_NOT_READY');
      }
      if (isDrained(this.state)) {
        return daemonOk(this.status());
      }
      const outcome = await this.waitFor(
        () => this.state.lifecycle !== 'QUIESCING' || isDrained(this.state),
        timeout,
        true,
      );
      if (outcome === 'timeout') {
        return refusal('E_DAEMON_DISPATCHES_OUTSTANDING');
      }
      if (outcome === 'abandoned') {
        return refusal('E_DAEMON_DRAIN_ABANDONED');
      }
      return daemonOk(this.status());
    });
  }

  async resume(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const denied = this.deny('resume');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'resume-requested' });
      return daemonOk(this.status());
    });
  }

  async reacquire(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const denied = this.deny('reacquire');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'reacquire-requested' });
      await this.waitFor(() => this.state.attempt === null, undefined, false);
      const failure = this.lastAttemptFailure;
      if (failure) {
        this.lastAttemptFailure = null;
        return { ok: false, error: failure };
      }
      // A cancelled reacquisition leaves no failure behind but also no healthy coordinator.
      if (this.state.health !== 'HEALTHY') {
        return refusal('E_DAEMON_NOT_READY');
      }
      return daemonOk(this.status());
    });
  }

  async shutdown(timeoutMs?: number): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const timeout = this.checkTimeout(timeoutMs);
      if (typeof timeout !== 'number') {
        return timeout;
      }
      this.teardownError = null;
      const denied = this.deny('shutdown');
      if (denied) {
        return denied;
      }
      await this.runEvent({ kind: 'shutdown-requested' });
      if (this.state.lifecycle === 'STOPPED') {
        // The drain was already empty, so the teardown completed synchronously.
        return daemonOk(this.status());
      }
      if (this.state.lifecycle !== 'STOPPING') {
        return refusal('E_DAEMON_NOT_READY');
      }
      const outcome = await this.waitFor(
        () => this.state.lifecycle === 'STOPPED' || this.readTeardownError() !== null,
        timeout,
        true,
      );
      if (outcome === 'timeout') {
        return refusal('E_DAEMON_DISPATCHES_OUTSTANDING');
      }
      if (outcome === 'abandoned') {
        return refusal('E_DAEMON_DRAIN_ABANDONED');
      }
      const closeFailure = this.readTeardownError();
      if (closeFailure !== null) {
        return { ok: false, error: closeFailure };
      }
      return daemonOk(this.status());
    });
  }

  async heartbeat(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const denied = this.deny('heartbeat');
      if (denied) {
        return denied;
      }
      const store = this.store;
      if (store === null) {
        return refusal('E_DAEMON_NOT_READY');
      }
      const result = await store.heartbeat();
      if (result.ok) {
        return daemonOk(this.status());
      }
      await this.observeLedgerFailure(result.error);
      return { ok: false, error: result.error };
    });
  }

  // ---------------------------------------------------- agent operations

  prepareIntent(request: PrepareIntentRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('prepareIntent', false, (store) => store.prepareIntent(request));
  }

  getIntent(request: GetIntentRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('getIntent', false, (store) => store.getIntent(request));
  }

  recordDispatchStart(
    request: RecordDispatchStartRequest,
    meta: { readonly requestId: string },
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.runGuarded(async () => {
      const denied = this.deny('recordDispatchStart');
      if (denied) {
        return denied;
      }
      if (this.hasOutstanding(request.intentId)) {
        return daemonFailure(
          'E_DAEMON_ALREADY_RUNNING',
          'a dispatch is already recorded for this intent',
          { reason: 'DISPATCH_ALREADY_RECORDED' },
          ['operator-action'],
        );
      }
      const store = this.store;
      if (store === null) {
        return refusal('E_DAEMON_NOT_READY');
      }
      const result = await store.recordDispatchStart(request);
      if (result.ok) {
        await this.runEvent({
          kind: 'dispatch-recorded',
          entry: {
            intentId: request.intentId,
            requestId: meta.requestId,
            startedAtMs: this.now(),
          },
        });
      } else {
        await this.observeLedgerFailure(result.error);
      }
      return result;
    });
  }

  commitDispatchedIntent(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.settlement('commitDispatchedIntent', request.intentId, (store) =>
      store.commitDispatchedIntent(request),
    );
  }

  markUnknownOutcome(
    request: UnknownOutcomeCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.settlement('markUnknownOutcome', request.intentId, (store) =>
      store.markUnknownOutcome(request),
    );
  }

  markFailedSafe(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('markFailedSafe', false, (store) => store.markFailedSafe(request));
  }

  recordInconclusiveProbe(
    request: EvidenceCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('recordInconclusiveProbe', false, (store) =>
      store.recordInconclusiveProbe(request),
    );
  }

  reconcileCommit(request: EvidenceCommandRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('reconcileCommit', false, (store) => store.reconcileCommit(request));
  }

  reconcileAbsent(request: EvidenceCommandRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('reconcileAbsent', false, (store) => store.reconcileAbsent(request));
  }

  applyTargetEvidence(
    request: TargetEvidenceCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('applyTargetEvidence', false, (store) => store.applyTargetEvidence(request));
  }

  evaluateIntentCollision(
    request: CollisionQueryRequest,
  ): Promise<CoordinatorResult<CollisionDecision>> {
    return this.pass('evaluateIntentCollision', false, (store) =>
      store.evaluateIntentCollision(request),
    );
  }

  listClaims(intentId: string): Promise<CoordinatorResult<readonly LedgerClaim[]>> {
    return this.pass('listClaims', false, (store) => store.listClaims(intentId));
  }

  // -------------------------------------------------- operator operations

  requestHumanResolution(request: CommitRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('requestHumanResolution', false, (store) =>
      store.requestHumanResolution(request),
    );
  }

  resolveHuman(request: HumanResolutionCommandRequest): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('resolveHuman', false, (store) => store.resolveHuman(request));
  }

  registerRetryAuthorization(
    request: RetryAuthorizationCommandRequest,
  ): Promise<CoordinatorResult<LedgerRetryAuthorization>> {
    return this.pass('registerRetryAuthorization', false, (store) =>
      store.registerRetryAuthorization(request),
    );
  }

  createSupersedingIntent(
    request: SupersedingIntentCommandRequest,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.pass('createSupersedingIntent', false, (store) =>
      store.createSupersedingIntent(request),
    );
  }

  async runRecovery(request?: RecoveryRequest): Promise<CoordinatorResult<RecoveryReport>> {
    return this.runGuarded(async () => {
      const denied = this.deny('runRecovery');
      if (denied) {
        return denied;
      }
      this.pendingRecoveryRequestedAt = request?.recoveredAt ?? null;
      this.lastRecovery = null;
      await this.runEvent({ kind: 'recovery-requested' });
      const outcome = this.takeRecoveryOutcome();
      if (!outcome) {
        return this.invariantFailure();
      }
      return outcome.result.ok ? daemonOk(outcome.result.value) : outcome.result;
    });
  }

  runRetention(policy: RetentionPolicy): Promise<CoordinatorResult<RetentionReport>> {
    return this.pass('runRetention', false, (store) => store.runRetention(policy));
  }

  inspectIntegrity(): Promise<CoordinatorResult<IntegrityReport>> {
    return this.pass('inspectIntegrity', false, (store) => store.inspectIntegrity());
  }

  describe(): Promise<CoordinatorResult<LedgerEngineInfo>> {
    return this.pass('describe', false, (store) => store.describe());
  }

  // ------------------------------------------------------ shared plumbing

  private checkTimeout(timeoutMs: number | undefined): number | CoordinatorResult<never> {
    if (timeoutMs === undefined) {
      return this.quiescenceTimeoutMs;
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return refusal('E_DAEMON_CONFIG');
    }
    return Math.floor(timeoutMs);
  }

  private deny(action: DaemonAction, outstandingTarget = false): CoordinatorResult<never> | null {
    const decision = admit(action, this.context(outstandingTarget));
    return decision.admissible ? null : refusal(decision.code);
  }

  private hasOutstanding(intentId: string): boolean {
    return this.state.outstanding.some((entry) => entry.intentId === intentId);
  }

  private async pass<T>(
    action: DaemonAction,
    outstandingTarget: boolean,
    call: (store: LedgerStore) => Promise<LedgerResult<T>>,
  ): Promise<CoordinatorResult<T>> {
    return this.runGuarded(async () => {
      const denied = this.deny(action, outstandingTarget);
      if (denied) {
        return denied;
      }
      const store = this.store;
      if (store === null) {
        return refusal('E_DAEMON_NOT_READY');
      }
      const result = await call(store);
      if (!result.ok) {
        await this.observeLedgerFailure(result.error);
      }
      return result;
    });
  }

  private settlement(
    action: 'commitDispatchedIntent' | 'markUnknownOutcome',
    intentId: string,
    call: (store: LedgerStore) => Promise<LedgerResult<LedgerIntent>>,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.runGuarded(async () => {
      const outstanding = this.hasOutstanding(intentId);
      const denied = this.deny(action, outstanding);
      if (denied) {
        return denied;
      }
      const store = this.store;
      if (store === null) {
        return refusal('E_DAEMON_NOT_READY');
      }
      const result = await call(store);
      if (result.ok) {
        await this.runEvent({ kind: 'dispatch-settled', intentId });
      } else {
        await this.observeLedgerFailure(result.error);
      }
      return result;
    });
  }
}
