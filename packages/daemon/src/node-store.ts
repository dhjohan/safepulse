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

import type { Socket } from 'node:net';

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
import type { DaemonIpcCredentials } from './node-ipc-credentials.js';
import { createDaemonIpcDispatcher } from './node-ipc-dispatcher.js';
import {
  createDaemonIpcListenerSet,
  type DaemonIpcCleanupOps,
  type DaemonIpcListenerSet,
  type DaemonIpcRequestHandler,
} from './node-ipc-server.js';
import type { DaemonIpcTimerScheduler } from './node-ipc-timers.js';

/**
 * A deterministic suspension point used to test coordinator interleavings against the real
 * ledger. `after-store-operation` runs after the ledger call has returned but before the
 * coordinator publishes its model event, which is exactly the window in which a dispatch must
 * not be overtaken by quiescence or recovery.
 */
export type DaemonGatePoint =
  | { readonly kind: 'before-effect'; readonly effect: CoordinatorEffect }
  | { readonly kind: 'after-effect'; readonly effect: CoordinatorEffect }
  | {
      readonly kind: 'before-store-operation';
      readonly action: DaemonAction;
      readonly operationId: number;
      readonly attemptId: number | null;
    }
  | {
      readonly kind: 'after-store-operation';
      readonly action: DaemonAction;
      readonly operationId: number;
      readonly attemptId: number | null;
    };

export interface DaemonEffectGate {
  wait(point: DaemonGatePoint): Promise<void> | void;
}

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
  /**
   * Upper bound on internal waits for start(), reacquire(), runRecovery(), close(),
   * and the final-settlement teardown to settle. A wait that expires fails closed
   * with `E_DAEMON_INVARIANT` instead of hanging forever. Defaults to 30 seconds.
   */
  readonly operationWaitTimeoutMs?: number;
  readonly nowMs?: () => number;
  /** Drives renewal cadence. Injected so no test waits on a real timer. */
  readonly scheduler?: HeartbeatScheduler;
  /** Optional deterministic suspension seam for race tests; never changes an outcome silently. */
  readonly effectGate?: DaemonEffectGate;
  /**
   * IPC transport configuration. Credentials must already be loaded (the
   * contract validates them before the coordinator or database is created);
   * the factory stays synchronous. Omitted means no listeners: the bind effect
   * remains the explicit no-op it was through E2.
   */
  readonly ipc?: DaemonIpcOptions;
}

/**
 * The IPC listener configuration for a coordinator. Construction of the
 * listener set is validated eagerly by `createCoordinator`; binding happens
 * only as the model's `bind-listeners` effect, after recovery and before the
 * heartbeat (the contract's startup ordering).
 */
export interface DaemonIpcOptions {
  /** Instance selector; 1–48 characters, carried in endpoint names, no authority. */
  readonly instance: string;
  /** Owner-only runtime directory; required on POSIX, ignored on Windows. */
  readonly runtimeDir?: string;
  /** Already-loaded role credentials; a missing operator credential yields no operator listener. */
  readonly credentials: DaemonIpcCredentials;
  /** Maximum wait for a connection's handshake frame; defaults to the contract limit. */
  readonly handshakeTimeoutMs?: number;
  /** Test seam: replaces the socket factory used while probing endpoints. */
  readonly probeConnect?: (path: string) => Socket;
  /** Test seam: replaces the filesystem operations performed during teardown. */
  readonly cleanupOps?: DaemonIpcCleanupOps;
  /** Test seam: timer scheduler for IPC deadlines (handshake and operation timeout). */
  readonly scheduler?: DaemonIpcTimerScheduler;
}

/** Renewal scheduling, owned by the daemon rather than by the ledger. */
export interface HeartbeatScheduler {
  start(intervalMs: number, onTick: () => void): void;
  stop(): void;
}

const DEFAULT_QUIESCENCE_TIMEOUT_MS = 30_000;
const DEFAULT_OPERATION_WAIT_TIMEOUT_MS = 30_000;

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
  E_DAEMON_UNAUTHORIZED: 'the IPC credential was rejected',
  E_DAEMON_PROTOCOL: 'the IPC message is malformed',
  E_DAEMON_OPERATION_NOT_FOUND: 'the operation is not available on this listener',
  E_DAEMON_OVERLOADED: 'the daemon could not accept this work right now',
  E_DAEMON_OUTCOME_UNKNOWN: 'the operation outcome is unknown',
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
 * Builds an IPC listener set from its configuration and the coordinator's one
 * dispatcher. Nothing is bound here; binding is the model's `bind-listeners`
 * effect. Each attempt gets its own set because a closed listener set cannot
 * be re-listened, but every set receives the same handler so mutation
 * accounting survives reacquisition.
 */
function buildIpcListenerSet(
  ipc: DaemonIpcOptions,
  handler: DaemonIpcRequestHandler,
): DaemonResult<DaemonIpcListenerSet> {
  return createDaemonIpcListenerSet({
    instance: ipc.instance,
    credentials: ipc.credentials,
    handler,
    ...(ipc.runtimeDir === undefined ? {} : { runtimeDir: ipc.runtimeDir }),
    ...(ipc.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: ipc.handshakeTimeoutMs }),
    ...(ipc.probeConnect === undefined ? {} : { probeConnect: ipc.probeConnect }),
    ...(ipc.cleanupOps === undefined ? {} : { cleanupOps: ipc.cleanupOps }),
    ...(ipc.scheduler === undefined ? {} : { scheduler: ipc.scheduler }),
  });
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

  const operationWaitTimeoutMs =
    options.operationWaitTimeoutMs ?? DEFAULT_OPERATION_WAIT_TIMEOUT_MS;
  if (!Number.isSafeInteger(operationWaitTimeoutMs) || operationWaitTimeoutMs <= 0) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'operation wait timeout must be a positive integer of milliseconds',
      { field: 'operationWaitTimeoutMs' },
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
  if (options.ipc !== undefined) {
    // One dispatcher per coordinator, built from the real facades and shared
    // by every listener set. An IPC configuration is still validated eagerly
    // here - instance, credential lengths, and endpoint resolution - so a
    // rejected configuration cannot leave a database opened or a lease being
    // renewed. The built set is the first attempt's listener set; nothing is
    // bound at creation.
    const handler = createDaemonIpcDispatcher({
      agent,
      operator,
      ...(options.ipc.scheduler === undefined ? {} : { scheduler: options.ipc.scheduler }),
    });
    const built = buildIpcListenerSet(options.ipc, handler);
    if (!built.ok) {
      return built;
    }
    coordinator.attachIpc(handler, built.value);
  }
  return daemonOk({
    agent,
    operator,
    start: () => coordinator.start(),
    status: () => coordinator.status(),
    close: () => coordinator.close(),
  });
}

type WaitOutcome = 'settled' | 'timeout' | 'abandoned';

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
 * The IPC wiring a coordinator carries once created: its one dispatcher and
 * the listener configuration that every attempt's set is built from. The
 * handler is the same across sets, so mutation accounting is coordinator-wide.
 */
interface CoordinatorIpc {
  readonly handler: DaemonIpcRequestHandler;
  readonly options: DaemonIpcOptions;
  /** The first attempt's listener set, built and validated at creation. */
  pendingListenerSet: DaemonIpcListenerSet | null;
}

/**
 * The stateful half of the node adapter: owns the mutable coordinator state, the store
 * handle, and the effect pump. All external methods fail closed: an unexpected throw is
 * reported as `E_DAEMON_INVARIANT`, never as success, and never as a silent no-op.
 */
class Coordinator {
  private state: CoordinatorState = initialState();
  private readonly databasePath: string;
  private readonly ownerId: string | undefined;
  private readonly ttlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly quiescenceTimeoutMs: number;
  private readonly operationWaitTimeoutMs: number;
  private readonly now: () => number;
  private readonly scheduler: HeartbeatScheduler;
  private readonly effectGate: DaemonEffectGate | undefined;
  private readonly ipcOptions: DaemonIpcOptions | undefined;
  /** Wired once at creation when IPC is configured; null otherwise. */
  private ipc: CoordinatorIpc | null = null;
  /** Listener sets by the attempt that bound them. A set is removed only when its unbind is confirmed. */
  private readonly listenerSetsByAttempt = new Map<number, DaemonIpcListenerSet>();

  /** FIFO linearization tail. It never rejects; callers receive their own result. */
  private tail: Promise<void> = Promise.resolve();
  /** Admitted store operations that are queued or executing. Internal correlation only. */
  private readonly pendingStoreRequests = new Set<number>();
  private nextStoreOperationId = 1;
  /** Store handles by the attempt that opened them. */
  private readonly storesByAttempt = new Map<number, LedgerStore>();
  private activeStore: { readonly attemptId: number; readonly store: LedgerStore } | null = null;
  private readonly attemptOutcomes = new Map<
    number,
    { failure: CoordinatorError | null; done: boolean }
  >();
  private readonly recoveryRequests = new Map<number, string | null>();
  private readonly recoveryOutcomes = new Map<number, CoordinatorResult<RecoveryReport>>();
  /**
   * Teardown failures are tracked per resource. A close-store failure, a listener
   * unbind failure and a heartbeat-stop failure describe different resources, so
   * they never share a slot: one resource's successful retry must not erase another
   * resource's recorded failure, and one resource's waiter must observe another's.
   * Each slot is keyed by the attempt id of the resource that failed. A resource's
   * attempt id drifts from the current store/attempt id during reacquisition (the
   * listener bound by attempt 1 is still unbound after the store moved to `NONE`
   * and attempt 2 is current), so waiters poll every currently tracked resource key
   * rather than one "current" key that can change underneath the wait.
   */
  private readonly teardownFailures = {
    storeClose: new Map<number, CoordinatorError>(),
    listenerUnbind: new Map<number, CoordinatorError>(),
    heartbeatStop: new Map<number, CoordinatorError>(),
  } as const;
  private heartbeatQueued = false;
  private shutdownCompletionQueued = false;

  private readonly waiters = new Set<Waiter>();
  /** Bumped every time an abandoned drain is signalled; waiters snapshot it at registration. */
  private abandonGeneration = 0;

  constructor(options: DaemonOptions) {
    this.databasePath = options.databasePath;
    // exactOptionalPropertyTypes-safe: omit the key entirely when no owner is pinned.
    this.ownerId = options.ownerId;
    this.ttlMs = options.ownershipTtlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
    this.operationWaitTimeoutMs =
      options.operationWaitTimeoutMs ?? DEFAULT_OPERATION_WAIT_TIMEOUT_MS;
    this.now = options.nowMs ?? (() => Date.now());
    this.scheduler = options.scheduler ?? createDefaultScheduler();
    this.effectGate = options.effectGate;
    this.ipcOptions = options.ipc;
  }

  /**
   * Wires the coordinator's one dispatcher and the listener set validated at
   * creation. Called once by `createCoordinator` before the value is
   * returned, so startup can never observe a half-wired IPC configuration.
   */
  attachIpc(handler: DaemonIpcRequestHandler, initialListenerSet: DaemonIpcListenerSet): void {
    if (this.ipcOptions === undefined) {
      return;
    }
    this.ipc = { handler, options: this.ipcOptions, pendingListenerSet: initialListenerSet };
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

  private enqueue<T>(job: () => Promise<T> | T): Promise<T> {
    const run = (): Promise<T> | T => job();
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private schedule(job: () => Promise<void> | void): void {
    void this.enqueue(job).catch(() => undefined);
  }

  private scheduleEvent(event: DaemonEvent): void {
    this.schedule(() => {
      this.transitionNow(event);
    });
  }

  private scheduleEffect(effect: CoordinatorEffect): void {
    this.schedule(async () => {
      try {
        await this.applyEffect(effect);
      } catch {
        // Generic safety net (D-11): record the outcome AND schedule the
        // correlated model event an effect-specific catch would have. Without
        // the event, an attempt or recovery could hold a failure outcome while
        // the model stays in its waiting phase forever.
        this.recordEffectFailure(effect, invariantError('an effect failed unexpectedly'));
        const event = this.effectFailureEvent(effect);
        if (event !== null) {
          this.scheduleEvent(event);
        }
      }
    });
  }

  /**
   * The model event the effect-specific failure path schedules for an effect.
   * Used by the generic catch so an unexpected throw never leaves the model
   * waiting for a completion that cannot arrive. Null for local-only effects.
   */
  private effectFailureEvent(effect: CoordinatorEffect): DaemonEvent | null {
    switch (effect.effect) {
      case 'open-store':
        return { kind: 'open-failed', attemptId: effect.attemptId };
      case 'close-store':
        return { kind: 'store-close-failed', attemptId: effect.attemptId };
      case 'run-recovery':
        return { kind: 'recovery-failed', recoveryId: effect.recoveryId };
      case 'bind-listeners':
        return { kind: 'listeners-bind-failed', attemptId: effect.attemptId };
      case 'unbind-listeners':
        return { kind: 'listeners-unbind-failed', attemptId: effect.attemptId };
      case 'start-heartbeat':
        return { kind: 'heartbeat-start-failed', attemptId: effect.attemptId };
      case 'stop-heartbeat':
        return { kind: 'heartbeat-stop-failed', attemptId: effect.attemptId };
      case 'settle-recovered-intent':
        return {
          kind: 'recovered-intent-settled',
          recoveryId: effect.recoveryId,
          intentId: effect.intentId,
        };
      case 'resolve-drain-abandoned':
        return null;
    }
  }

  /**
   * Applies one reducer step inside the current queue turn. Resulting effects are scheduled,
   * never executed recursively, so a queued close can interleave between attempt effects.
   */
  private transitionNow(event: DaemonEvent): void {
    const { state, effects } = transition(this.state, event);
    this.state = state;
    this.syncActiveStore();
    for (const effect of effects) {
      if (effect.effect === 'resolve-drain-abandoned') {
        // Local waiter bookkeeping is part of this transition. Applying it now ensures a
        // drain waiter observes abandonment rather than the lifecycle change alone.
        this.abandonGeneration += 1;
        continue;
      }
      this.scheduleEffect(effect);
    }
    this.afterStateChange();
  }

  private afterStateChange(): void {
    for (const [attemptId, outcome] of this.attemptOutcomes) {
      if (!outcome.done && this.state.attempt?.id !== attemptId) {
        outcome.done = true;
      }
    }
    this.maybeCompleteShutdown();
    this.notifyWaiters();
  }

  private async waitGate(point: DaemonGatePoint): Promise<boolean> {
    if (this.effectGate === undefined) {
      return true;
    }
    try {
      await this.effectGate.wait(point);
      return true;
    } catch {
      return false;
    }
  }

  private recordAttemptFailure(attemptId: number, error: CoordinatorError): void {
    const outcome = this.attemptOutcomes.get(attemptId) ?? { failure: null, done: false };
    outcome.failure ??= error;
    this.attemptOutcomes.set(attemptId, outcome);
  }

  /**
   * Attempt ids of every resource whose teardown can still fail or be retried:
   * the tracked store, listener, and heartbeat. Teardown failures are recorded
   * under the resource's own attempt id, which can differ from the current
   * store/attempt id (a retried listener unbind runs under the old listener's
   * attempt after the store has moved to `NONE` and a later attempt is current).
   * Waiters observe the resource keys tracked when their teardown was initiated,
   * so a failure recorded under any of them wakes the waiter regardless of which
   * attempt the coordinator's "current" id points at later.
   */
  private teardownResourceKeys(): readonly number[] {
    const keys = new Set<number>();
    const { store, listeners, heartbeat } = this.state;
    if (store.phase !== 'NONE') {
      keys.add(store.attemptId);
    }
    if (listeners.phase !== 'NONE') {
      keys.add(listeners.attemptId);
    }
    if (heartbeat.phase !== 'STOPPED') {
      keys.add(heartbeat.attemptId);
    }
    return [...keys];
  }

  private teardownFailureIn(
    failures: ReadonlyMap<number, CoordinatorError>,
    keys: readonly number[],
  ): CoordinatorError | undefined {
    for (const key of keys) {
      const failure = failures.get(key);
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  }

  /**
   * The failure that blocks teardown for the given resource keys, across all
   * teardown resources. Precedence is deterministic: store first, then
   * listeners, then heartbeat.
   */
  private teardownFailureFor(keys: readonly number[]): CoordinatorError | undefined {
    return (
      this.teardownFailureIn(this.teardownFailures.storeClose, keys) ??
      this.teardownFailureIn(this.teardownFailures.listenerUnbind, keys) ??
      this.teardownFailureIn(this.teardownFailures.heartbeatStop, keys)
    );
  }

  private hasTeardownFailure(keys: readonly number[]): boolean {
    return this.teardownFailureFor(keys) !== undefined;
  }

  /** An explicit close owns the retries it initiates; clear every resource for the keys. */
  private clearTeardownFailures(keys: readonly number[]): void {
    for (const failures of Object.values(this.teardownFailures)) {
      for (const key of keys) {
        failures.delete(key);
      }
    }
  }

  private recordEffectFailure(effect: CoordinatorEffect, error: CoordinatorError): void {
    if ('attemptId' in effect) {
      this.recordAttemptFailure(effect.attemptId, error);
      switch (effect.effect) {
        case 'close-store':
          this.teardownFailures.storeClose.set(effect.attemptId, error);
          break;
        case 'stop-heartbeat':
          this.teardownFailures.heartbeatStop.set(effect.attemptId, error);
          break;
        case 'unbind-listeners':
          this.recordUnbindFailure(effect.attemptId, error);
          return;
        default:
          // Not a teardown resource: attempt outcome is the only slot this owns.
          break;
      }
      // Wake any waiter parked on a teardown slot so it observes this failure
      // at the moment it is recorded rather than waiting for a later event.
      this.notifyWaiters();
      return;
    }
    if ('recoveryId' in effect) {
      this.recoveryOutcomes.set(effect.recoveryId, { ok: false, error });
    }
    this.notifyWaiters();
  }

  /**
   * Records a failed listener unbind under the listener resource's own attempt
   * id, so the caller observes the failure instead of waiting for a completion
   * the model will not produce. A retried unbind keeps its listener's attempt
   * id even after the store moved to `NONE` and a reacquisition attempt became
   * current; waiters watch the tracked resource keys (including the listener's
   * attempt id) captured when their teardown began, so the failure reaches them
   * regardless of the current attempt. Waiters are notified synchronously so
   * the caller observes the failure at the moment it is recorded. The slot is
   * per-resource, so a concurrent successful store close leaves it intact.
   */
  private recordUnbindFailure(attemptId: number, failure: CoordinatorError): void {
    this.teardownFailures.listenerUnbind.set(attemptId, failure);
    this.notifyWaiters();
  }

  private syncActiveStore(): void {
    const store = this.state.store;
    if (
      (store.phase === 'OPEN' || store.phase === 'CLOSING') &&
      this.storesByAttempt.has(store.attemptId)
    ) {
      const handle = this.storesByAttempt.get(store.attemptId);
      if (handle !== undefined) {
        this.activeStore = { attemptId: store.attemptId, store: handle };
      }
      return;
    }
    if (store.phase === 'NONE' || store.phase === 'OPENING') {
      this.activeStore = null;
    }
  }

  private currentStoreAttemptId(): number | null {
    const store = this.state.store;
    if (store.phase !== 'NONE') {
      return store.attemptId;
    }
    return this.state.attempt?.id ?? null;
  }

  private currentStore(): LedgerStore | null {
    if (this.state.store.phase !== 'OPEN') {
      return null;
    }
    const attemptId = this.state.store.attemptId;
    if (this.activeStore?.attemptId !== attemptId) {
      return null;
    }
    return this.activeStore.store;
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
      attempt?.id === recoveryId &&
      attempt.disposition === 'ACTIVE' &&
      attempt.phase === 'RECOVERING'
    ) {
      return true;
    }
    return current.recovery?.id === recoveryId;
  }

  private isAttemptLive(attemptId: number, phase: 'VERIFYING'): boolean {
    const attempt = this.state.attempt;
    return attempt?.id === attemptId && attempt.disposition === 'ACTIVE' && attempt.phase === phase;
  }

  private scheduleVerifyIntegrity(store: LedgerStore, attemptId: number): void {
    this.schedule(async () => {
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
        this.scheduleEvent({ kind: 'integrity-checked', attemptId });
        return;
      }
      const failure: CoordinatorError =
        report !== null && !report.ok
          ? report.error
          : {
              code: 'E_DAEMON_INVARIANT',
              message: 'the ledger failed its integrity check; refusing to start over it',
              details: report?.ok ? { problemCount: String(report.value.problems.length) } : {},
              agentActions: ['operator-action'],
            };
      this.recordAttemptFailure(attemptId, failure);
      this.observeLedgerFailure(attemptId, failure, false);
      this.scheduleEvent({ kind: 'attempt-failed', attemptId, phase: 'VERIFYING' });
    });
  }

  private maybeCompleteShutdown(): void {
    if (this.shutdownCompletionQueued) {
      return;
    }
    const current = this.state;
    if (
      current.lifecycle === 'STOPPING' &&
      current.attempt === null &&
      isDrained(current) &&
      current.store.phase !== 'OPENING' &&
      current.store.phase !== 'CLOSING' &&
      current.heartbeat.phase === 'STOPPED'
    ) {
      this.shutdownCompletionQueued = true;
      try {
        this.transitionNow({ kind: 'shutdown-completed' });
      } finally {
        this.shutdownCompletionQueued = false;
      }
    }
  }

  private observeLedgerFailure(
    sourceAttemptId: number,
    error: { readonly code: string },
    immediate: boolean,
  ): void {
    if (!isOwnershipLost(error)) {
      return;
    }
    if (this.currentStoreAttemptId() !== sourceAttemptId) {
      return;
    }
    if (immediate) {
      this.transitionNow({ kind: 'lease-lost', attemptId: sourceAttemptId });
    } else {
      this.scheduleEvent({ kind: 'lease-lost', attemptId: sourceAttemptId });
    }
  }

  private recoveryStore(recoveryId: number): LedgerStore | null {
    if (this.state.attempt?.id === recoveryId) {
      return this.storesByAttempt.get(recoveryId) ?? null;
    }
    const storeAttemptId = this.currentStoreAttemptId();
    return storeAttemptId === null ? null : (this.storesByAttempt.get(storeAttemptId) ?? null);
  }

  private async applyEffect(effect: CoordinatorEffect): Promise<void> {
    const beforeOk = await this.waitGate({ kind: 'before-effect', effect });
    if (!beforeOk) {
      this.failEffectBefore(effect);
      return;
    }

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
        let result: ReturnType<typeof openLedgerStore>;
        try {
          result = openLedgerStore(
            { databasePath: this.databasePath, ownership },
            isoOf(this.now()),
          );
        } catch {
          const failure = invariantError('opening the store failed unexpectedly');
          this.recordAttemptFailure(effect.attemptId, failure);
          this.scheduleEvent({ kind: 'open-failed', attemptId: effect.attemptId });
          return;
        }
        if (result.ok) {
          this.storesByAttempt.set(effect.attemptId, result.value);
          const afterOk = await this.waitGate({ kind: 'after-effect', effect });
          if (!afterOk) {
            // The host gate faulted after a real open. Close that exact handle before
            // reporting a definitive open failure; never leak it into the generation map.
            this.recordAttemptFailure(
              effect.attemptId,
              invariantError('the effect gate failed after opening the store'),
            );
            this.storesByAttempt.delete(effect.attemptId);
            try {
              await result.value.close();
            } catch {
              // The open failure below is the outcome being reported.
            }
            this.scheduleEvent({ kind: 'open-failed', attemptId: effect.attemptId });
            return;
          }
          // openLedgerStore only succeeds for a store at LEDGER_SCHEMA_VERSION:
          // newer databases are refused, older ones are migrated up before return.
          this.scheduleEvent({
            kind: 'open-succeeded',
            attemptId: effect.attemptId,
            schemaVersion: LEDGER_SCHEMA_VERSION,
          });
          this.scheduleVerifyIntegrity(result.value, effect.attemptId);
        } else {
          this.recordAttemptFailure(effect.attemptId, result.error);
          this.observeLedgerFailure(effect.attemptId, result.error, false);
          this.scheduleEvent({ kind: 'open-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'close-store': {
        const store = this.storesByAttempt.get(effect.attemptId) ?? null;
        if (store === null) {
          const failure = invariantError('the store handle was lost during teardown');
          this.teardownFailures.storeClose.set(effect.attemptId, failure);
          this.scheduleEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
          return;
        }
        let failure: CoordinatorError | null = null;
        try {
          const result = await store.close();
          if (!result.ok) {
            failure = result.error;
          }
        } catch {
          failure = invariantError('closing the store failed unexpectedly');
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (failure === null && !afterOk) {
          failure = invariantError('the effect gate failed after closing the store');
        }
        if (failure === null) {
          this.storesByAttempt.delete(effect.attemptId);
          if (this.activeStore?.attemptId === effect.attemptId) {
            this.activeStore = null;
          }
          this.teardownFailures.storeClose.delete(effect.attemptId);
          this.scheduleEvent({ kind: 'store-closed', attemptId: effect.attemptId });
        } else {
          this.teardownFailures.storeClose.set(effect.attemptId, failure);
          this.observeLedgerFailure(effect.attemptId, failure, false);
          this.scheduleEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'run-recovery': {
        const store = this.recoveryStore(effect.recoveryId);
        if (store === null) {
          const failure = daemonFailure(
            'E_DAEMON_INVARIANT',
            'recovery was requested without a store',
            {},
            ['operator-action'],
          );
          this.recoveryOutcomes.set(effect.recoveryId, failure);
          this.scheduleEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
          return;
        }
        let result: CoordinatorResult<RecoveryReport>;
        try {
          // The default timestamp is computed inside the guard (D-11): a clock
          // that throws or returns NaN must become a recovery failure, not an
          // effect that escapes without scheduling recovery-failed.
          const recoveredAt = this.recoveryRequests.get(effect.recoveryId) ?? isoOf(this.now());
          const inner = await store.runRecovery({ recoveredAt });
          result = inner.ok ? daemonOk(inner.value) : inner;
        } catch {
          result = daemonFailure('E_DAEMON_INVARIANT', 'recovery failed unexpectedly', {}, [
            'operator-action',
          ]);
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (!afterOk && result.ok) {
          result = daemonFailure(
            'E_DAEMON_INVARIANT',
            'the effect gate failed after recovery',
            {},
            ['operator-action'],
          );
        }
        this.recoveryOutcomes.set(effect.recoveryId, result);
        if (result.ok) {
          this.scheduleEvent({
            kind: 'recovery-completed-with',
            recoveryId: effect.recoveryId,
            recoveredIntentIds: result.value.recoveredIntentIds,
          });
        } else {
          if (this.recoveryIsLive(effect.recoveryId)) {
            this.recordAttemptFailure(effect.recoveryId, result.error);
          }
          const sourceAttemptId = this.currentStoreAttemptId();
          if (sourceAttemptId !== null) {
            this.observeLedgerFailure(sourceAttemptId, result.error, false);
          }
          this.scheduleEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
        }
        return;
      }
      case 'bind-listeners': {
        const ipc = this.ipc;
        if (ipc === null) {
          // Without an IPC configuration the listeners remain the explicit
          // no-op they were through E2, so readiness keeps the same ordering.
          const afterOk = await this.waitGate({ kind: 'after-effect', effect });
          this.scheduleEvent({
            kind: afterOk ? 'listeners-bound' : 'listeners-bind-failed',
            attemptId: effect.attemptId,
          });
          return;
        }
        // The first attempt uses the set built and validated at creation;
        // later attempts (reacquisition) get a fresh set, because a closed
        // listener set cannot be re-listened. Every set shares the
        // coordinator's one dispatcher, so mutation accounting survives.
        let set = ipc.pendingListenerSet;
        ipc.pendingListenerSet = null;
        if (set === null) {
          const built = buildIpcListenerSet(ipc.options, ipc.handler);
          if (!built.ok) {
            this.recordAttemptFailure(effect.attemptId, built.error);
            this.scheduleEvent({ kind: 'listeners-bind-failed', attemptId: effect.attemptId });
            return;
          }
          set = built.value;
        }
        this.listenerSetsByAttempt.set(effect.attemptId, set);
        let result: DaemonResult<void>;
        try {
          result = await set.listen();
        } catch {
          // listen() is contracted to return its failure Result; a set that
          // throws instead still reaches the dedicated bind-failure path (D-11)
          // so the attempt cannot wait forever for a bind outcome.
          this.listenerSetsByAttempt.delete(effect.attemptId);
          this.recordAttemptFailure(
            effect.attemptId,
            invariantError('binding the IPC listeners failed unexpectedly'),
          );
          this.scheduleEvent({ kind: 'listeners-bind-failed', attemptId: effect.attemptId });
          return;
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (!result.ok) {
          // listen() rolled back every partial bind; this attempt's set is dead.
          this.listenerSetsByAttempt.delete(effect.attemptId);
          this.recordAttemptFailure(effect.attemptId, result.error);
          this.scheduleEvent({ kind: 'listeners-bind-failed', attemptId: effect.attemptId });
          return;
        }
        if (!afterOk) {
          // The host gate faulted after a real bind. Close that exact set before
          // reporting a definitive bind failure. A close that also fails leaves a
          // residual bound listener the model no longer tracks: the gate is a test
          // seam and this is a documented double-fault limit, not a reported
          // success - the bind failure below is the outcome being reported, and
          // the cleanup failure is still recorded rather than swallowed.
          this.recordAttemptFailure(
            effect.attemptId,
            invariantError('the effect gate failed after binding the IPC listeners'),
          );
          try {
            const closed = await set.close();
            if (!closed.ok) {
              this.teardownFailures.listenerUnbind.set(effect.attemptId, closed.error);
            }
          } catch {
            this.teardownFailures.listenerUnbind.set(
              effect.attemptId,
              invariantError('the failed bind cleanup threw unexpectedly'),
            );
          }
          this.listenerSetsByAttempt.delete(effect.attemptId);
          this.scheduleEvent({ kind: 'listeners-bind-failed', attemptId: effect.attemptId });
          return;
        }
        this.scheduleEvent({ kind: 'listeners-bound', attemptId: effect.attemptId });
        return;
      }
      case 'unbind-listeners': {
        const set = this.listenerSetsByAttempt.get(effect.attemptId);
        if (set === undefined) {
          // Nothing is bound for this attempt (a bind that never happened, or
          // one already confirmed gone). The gate still governs the report: a
          // faulted after-effect must not be turned into a completed unbind.
          const afterOk = await this.waitGate({ kind: 'after-effect', effect });
          if (afterOk) {
            this.teardownFailures.listenerUnbind.delete(effect.attemptId);
            this.scheduleEvent({ kind: 'listeners-unbound', attemptId: effect.attemptId });
            return;
          }
          this.recordUnbindFailure(
            effect.attemptId,
            invariantError('the effect gate failed after unbinding the IPC listeners'),
          );
          this.scheduleEvent({ kind: 'listeners-unbind-failed', attemptId: effect.attemptId });
          return;
        }
        let failure: CoordinatorError | null = null;
        try {
          const result = await set.close();
          if (!result.ok) {
            failure = result.error;
          }
        } catch {
          // close() is contracted to return its failure Result; a set that
          // throws instead still reaches the dedicated unbind-failure path
          // (D-11) so the model keeps the listener pending and the waiter
          // observes the failure.
          failure = invariantError('unbinding the IPC listeners failed unexpectedly');
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (failure === null && afterOk) {
          this.listenerSetsByAttempt.delete(effect.attemptId);
          this.teardownFailures.listenerUnbind.delete(effect.attemptId);
          this.scheduleEvent({ kind: 'listeners-unbound', attemptId: effect.attemptId });
          return;
        }
        // The listener may still be bound. Report the failure so the model
        // keeps the resource pending; only an explicit later close retries it
        // (the same discipline as a failed store close or heartbeat stop).
        this.recordUnbindFailure(
          effect.attemptId,
          failure ?? invariantError('the effect gate failed after unbinding the IPC listeners'),
        );
        this.scheduleEvent({ kind: 'listeners-unbind-failed', attemptId: effect.attemptId });
        return;
      }
      case 'start-heartbeat': {
        let failure: CoordinatorError | null = null;
        try {
          this.scheduler.start(this.heartbeatIntervalMs, () => {
            this.onHeartbeatTick(effect.attemptId);
          });
        } catch {
          failure = invariantError('the heartbeat scheduler rejected start');
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (failure === null && !afterOk) {
          failure = invariantError('the effect gate failed after starting the heartbeat');
          try {
            this.scheduler.stop();
          } catch {
            // The failure below remains the reported outcome.
          }
        }
        if (failure === null) {
          this.scheduleEvent({ kind: 'heartbeat-started', attemptId: effect.attemptId });
        } else {
          this.recordAttemptFailure(effect.attemptId, failure);
          this.scheduleEvent({ kind: 'heartbeat-start-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'stop-heartbeat': {
        let failure: CoordinatorError | null = null;
        try {
          this.scheduler.stop();
        } catch {
          failure = invariantError('the heartbeat scheduler rejected stop');
        }
        const afterOk = await this.waitGate({ kind: 'after-effect', effect });
        if (failure === null && !afterOk) {
          failure = invariantError('the effect gate failed after stopping the heartbeat');
        }
        if (failure === null) {
          this.teardownFailures.heartbeatStop.delete(effect.attemptId);
          this.scheduleEvent({ kind: 'heartbeat-stopped', attemptId: effect.attemptId });
        } else {
          this.teardownFailures.heartbeatStop.set(effect.attemptId, failure);
          this.notifyWaiters();
          this.scheduleEvent({ kind: 'heartbeat-stop-failed', attemptId: effect.attemptId });
        }
        return;
      }
      case 'settle-recovered-intent':
        // The ledger already promoted the record inside runRecovery; this effect only
        // releases the coordinator's own outstanding entry for exactly this intent.
        await this.waitGate({ kind: 'after-effect', effect });
        this.scheduleEvent({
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

  private failEffectBefore(effect: CoordinatorEffect): void {
    const failure = invariantError('the effect gate failed before the effect ran');
    switch (effect.effect) {
      case 'open-store':
        this.recordAttemptFailure(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'open-failed', attemptId: effect.attemptId });
        return;
      case 'close-store':
        this.teardownFailures.storeClose.set(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'store-close-failed', attemptId: effect.attemptId });
        return;
      case 'run-recovery':
        this.recoveryOutcomes.set(effect.recoveryId, { ok: false, error: failure });
        this.scheduleEvent({ kind: 'recovery-failed', recoveryId: effect.recoveryId });
        return;
      case 'bind-listeners':
        this.recordAttemptFailure(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'listeners-bind-failed', attemptId: effect.attemptId });
        return;
      case 'unbind-listeners':
        // The unbind never ran: report the failure under the listener's attempt
        // id, never a completed unbind over a listener that may still be bound.
        // The notification is synchronous so the waiter wakes before any later
        // cleanup can be reported.
        this.recordUnbindFailure(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'listeners-unbind-failed', attemptId: effect.attemptId });
        return;
      case 'start-heartbeat':
        this.recordAttemptFailure(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'heartbeat-start-failed', attemptId: effect.attemptId });
        return;
      case 'stop-heartbeat':
        this.teardownFailures.heartbeatStop.set(effect.attemptId, failure);
        this.scheduleEvent({ kind: 'heartbeat-stop-failed', attemptId: effect.attemptId });
        return;
      case 'settle-recovered-intent':
        this.scheduleEvent({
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

  private onHeartbeatTick(attemptId: number): void {
    if (this.heartbeatQueued) {
      return;
    }
    this.heartbeatQueued = true;
    this.schedule(async () => {
      try {
        await this.heartbeatOnce(attemptId);
      } finally {
        this.heartbeatQueued = false;
      }
    });
  }

  private async heartbeatOnce(attemptId: number): Promise<void> {
    if (this.state.heartbeat.phase !== 'RUNNING' || this.state.heartbeat.attemptId !== attemptId) {
      return;
    }
    const store = this.storesByAttempt.get(attemptId) ?? null;
    if (store === null) {
      this.observeLedgerFailure(attemptId, { code: 'E_LEDGER_OWNERSHIP_LOST' }, true);
      return;
    }
    const operationId = this.beginStoreOperation();
    try {
      const beforeOk = await this.waitGate({
        kind: 'before-store-operation',
        action: 'heartbeat',
        operationId,
        attemptId,
      });
      if (!beforeOk) {
        return;
      }
      const result = await store.heartbeat();
      await this.waitGate({
        kind: 'after-store-operation',
        action: 'heartbeat',
        operationId,
        attemptId,
      });
      if (!result.ok) {
        this.observeLedgerFailure(attemptId, result.error, true);
        // A transient non-ownership failure (busy, io) is not lease loss: the heartbeat
        // timer keeps running and the next tick retries. Only E_LEDGER_OWNERSHIP_LOST
        // degrades the coordinator, because only that means the fence is gone.
      }
    } finally {
      this.endStoreOperation(operationId);
    }
  }

  private beginStoreOperation(): number {
    const operationId = this.nextStoreOperationId;
    this.nextStoreOperationId += 1;
    this.pendingStoreRequests.add(operationId);
    return operationId;
  }

  private endStoreOperation(operationId: number): void {
    this.pendingStoreRequests.delete(operationId);
    this.notifyWaiters();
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
    try {
      return await operation();
    } catch {
      return this.invariantFailure();
    }
  }

  // ------------------------------------------------------------- operations

  async start(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const attemptId = await this.enqueue<number | CoordinatorResult<DaemonStatus>>(() => {
        const denied = this.deny('start');
        if (denied) {
          return denied;
        }
        this.transitionNow({ kind: 'start-requested' });
        const id = this.state.attempt?.id;
        if (id === undefined) {
          return refusal('E_DAEMON_NOT_READY');
        }
        this.attemptOutcomes.set(id, { failure: null, done: false });
        return id;
      });
      if (typeof attemptId !== 'number') {
        return attemptId;
      }
      const waitOutcome = await this.waitFor(
        () => this.attemptOutcomes.get(attemptId)?.done === true,
        this.operationWaitTimeoutMs,
        false,
      );
      if (waitOutcome === 'timeout') {
        // Bounded failsafe (D-11): an unforeseen escape must degrade to a
        // fail-closed invariant failure instead of an unbounded wait.
        this.attemptOutcomes.delete(attemptId);
        return this.invariantFailure();
      }
      const outcome = this.attemptOutcomes.get(attemptId);
      this.attemptOutcomes.delete(attemptId);
      if (outcome?.failure) {
        return { ok: false, error: outcome.failure };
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
      const requested = await this.enqueue<
        { readonly keys: readonly number[] } | { readonly refused: CoordinatorResult<DaemonStatus> }
      >(() => {
        const denied = this.deny('close');
        if (denied) {
          return { refused: denied };
        }
        const keys = this.teardownResourceKeys();
        // This explicit close owns any retry it initiates; do not let a prior failure for
        // the same resources satisfy this caller's wait before the retry has run. Clear
        // every teardown resource for every tracked resource key, not just one of them.
        this.clearTeardownFailures(keys);
        this.transitionNow({ kind: 'close-requested' });
        return { keys };
      });
      if ('refused' in requested) {
        return requested.refused;
      }
      const failureKeys: readonly number[] = requested.keys;
      const waitOutcome = await this.waitFor(
        () => this.state.lifecycle === 'STOPPED' || this.hasTeardownFailure(failureKeys),
        this.operationWaitTimeoutMs,
        false,
      );
      if (waitOutcome === 'timeout') {
        return this.invariantFailure();
      }
      const closeFailure = this.teardownFailureFor(failureKeys);
      if (closeFailure !== undefined) {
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
      const isRequestDrained = (): boolean =>
        isDrained(this.state) && this.pendingStoreRequests.size === 0;
      const entered = await this.enqueue<
        | { readonly kind: 'refused'; readonly result: CoordinatorResult<DaemonStatus> }
        | { readonly kind: 'settled'; readonly status: DaemonStatus }
        | { readonly kind: 'wait'; readonly promise: Promise<WaitOutcome> }
      >(() => {
        const denied = this.deny('quiesce');
        if (denied) {
          return { kind: 'refused', result: denied };
        }
        this.transitionNow({ kind: 'quiesce-requested' });
        if (this.state.lifecycle !== 'QUIESCING') {
          return { kind: 'refused', result: refusal('E_DAEMON_NOT_READY') };
        }
        if (isRequestDrained()) {
          return { kind: 'settled', status: this.status() };
        }
        // Register the waiter inside this same FIFO turn so no later resume,
        // shutdown, close, or reacquire can interleave before waitFor attaches.
        return {
          kind: 'wait',
          promise: this.waitFor(
            () => this.state.lifecycle !== 'QUIESCING' || isRequestDrained(),
            timeout,
            true,
          ),
        };
      });
      if (entered.kind === 'refused') {
        return entered.result;
      }
      if (entered.kind === 'settled') {
        return daemonOk(entered.status);
      }
      const outcome = await entered.promise;
      if (outcome === 'timeout') {
        return refusal('E_DAEMON_DISPATCHES_OUTSTANDING');
      }
      if (outcome === 'abandoned') {
        return refusal('E_DAEMON_DRAIN_ABANDONED');
      }
      // Belt-and-suspenders: never report a completed quiescence if lifecycle
      // left QUIESCING or new/pending request bookkeeping is still present.
      if (this.state.lifecycle !== 'QUIESCING' || !isRequestDrained()) {
        return refusal('E_DAEMON_DRAIN_ABANDONED');
      }
      return daemonOk(this.status());
    });
  }

  async resume(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () =>
      this.enqueue(() => {
        const denied = this.deny('resume');
        if (denied) {
          return denied;
        }
        this.transitionNow({ kind: 'resume-requested' });
        return daemonOk(this.status());
      }),
    );
  }

  async reacquire(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const attemptId = await this.enqueue<number | CoordinatorResult<DaemonStatus>>(() => {
        const denied = this.deny('reacquire');
        if (denied) {
          return denied;
        }
        this.transitionNow({ kind: 'reacquire-requested' });
        const id = this.state.attempt?.id;
        if (id === undefined) {
          return refusal('E_DAEMON_NOT_READY');
        }
        this.attemptOutcomes.set(id, { failure: null, done: false });
        return id;
      });
      if (typeof attemptId !== 'number') {
        return attemptId;
      }
      const waitOutcome = await this.waitFor(
        () => this.attemptOutcomes.get(attemptId)?.done === true,
        this.operationWaitTimeoutMs,
        false,
      );
      if (waitOutcome === 'timeout') {
        // Bounded failsafe (D-11): an unforeseen escape must degrade to a
        // fail-closed invariant failure instead of an unbounded wait.
        this.attemptOutcomes.delete(attemptId);
        return this.invariantFailure();
      }
      const outcome = this.attemptOutcomes.get(attemptId);
      this.attemptOutcomes.delete(attemptId);
      if (outcome?.failure) {
        return { ok: false, error: outcome.failure };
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
      const requested = await this.enqueue<
        { readonly keys: readonly number[] } | { readonly refused: CoordinatorResult<DaemonStatus> }
      >(() => {
        const denied = this.deny('shutdown');
        if (denied) {
          return { refused: denied };
        }
        const keys = this.teardownResourceKeys();
        this.transitionNow({ kind: 'shutdown-requested' });
        if (this.state.lifecycle !== 'STOPPING' && this.state.lifecycle !== 'STOPPED') {
          return { refused: refusal('E_DAEMON_NOT_READY') };
        }
        return { keys };
      });
      if ('refused' in requested) {
        return requested.refused;
      }
      if (this.state.lifecycle === 'STOPPED') {
        return daemonOk(this.status());
      }
      const failureKeys: readonly number[] = requested.keys;
      const outcome = await this.waitFor(
        () => this.state.lifecycle === 'STOPPED' || this.hasTeardownFailure(failureKeys),
        timeout,
        true,
      );
      if (outcome === 'timeout') {
        return refusal('E_DAEMON_DISPATCHES_OUTSTANDING');
      }
      if (outcome === 'abandoned') {
        return refusal('E_DAEMON_DRAIN_ABANDONED');
      }
      const closeFailure = this.teardownFailureFor(failureKeys);
      if (closeFailure !== undefined) {
        return { ok: false, error: closeFailure };
      }
      return daemonOk(this.status());
    });
  }

  async heartbeat(): Promise<CoordinatorResult<DaemonStatus>> {
    return this.runGuarded(async () => {
      const operationId = this.beginStoreOperation();
      try {
        return await this.enqueue(async () => {
          const denied = this.deny('heartbeat');
          if (denied) {
            return denied;
          }
          const attemptId = this.currentStoreAttemptId();
          const store = this.currentStore();
          if (store === null || attemptId === null) {
            return refusal('E_DAEMON_NOT_READY');
          }
          const beforeOk = await this.waitGate({
            kind: 'before-store-operation',
            action: 'heartbeat',
            operationId,
            attemptId,
          });
          if (!beforeOk) {
            return this.invariantFailure();
          }
          const result = await store.heartbeat();
          const afterOk = await this.waitGate({
            kind: 'after-store-operation',
            action: 'heartbeat',
            operationId,
            attemptId,
          });
          if (!result.ok) {
            this.observeLedgerFailure(attemptId, result.error, true);
            return { ok: false, error: result.error };
          }
          return afterOk ? daemonOk(this.status()) : this.invariantFailure();
        });
      } finally {
        this.endStoreOperation(operationId);
      }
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
      const operationId = this.beginStoreOperation();
      try {
        return await this.enqueue(async () => {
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
          const attemptId = this.currentStoreAttemptId();
          const store = this.currentStore();
          if (store === null || attemptId === null) {
            return refusal('E_DAEMON_NOT_READY');
          }
          const beforeOk = await this.waitGate({
            kind: 'before-store-operation',
            action: 'recordDispatchStart',
            operationId,
            attemptId,
          });
          if (!beforeOk) {
            return this.invariantFailure();
          }
          const result = await store.recordDispatchStart(request);
          const afterOk = await this.waitGate({
            kind: 'after-store-operation',
            action: 'recordDispatchStart',
            operationId,
            attemptId,
          });
          if (result.ok) {
            // Publish the outstanding entry in this same queue turn: no later-arriving
            // quiesce or recovery can observe the durable DISPATCHED row as undrained.
            this.transitionNow({
              kind: 'dispatch-recorded',
              entry: {
                intentId: request.intentId,
                requestId: meta.requestId,
                startedAtMs: this.now(),
              },
            });
            return afterOk ? result : this.invariantFailure();
          }
          this.observeLedgerFailure(attemptId, result.error, true);
          return result;
        });
      } finally {
        this.endStoreOperation(operationId);
      }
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
      const recoveryId = await this.enqueue<number | CoordinatorResult<RecoveryReport>>(() => {
        const denied = this.deny('runRecovery');
        if (denied) {
          return denied;
        }
        if (this.pendingStoreRequests.size !== 0 || !isDrained(this.state)) {
          return refusal('E_DAEMON_NOT_READY');
        }
        this.transitionNow({ kind: 'recovery-requested' });
        const id = this.state.recovery?.id;
        if (id === undefined) {
          return this.invariantFailure();
        }
        this.recoveryRequests.set(id, request?.recoveredAt ?? null);
        return id;
      });
      if (typeof recoveryId !== 'number') {
        return recoveryId;
      }
      const waitOutcome = await this.waitFor(
        () => this.recoveryOutcomes.has(recoveryId) && this.state.recovery?.id !== recoveryId,
        this.operationWaitTimeoutMs,
        false,
      );
      if (waitOutcome === 'timeout') {
        // Bounded failsafe (D-11): an unforeseen escape must degrade to a
        // fail-closed invariant failure instead of an unbounded wait.
        this.recoveryOutcomes.delete(recoveryId);
        this.recoveryRequests.delete(recoveryId);
        return this.invariantFailure();
      }
      const outcome = this.recoveryOutcomes.get(recoveryId);
      this.recoveryOutcomes.delete(recoveryId);
      this.recoveryRequests.delete(recoveryId);
      if (outcome === undefined) {
        return this.invariantFailure();
      }
      return outcome.ok ? daemonOk(outcome.value) : outcome;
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
      const operationId = this.beginStoreOperation();
      try {
        return await this.enqueue(async () => {
          const denied = this.deny(action, outstandingTarget);
          if (denied) {
            return denied;
          }
          const attemptId = this.currentStoreAttemptId();
          const store = this.currentStore();
          if (store === null || attemptId === null) {
            return refusal('E_DAEMON_NOT_READY');
          }
          const beforeOk = await this.waitGate({
            kind: 'before-store-operation',
            action,
            operationId,
            attemptId,
          });
          if (!beforeOk) {
            return this.invariantFailure();
          }
          const result = await call(store);
          const afterOk = await this.waitGate({
            kind: 'after-store-operation',
            action,
            operationId,
            attemptId,
          });
          if (!result.ok) {
            this.observeLedgerFailure(attemptId, result.error, true);
            return result;
          }
          return afterOk ? result : this.invariantFailure();
        });
      } finally {
        this.endStoreOperation(operationId);
      }
    });
  }

  private settlement(
    action: 'commitDispatchedIntent' | 'markUnknownOutcome',
    intentId: string,
    call: (store: LedgerStore) => Promise<LedgerResult<LedgerIntent>>,
  ): Promise<CoordinatorResult<LedgerIntent>> {
    return this.runGuarded(async () => {
      const operationId = this.beginStoreOperation();
      try {
        const turn = await this.enqueue<{
          readonly result: CoordinatorResult<LedgerIntent>;
          readonly finalTeardownKeys: readonly number[] | null;
        }>(async () => {
          const outstanding = this.hasOutstanding(intentId);
          const denied = this.deny(action, outstanding);
          if (denied) {
            return { result: denied, finalTeardownKeys: null };
          }
          const attemptId = this.currentStoreAttemptId();
          const store = this.currentStore();
          if (store === null || attemptId === null) {
            return {
              result: refusal('E_DAEMON_NOT_READY'),
              finalTeardownKeys: null,
            };
          }
          const beforeOk = await this.waitGate({
            kind: 'before-store-operation',
            action,
            operationId,
            attemptId,
          });
          if (!beforeOk) {
            return {
              result: this.invariantFailure(),
              finalTeardownKeys: null,
            };
          }
          const result = await call(store);
          const afterOk = await this.waitGate({
            kind: 'after-store-operation',
            action,
            operationId,
            attemptId,
          });
          if (result.ok) {
            this.transitionNow({ kind: 'dispatch-settled', intentId });
            // Only the settlement that drained the final outstanding entry can unblock
            // shutdown completion. A non-final settlement returns its own ledger result;
            // waiting for the full drain would deadlock a sequential client.
            const finalSettlement =
              this.state.lifecycle === 'STOPPING' && this.state.outstanding.length === 0;
            return {
              result: afterOk ? result : this.invariantFailure(),
              finalTeardownKeys: finalSettlement ? this.teardownResourceKeys() : null,
            };
          }
          this.observeLedgerFailure(attemptId, result.error, true);
          return { result, finalTeardownKeys: null };
        });
        const teardownKeys = turn.finalTeardownKeys;
        if (turn.result.ok && teardownKeys !== null) {
          // Teardown was initiated by this final settlement. Wait outside the queue for its
          // already-scheduled effects, but only for the tracked resource keys: an unrelated
          // stale failure must not make the caller observe success while teardown is wedged.
          const waitOutcome = await this.waitFor(
            () => this.state.lifecycle === 'STOPPED' || this.hasTeardownFailure(teardownKeys),
            this.operationWaitTimeoutMs,
            false,
          );
          if (waitOutcome === 'timeout') {
            return this.invariantFailure();
          }
        }
        return turn.result;
      } finally {
        this.endStoreOperation(operationId);
      }
    });
  }
}
