/**
 * Admission and transition rules for the daemon coordinator.
 *
 * The model is pure and total. It also models the resources an attempt can create: a store,
 * listeners, and a heartbeat. Every asynchronous completion is correlated with the attempt
 * that created it. A late success is therefore a resource to clean up, never an event that
 * can be ignored merely because its attempt is no longer current.
 *
 * No caller identity appears here. Authority is the caller's facade, expressed by which
 * method was reached; this model decides what that action may do.
 */

import type { DaemonErrorCode } from './errors.js';
import type {
  CoordinatorContext,
  DaemonLifecycle,
  DaemonStartupPhase,
  DaemonStatus,
} from './lifecycle-types.js';
import type { OutstandingEntry } from './outstanding.js';

/** Every operation the coordinator admits or refuses. */
export type DaemonAction =
  | 'prepareIntent'
  | 'recordDispatchStart'
  | 'commitDispatchedIntent'
  | 'markUnknownOutcome'
  | 'markFailedSafe'
  | 'recordInconclusiveProbe'
  | 'reconcileCommit'
  | 'reconcileAbsent'
  | 'applyTargetEvidence'
  | 'evaluateIntentCollision'
  | 'listClaims'
  | 'getIntent'
  | 'requestHumanResolution'
  | 'resolveHuman'
  | 'registerRetryAuthorization'
  | 'createSupersedingIntent'
  | 'runRecovery'
  | 'runRetention'
  | 'inspectIntegrity'
  | 'describe'
  | 'start'
  | 'quiesce'
  | 'resume'
  | 'reacquire'
  | 'shutdown'
  | 'close'
  | 'status'
  | 'heartbeat';

export type AdmissionDecision =
  { readonly admissible: true } | { readonly admissible: false; readonly code: DaemonErrorCode };

const admitted: AdmissionDecision = { admissible: true };
const NOT_READY: AdmissionDecision = { admissible: false, code: 'E_DAEMON_NOT_READY' };

function refused(code: DaemonErrorCode): AdmissionDecision {
  return { admissible: false, code };
}

function isSettlement(action: DaemonAction): boolean {
  return action === 'commitDispatchedIntent' || action === 'markUnknownOutcome';
}

function isReadOnly(action: DaemonAction): boolean {
  return (
    action === 'getIntent' ||
    action === 'listClaims' ||
    action === 'inspectIntegrity' ||
    action === 'describe'
  );
}

/**
 * Admission while the heartbeat timer is stopping. The store is deliberately still available:
 * a shutdown drain must settle outstanding work before it can close, and a degraded
 * coordinator must let reads inspect and settlement reach the fence. Everything else remains
 * a new operation and waits for a completed stop or is refused.
 */
function admitDuringHeartbeatStop(
  action: DaemonAction,
  context: CoordinatorContext,
): AdmissionDecision {
  const { lifecycle, health, storePhase } = context;
  if (action === 'start' || action === 'reacquire' || action === 'shutdown') {
    return refused('E_DAEMON_ALREADY_RUNNING');
  }
  if (lifecycle === 'STOPPING') {
    if (!isSettlement(action) || storePhase !== 'OPEN') {
      return NOT_READY;
    }
    return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
  }
  if (health === 'DEGRADED' && storePhase === 'OPEN') {
    if (isReadOnly(action)) {
      return admitted;
    }
    if (isSettlement(action)) {
      return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
  }
  return NOT_READY;
}

/**
 * Decides whether an action may run.
 *
 * Reads and settlement survive a lost lease only while a store still exists: once a failed
 * attempt has closed it, there is nothing to inspect or settle against. Reacquisition is not
 * gated on a drain, but it is gated on active lifecycles and completion of earlier cleanup.
 */
export function admit(action: DaemonAction, context: CoordinatorContext): AdmissionDecision {
  const { lifecycle, health, startup, storePhase } = context;

  if (action === 'status' || action === 'close') {
    return admitted;
  }
  if (lifecycle === 'STOPPED') {
    return NOT_READY;
  }
  if (context.resourceCleanupInFlight) {
    return action === 'start' || action === 'reacquire' || action === 'shutdown'
      ? refused('E_DAEMON_ALREADY_RUNNING')
      : NOT_READY;
  }
  if (startup !== 'IDLE') {
    return action === 'start' || action === 'reacquire' || action === 'shutdown'
      ? refused('E_DAEMON_ALREADY_RUNNING')
      : NOT_READY;
  }
  if (context.heartbeatStopping) {
    return admitDuringHeartbeatStop(action, context);
  }
  if (lifecycle === 'CREATED') {
    return action === 'start' && storePhase === 'NONE' ? admitted : NOT_READY;
  }
  if (lifecycle === 'STOPPING') {
    if (isSettlement(action) && storePhase === 'OPEN') {
      return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    return NOT_READY;
  }
  if (action === 'start') {
    return refused('E_DAEMON_ALREADY_RUNNING');
  }
  if (action === 'shutdown') {
    // CREATED/STOPPING/STOPPED were already refused above; shutdown drains from READY or
    // QUIESCING and requires a live (or already-absent) store to close when the drain ends.
    return storePhase === 'OPEN' || storePhase === 'NONE' ? admitted : NOT_READY;
  }
  if (action === 'quiesce') {
    // Quiescing twice is an operator no-op, not an error: the event is inert unless the
    // lifecycle is READY and the store is open. STOPPING and STOPPED were already refused.
    if (lifecycle === 'QUIESCING') {
      return admitted;
    }
    // Only READY remains (CREATED/STOPPING/STOPPED were refused above).
    return storePhase === 'OPEN' ? admitted : NOT_READY;
  }
  if (action === 'reacquire') {
    return health === 'DEGRADED' && (storePhase === 'OPEN' || storePhase === 'NONE')
      ? admitted
      : NOT_READY;
  }
  if (action === 'resume') {
    return lifecycle === 'QUIESCING' && health === 'HEALTHY' && storePhase === 'OPEN'
      ? admitted
      : NOT_READY;
  }
  if (action === 'heartbeat') {
    return health === 'HEALTHY' && storePhase === 'OPEN' ? admitted : NOT_READY;
  }
  if (action === 'runRecovery') {
    if (context.recoveryInFlight) {
      return refused('E_DAEMON_ALREADY_RUNNING');
    }
    return lifecycle === 'QUIESCING' &&
      health === 'HEALTHY' &&
      context.drained &&
      storePhase === 'OPEN'
      ? admitted
      : NOT_READY;
  }
  if (isReadOnly(action)) {
    return storePhase === 'OPEN' ? admitted : NOT_READY;
  }
  if (isSettlement(action)) {
    if (storePhase !== 'OPEN') {
      return NOT_READY;
    }
    return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
  }
  if (lifecycle === 'QUIESCING' || health === 'DEGRADED' || storePhase !== 'OPEN') {
    return NOT_READY;
  }
  return admitted;
}

export const DAEMON_ACTIONS: readonly DaemonAction[] = [
  'prepareIntent',
  'recordDispatchStart',
  'commitDispatchedIntent',
  'markUnknownOutcome',
  'markFailedSafe',
  'recordInconclusiveProbe',
  'reconcileCommit',
  'reconcileAbsent',
  'applyTargetEvidence',
  'evaluateIntentCollision',
  'listClaims',
  'getIntent',
  'requestHumanResolution',
  'resolveHuman',
  'registerRetryAuthorization',
  'createSupersedingIntent',
  'runRecovery',
  'runRetention',
  'inspectIntegrity',
  'describe',
  'start',
  'quiesce',
  'resume',
  'reacquire',
  'shutdown',
  'close',
  'status',
  'heartbeat',
];

export type AttemptPhase = Exclude<DaemonStartupPhase, 'IDLE'>;
export type AttemptKind = 'STARTUP' | 'REACQUISITION';
export type AttemptDisposition = 'ACTIVE' | 'CLEANING_UP' | 'CANCELLED';

export interface AttemptState {
  readonly id: number;
  readonly kind: AttemptKind;
  readonly origin: DaemonLifecycle;
  readonly phase: AttemptPhase;
  readonly disposition: AttemptDisposition;
}

export type CleanupReason = 'REACQUIRE' | 'FAILED_ATTEMPT' | 'SHUTDOWN' | 'CLOSE';

export type StoreState =
  | { readonly phase: 'NONE' }
  | { readonly phase: 'OPENING'; readonly attemptId: number }
  | { readonly phase: 'OPEN'; readonly attemptId: number }
  | {
      readonly phase: 'CLOSING';
      readonly attemptId: number;
      readonly reason: CleanupReason;
      /** A failed close may be retried explicitly; an ordinary repeated close may not. */
      readonly closeFailed: boolean;
    };

export type ListenerState =
  | { readonly phase: 'NONE' }
  | { readonly phase: 'BINDING' | 'BOUND'; readonly attemptId: number }
  | {
      readonly phase: 'UNBINDING';
      readonly attemptId: number;
      /** A failed unbind is retried like a failed store close; the listener may still be bound. */
      readonly unbindFailed: boolean;
    };

export type HeartbeatState =
  | { readonly phase: 'STOPPED' }
  | { readonly phase: 'STARTING' | 'RUNNING'; readonly attemptId: number }
  | {
      readonly phase: 'STOPPING';
      readonly attemptId: number;
      /** A failed stop may be retried explicitly by close; ordinary cleanup may not. */
      readonly stopFailed: boolean;
      /** Why cleanup is waiting, so completion can resume the right teardown. */
      readonly reason: CleanupReason;
    };

export interface RecoveryState {
  readonly id: number;
  /** Recovered intents still awaiting their individual local settlement. */
  readonly pendingIntentIds: readonly string[];
}

export interface CoordinatorState {
  readonly lifecycle: DaemonLifecycle;
  readonly health: 'HEALTHY' | 'DEGRADED';
  readonly schemaVersion: number | null;
  /** Identity is the source of truth; the status count is only its projection. */
  readonly outstanding: readonly OutstandingEntry[];
  readonly store: StoreState;
  readonly listeners: ListenerState;
  readonly heartbeat: HeartbeatState;
  /** Remains present through cleanup, which is what prevents an early retry. */
  readonly attempt: AttemptState | null;
  /** The current startup/reacquisition or operator recovery, if any. */
  readonly recovery: RecoveryState | null;
  /** Recovered ids that were not outstanding. Preserved across later recoveries. */
  readonly divergence: readonly string[];
  readonly nextAttemptId: number;
}

export type DaemonEvent =
  | { readonly kind: 'start-requested' }
  | { readonly kind: 'open-succeeded'; readonly attemptId: number; readonly schemaVersion: number }
  | { readonly kind: 'open-failed'; readonly attemptId: number }
  | { readonly kind: 'integrity-checked'; readonly attemptId: number }
  | {
      readonly kind: 'recovery-requested';
    }
  | {
      readonly kind: 'recovery-completed-with';
      readonly recoveryId: number;
      readonly recoveredIntentIds: readonly string[];
    }
  | { readonly kind: 'recovery-failed'; readonly recoveryId: number }
  | {
      readonly kind: 'recovered-intent-settled';
      readonly recoveryId: number;
      readonly intentId: string;
    }
  | { readonly kind: 'listeners-bound'; readonly attemptId: number }
  | { readonly kind: 'listeners-bind-failed'; readonly attemptId: number }
  | { readonly kind: 'listeners-unbound'; readonly attemptId: number }
  | { readonly kind: 'listeners-unbind-failed'; readonly attemptId: number }
  | { readonly kind: 'heartbeat-started'; readonly attemptId: number }
  | { readonly kind: 'heartbeat-start-failed'; readonly attemptId: number }
  | { readonly kind: 'heartbeat-stopped'; readonly attemptId: number }
  | { readonly kind: 'heartbeat-stop-failed'; readonly attemptId: number }
  | { readonly kind: 'lease-lost'; readonly attemptId: number }
  | { readonly kind: 'lease-available' }
  | { readonly kind: 'quiesce-requested' }
  | { readonly kind: 'quiesce-timed-out' }
  | { readonly kind: 'resume-requested' }
  | { readonly kind: 'reacquire-requested' }
  | { readonly kind: 'shutdown-requested' }
  | { readonly kind: 'shutdown-completed' }
  | { readonly kind: 'close-requested' }
  | { readonly kind: 'attempt-failed'; readonly attemptId: number; readonly phase: AttemptPhase }
  | { readonly kind: 'dispatch-recorded'; readonly entry: OutstandingEntry }
  | { readonly kind: 'dispatch-settled'; readonly intentId: string }
  | { readonly kind: 'store-closed'; readonly attemptId: number }
  | { readonly kind: 'store-close-failed'; readonly attemptId: number };

export const DAEMON_EVENTS: readonly DaemonEvent[] = [
  { kind: 'start-requested' },
  { kind: 'open-succeeded', attemptId: 1, schemaVersion: 5 },
  { kind: 'open-failed', attemptId: 1 },
  { kind: 'integrity-checked', attemptId: 1 },
  { kind: 'recovery-requested' },
  { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
  { kind: 'recovery-failed', recoveryId: 1 },
  { kind: 'recovered-intent-settled', recoveryId: 1, intentId: 'intent-0001' },
  { kind: 'listeners-bound', attemptId: 1 },
  { kind: 'listeners-bind-failed', attemptId: 1 },
  { kind: 'listeners-unbound', attemptId: 1 },
  { kind: 'listeners-unbind-failed', attemptId: 1 },
  { kind: 'heartbeat-started', attemptId: 1 },
  { kind: 'heartbeat-start-failed', attemptId: 1 },
  { kind: 'heartbeat-stopped', attemptId: 1 },
  { kind: 'heartbeat-stop-failed', attemptId: 1 },
  { kind: 'lease-lost', attemptId: 1 },
  { kind: 'lease-available' },
  { kind: 'quiesce-requested' },
  { kind: 'quiesce-timed-out' },
  { kind: 'resume-requested' },
  { kind: 'reacquire-requested' },
  { kind: 'shutdown-requested' },
  { kind: 'shutdown-completed' },
  { kind: 'close-requested' },
  { kind: 'attempt-failed', attemptId: 1, phase: 'ACQUIRING' },
  { kind: 'attempt-failed', attemptId: 1, phase: 'VERIFYING' },
  { kind: 'attempt-failed', attemptId: 1, phase: 'RECOVERING' },
  { kind: 'attempt-failed', attemptId: 1, phase: 'BINDING' },
  { kind: 'attempt-failed', attemptId: 1, phase: 'HEARTBEATING' },
  {
    kind: 'dispatch-recorded',
    entry: { intentId: 'intent-0001', requestId: 'request-0001', startedAtMs: 1 },
  },
  { kind: 'dispatch-settled', intentId: 'intent-0001' },
  { kind: 'store-closed', attemptId: 1 },
  { kind: 'store-close-failed', attemptId: 1 },
];

export type CoordinatorEffect =
  | { readonly effect: 'open-store'; readonly attemptId: number }
  | { readonly effect: 'close-store'; readonly attemptId: number }
  | { readonly effect: 'run-recovery'; readonly recoveryId: number }
  | {
      readonly effect: 'settle-recovered-intent';
      readonly recoveryId: number;
      readonly intentId: string;
    }
  | { readonly effect: 'bind-listeners'; readonly attemptId: number }
  | { readonly effect: 'unbind-listeners'; readonly attemptId: number }
  | { readonly effect: 'start-heartbeat'; readonly attemptId: number }
  | { readonly effect: 'stop-heartbeat'; readonly attemptId: number }
  | { readonly effect: 'resolve-drain-abandoned' };

interface TransitionResult {
  readonly state: CoordinatorState;
  readonly effects: readonly CoordinatorEffect[];
}

export function initialStatus(): DaemonStatus {
  return {
    lifecycle: 'CREATED',
    startup: 'IDLE',
    health: 'DEGRADED',
    outstandingCount: 0,
    schemaVersion: null,
    origin: null,
  };
}

export function initialState(): CoordinatorState {
  return {
    lifecycle: 'CREATED',
    health: 'DEGRADED',
    schemaVersion: null,
    outstanding: [],
    store: { phase: 'NONE' },
    listeners: { phase: 'NONE' },
    heartbeat: { phase: 'STOPPED' },
    attempt: null,
    recovery: null,
    divergence: [],
    nextAttemptId: 1,
  };
}

export function isDrained(state: CoordinatorState): boolean {
  return state.outstanding.length === 0;
}

export function projectStatus(state: CoordinatorState): DaemonStatus {
  return {
    lifecycle: state.lifecycle,
    startup: state.attempt?.phase ?? 'IDLE',
    health: state.health,
    outstandingCount: state.outstanding.length,
    schemaVersion: state.schemaVersion,
    origin: state.attempt?.origin ?? null,
  };
}

export function coordinatorContext(
  state: CoordinatorState,
  outstandingTarget = false,
): CoordinatorContext {
  return {
    lifecycle: state.lifecycle,
    startup: state.attempt?.phase ?? 'IDLE',
    health: state.health,
    storePhase: state.store.phase,
    outstandingTarget,
    drained: isDrained(state),
    recoveryInFlight: state.recovery !== null,
    resourceCleanupInFlight: hardResourceCleanupInFlight(state),
    heartbeatStopping: state.heartbeat.phase === 'STOPPING',
  };
}

function changed(state: CoordinatorState, patch: Partial<CoordinatorState>): CoordinatorState {
  return { ...state, ...patch };
}

function unique(ids: readonly string[]): readonly string[] {
  return [...new Set(ids)];
}

function hardResourceCleanupInFlight(state: CoordinatorState): boolean {
  return (
    state.store.phase === 'OPENING' ||
    state.store.phase === 'CLOSING' ||
    state.listeners.phase === 'BINDING' ||
    state.listeners.phase === 'UNBINDING' ||
    state.heartbeat.phase === 'STARTING'
  );
}

/**
 * Lifecycle transitions that open or replace resources serialize against a pending heartbeat
 * stop as well as hard cleanup. Admission is different: a pending stop must not refuse the
 * settlement or degraded reads that the contract keeps alive until the store closes.
 */
function resourceTransitionInFlight(state: CoordinatorState): boolean {
  return hardResourceCleanupInFlight(state) || state.heartbeat.phase === 'STOPPING';
}

function abandonedDrain(state: CoordinatorState): readonly CoordinatorEffect[] {
  // A drain is abandoned when leaving a drain with work still outstanding, OR
  // when leaving QUIESCING at all: a quiesce may still be waiting on admitted
  // store requests even with zero outstanding dispatches, so every path that
  // exits QUIESCING must wake that waiter as abandoned rather than settled.
  return state.outstanding.length > 0 || state.lifecycle === 'QUIESCING'
    ? [{ effect: 'resolve-drain-abandoned' }]
    : [];
}

/**
 * Resume and shutdown may cancel an operator recovery that has not completed, but must not
 * cancel already-issued recovered-intent settlements: those settlements are what lets the
 * outstanding set drain. Attempt recovery is re-run by reacquisition, so that path resets it.
 */
function recoveryForContinuedSettlement(state: CoordinatorState): RecoveryState | null {
  return state.recovery !== null && state.recovery.pendingIntentIds.length > 0
    ? state.recovery
    : null;
}

function stopHeartbeat(
  state: CoordinatorState,
  reason: CleanupReason,
  retryFailed = false,
): TransitionResult {
  if (state.heartbeat.phase === 'RUNNING') {
    return {
      state: changed(state, {
        heartbeat: {
          phase: 'STOPPING',
          attemptId: state.heartbeat.attemptId,
          stopFailed: false,
          reason,
        },
      }),
      effects: [{ effect: 'stop-heartbeat', attemptId: state.heartbeat.attemptId }],
    };
  }
  if (state.heartbeat.phase === 'STOPPING' && state.heartbeat.stopFailed && retryFailed) {
    return {
      state: changed(state, {
        heartbeat: { ...state.heartbeat, stopFailed: false, reason },
      }),
      effects: [{ effect: 'stop-heartbeat', attemptId: state.heartbeat.attemptId }],
    };
  }
  return { state, effects: [] };
}

/** Emits listener/store teardown once the heartbeat is terminal or not yet started. */
function resourceCleanup(
  state: CoordinatorState,
  reason: CleanupReason,
  emitClosingStore = false,
): TransitionResult {
  let current = state;
  const effects: CoordinatorEffect[] = [];

  if (current.listeners.phase === 'BOUND') {
    effects.push({ effect: 'unbind-listeners', attemptId: current.listeners.attemptId });
    current = changed(current, {
      listeners: {
        phase: 'UNBINDING',
        attemptId: current.listeners.attemptId,
        unbindFailed: false,
      },
    });
  } else if (current.listeners.phase === 'UNBINDING' && current.listeners.unbindFailed) {
    // A failed unbind is retried like a failed store close: the listener may
    // still be bound, and cleanup cannot finish until it is gone.
    effects.push({ effect: 'unbind-listeners', attemptId: current.listeners.attemptId });
    current = changed(current, {
      listeners: { ...current.listeners, unbindFailed: false },
    });
  }

  if (current.store.phase === 'OPEN') {
    const attemptId = current.store.attemptId;
    effects.push({ effect: 'close-store', attemptId });
    current = changed(current, {
      store: { phase: 'CLOSING', attemptId, reason, closeFailed: false },
    });
  } else if (current.store.phase === 'CLOSING' && (current.store.closeFailed || emitClosingStore)) {
    // Only an explicit close retries a failed close.
    effects.push({ effect: 'close-store', attemptId: current.store.attemptId });
    current = changed(current, {
      store: { ...current.store, closeFailed: false, reason: 'CLOSE' },
    });
  }

  return { state: current, effects };
}

/**
 * Begins resource teardown. If a heartbeat stop is needed (or already failed and may not be
 * retried), only the stop effect is emitted here; listener/store cleanup resumes from the
 * `heartbeat-stopped` completion. A heartbeat that has not started yet does not block cleanup.
 */
function beginCleanup(
  state: CoordinatorState,
  reason: CleanupReason,
  retryHeartbeatStop = false,
): TransitionResult {
  const stopped = stopHeartbeat(state, reason, retryHeartbeatStop);
  if (stopped.effects.length > 0 || state.heartbeat.phase === 'STOPPING') {
    return withEffects(stopped.state, stopped.effects);
  }
  const cleaned = resourceCleanup(stopped.state, reason);
  return withEffects(cleaned.state, cleaned.effects);
}

/**
 * Continues a reacquisition only after every old resource is terminal, finishes a failed
 * attempt only after its resources are gone, and reaches STOPPED only after all resources
 * are gone. No effect is emitted by finalisation itself except the serialized replacement open.
 */
function settleResources(state: CoordinatorState): TransitionResult {
  let current = state;
  const effects: CoordinatorEffect[] = [];
  const attempt = current.attempt;

  if (
    attempt?.disposition === 'ACTIVE' &&
    attempt.kind === 'REACQUISITION' &&
    attempt.phase === 'ACQUIRING' &&
    current.lifecycle !== 'STOPPING' &&
    current.store.phase === 'NONE' &&
    current.listeners.phase === 'NONE' &&
    current.heartbeat.phase === 'STOPPED'
  ) {
    current = changed(current, {
      store: { phase: 'OPENING', attemptId: attempt.id },
    });
    effects.push({ effect: 'open-store', attemptId: attempt.id });
  }

  const pending = current.attempt;
  if (
    pending !== null &&
    pending.disposition !== 'ACTIVE' &&
    current.store.phase === 'NONE' &&
    current.listeners.phase === 'NONE' &&
    current.heartbeat.phase === 'STOPPED'
  ) {
    current = changed(current, {
      attempt: null,
      lifecycle: current.lifecycle === 'STOPPING' ? 'STOPPING' : pending.origin,
      health: 'DEGRADED',
    });
  }

  if (
    current.lifecycle === 'STOPPING' &&
    current.attempt === null &&
    current.store.phase === 'NONE' &&
    current.listeners.phase === 'NONE' &&
    current.heartbeat.phase === 'STOPPED' &&
    current.recovery === null
  ) {
    current = changed(current, { lifecycle: 'STOPPED', health: 'DEGRADED' });
  }

  return { state: current, effects };
}

function withEffects(
  state: CoordinatorState,
  effects: readonly CoordinatorEffect[],
): TransitionResult {
  const settled = settleResources(state);
  return { state: settled.state, effects: [...effects, ...settled.effects] };
}

function cleanupAttempt(
  state: CoordinatorState,
  disposition: 'CLEANING_UP' | 'CANCELLED',
  retryHeartbeatStop = false,
): TransitionResult {
  const attempt = state.attempt;
  if (attempt === null) {
    return { state, effects: [] };
  }

  const current = changed(state, {
    attempt: { ...attempt, disposition },
    health: 'DEGRADED',
    recovery: null,
  });
  return beginCleanup(
    current,
    disposition === 'CANCELLED' ? 'CLOSE' : 'FAILED_ATTEMPT',
    retryHeartbeatStop,
  );
}

function cleanupWithoutAttempt(
  state: CoordinatorState,
  reason: 'SHUTDOWN' | 'CLOSE',
  retryHeartbeatStop = false,
): TransitionResult {
  let current = changed(state, { health: 'DEGRADED', recovery: null });
  // Record that teardown has begun before waiting for the heartbeat. This distinguishes a
  // shutdown drain (store still OPEN) from teardown waiting on heartbeat termination.
  if (
    (current.heartbeat.phase === 'RUNNING' || current.heartbeat.phase === 'STOPPING') &&
    current.store.phase === 'OPEN'
  ) {
    current = changed(current, {
      store: {
        phase: 'CLOSING',
        attemptId: current.store.attemptId,
        reason,
        closeFailed: false,
      },
    });
  }
  return beginCleanup(current, reason, retryHeartbeatStop);
}

function partitionRecovery(
  state: CoordinatorState,
  ids: readonly string[],
): { readonly matched: readonly string[]; readonly unmatched: readonly string[] } {
  const outstanding = new Set(state.outstanding.map((entry) => entry.intentId));
  const requested = unique(ids);
  return {
    matched: requested.filter((id) => outstanding.has(id)),
    unmatched: requested.filter((id) => !outstanding.has(id)),
  };
}

function acceptRecovery(
  state: CoordinatorState,
  recoveryId: number,
  recoveredIntentIds: readonly string[],
): TransitionResult {
  const { matched, unmatched } = partitionRecovery(state, recoveredIntentIds);
  const effects: CoordinatorEffect[] = matched.map((intentId) => ({
    effect: 'settle-recovered-intent',
    recoveryId,
    intentId,
  }));
  const current = changed(state, {
    recovery: matched.length === 0 ? null : { id: recoveryId, pendingIntentIds: matched },
    divergence: unique([...state.divergence, ...unmatched]),
  });

  const attempt = current.attempt;
  if (
    attempt?.id === recoveryId &&
    attempt.disposition === 'ACTIVE' &&
    attempt.phase === 'RECOVERING'
  ) {
    effects.push({ effect: 'bind-listeners', attemptId: attempt.id });
    return withEffects(
      changed(current, {
        attempt: { ...attempt, phase: 'BINDING' },
        listeners: { phase: 'BINDING', attemptId: attempt.id },
      }),
      effects,
    );
  }
  return withEffects(current, effects);
}

/** Applies one event, returning the next state and the effects the host must perform. */
export function transition(state: CoordinatorState, event: DaemonEvent): TransitionResult {
  // Terminal means terminal in every field, not merely in lifecycle. Legal late completions
  // cannot exist here because STOPPED is reached only after every resource is terminal.
  if (state.lifecycle === 'STOPPED') {
    return { state, effects: [] };
  }

  switch (event.kind) {
    case 'start-requested': {
      if (
        state.lifecycle !== 'CREATED' ||
        state.attempt !== null ||
        state.store.phase !== 'NONE' ||
        state.listeners.phase !== 'NONE' ||
        state.heartbeat.phase !== 'STOPPED'
      ) {
        return { state, effects: [] };
      }
      const id = state.nextAttemptId;
      return {
        state: changed(state, {
          nextAttemptId: id + 1,
          attempt: {
            id,
            kind: 'STARTUP',
            origin: 'CREATED',
            phase: 'ACQUIRING',
            disposition: 'ACTIVE',
          },
          store: { phase: 'OPENING', attemptId: id },
          health: 'DEGRADED',
          recovery: null,
        }),
        effects: [{ effect: 'open-store', attemptId: id }],
      };
    }

    case 'open-succeeded': {
      const currentAttempt = state.attempt;
      if (state.store.phase === 'OPENING' && state.store.attemptId === event.attemptId) {
        const opened = changed(state, {
          store: { phase: 'OPEN', attemptId: event.attemptId },
          schemaVersion: event.schemaVersion,
        });
        if (
          currentAttempt?.id === event.attemptId &&
          currentAttempt.disposition === 'ACTIVE' &&
          currentAttempt.phase === 'ACQUIRING' &&
          state.lifecycle !== 'STOPPING'
        ) {
          return {
            state: changed(opened, {
              attempt: { ...currentAttempt, phase: 'VERIFYING' },
              health: 'HEALTHY',
            }),
            effects: [],
          };
        }
        // A late open is a real store and lease. Close it; never just forget it.
        return withEffects(
          changed(opened, {
            store: {
              phase: 'CLOSING',
              attemptId: event.attemptId,
              reason: state.lifecycle === 'STOPPING' ? 'CLOSE' : 'FAILED_ATTEMPT',
              closeFailed: false,
            },
            health: 'DEGRADED',
          }),
          [{ effect: 'close-store', attemptId: event.attemptId }],
        );
      }
      // An unknown success can belong to an older open. It still names a live resource.
      return {
        state:
          state.store.phase === 'NONE'
            ? changed(state, {
                store: {
                  phase: 'CLOSING',
                  attemptId: event.attemptId,
                  reason: 'CLOSE',
                  closeFailed: false,
                },
                schemaVersion: event.schemaVersion,
                health: 'DEGRADED',
              })
            : state,
        effects: [{ effect: 'close-store', attemptId: event.attemptId }],
      };
    }

    case 'open-failed': {
      if (state.store.phase !== 'OPENING' || state.store.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      const withoutStore = changed(state, { store: { phase: 'NONE' }, schemaVersion: null });
      const attempt = state.attempt;
      if (attempt?.id === event.attemptId && attempt.disposition === 'ACTIVE') {
        return cleanupAttempt(withoutStore, 'CLEANING_UP');
      }
      return withEffects(withoutStore, []);
    }

    case 'attempt-failed': {
      if (state.attempt?.id !== event.attemptId || state.attempt.disposition !== 'ACTIVE') {
        return { state, effects: [] };
      }
      // If open is still pending this is not proof that no store exists. Cleanup leaves
      // OPENING in place and handles either definitive failure or late success afterwards.
      return cleanupAttempt(state, 'CLEANING_UP');
    }

    case 'integrity-checked': {
      const attempt = state.attempt;
      if (
        attempt?.id !== event.attemptId ||
        attempt.disposition !== 'ACTIVE' ||
        attempt.phase !== 'VERIFYING' ||
        state.store.phase !== 'OPEN' ||
        state.store.attemptId !== event.attemptId
      ) {
        return { state, effects: [] };
      }
      return {
        state: changed(state, { attempt: { ...attempt, phase: 'RECOVERING' } }),
        effects: [{ effect: 'run-recovery', recoveryId: event.attemptId }],
      };
    }

    case 'recovery-requested': {
      if (
        state.lifecycle !== 'QUIESCING' ||
        state.health !== 'HEALTHY' ||
        state.attempt !== null ||
        state.recovery !== null ||
        state.store.phase !== 'OPEN' ||
        resourceTransitionInFlight(state) ||
        !isDrained(state)
      ) {
        return { state, effects: [] };
      }
      const id = state.nextAttemptId;
      return {
        state: changed(state, {
          nextAttemptId: id + 1,
          recovery: { id, pendingIntentIds: [] },
        }),
        effects: [{ effect: 'run-recovery', recoveryId: id }],
      };
    }

    case 'recovery-completed-with': {
      const startupAttempt = state.attempt;
      if (
        startupAttempt?.id === event.recoveryId &&
        startupAttempt.disposition === 'ACTIVE' &&
        startupAttempt.phase === 'RECOVERING'
      ) {
        return acceptRecovery(state, event.recoveryId, event.recoveredIntentIds);
      }
      if (
        state.recovery?.id === event.recoveryId &&
        state.lifecycle === 'QUIESCING' &&
        state.attempt === null &&
        isDrained(state)
      ) {
        return acceptRecovery(state, event.recoveryId, event.recoveredIntentIds);
      }
      return { state, effects: [] };
    }

    case 'recovery-failed': {
      const attempt = state.attempt;
      if (
        attempt?.id === event.recoveryId &&
        attempt.disposition === 'ACTIVE' &&
        attempt.phase === 'RECOVERING'
      ) {
        return cleanupAttempt(state, 'CLEANING_UP');
      }
      if (state.recovery?.id === event.recoveryId) {
        return { state: changed(state, { recovery: null }), effects: [] };
      }
      return { state, effects: [] };
    }

    case 'recovered-intent-settled': {
      const recovery = state.recovery;
      if (
        recovery?.id !== event.recoveryId ||
        !recovery.pendingIntentIds.includes(event.intentId)
      ) {
        return { state, effects: [] };
      }
      const pendingIntentIds = recovery.pendingIntentIds.filter((id) => id !== event.intentId);
      return {
        state: changed(state, {
          recovery: pendingIntentIds.length === 0 ? null : { ...recovery, pendingIntentIds },
          outstanding: state.outstanding.filter((entry) => entry.intentId !== event.intentId),
        }),
        effects: [],
      };
    }

    case 'listeners-bound': {
      if (state.listeners.phase === 'BINDING' && state.listeners.attemptId === event.attemptId) {
        const attempt = state.attempt;
        const bound = changed(state, {
          listeners: { phase: 'BOUND', attemptId: event.attemptId },
        });
        if (
          attempt?.id === event.attemptId &&
          attempt.disposition === 'ACTIVE' &&
          attempt.phase === 'BINDING' &&
          state.lifecycle !== 'STOPPING' &&
          state.health === 'HEALTHY'
        ) {
          return {
            state: changed(bound, {
              attempt: { ...attempt, phase: 'HEARTBEATING' },
              heartbeat: { phase: 'STARTING', attemptId: event.attemptId },
            }),
            effects: [{ effect: 'start-heartbeat', attemptId: event.attemptId }],
          };
        }
        return cleanupAttempt(bound, state.lifecycle === 'STOPPING' ? 'CANCELLED' : 'CLEANING_UP');
      }
      // A late bind is a real listening socket. Unbind it rather than ignoring it.
      return {
        state:
          state.listeners.phase === 'NONE'
            ? changed(state, {
                listeners: { phase: 'UNBINDING', attemptId: event.attemptId, unbindFailed: false },
              })
            : state,
        effects: [{ effect: 'unbind-listeners', attemptId: event.attemptId }],
      };
    }

    case 'listeners-bind-failed': {
      if (state.listeners.phase !== 'BINDING' || state.listeners.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      const withoutListeners = changed(state, { listeners: { phase: 'NONE' } });
      const attempt = state.attempt;
      if (attempt?.id === event.attemptId && attempt.disposition === 'ACTIVE') {
        return cleanupAttempt(withoutListeners, 'CLEANING_UP');
      }
      return withEffects(withoutListeners, []);
    }

    case 'listeners-unbound': {
      if (state.listeners.phase !== 'UNBINDING' || state.listeners.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      return withEffects(changed(state, { listeners: { phase: 'NONE' } }), []);
    }

    case 'listeners-unbind-failed': {
      if (state.listeners.phase !== 'UNBINDING' || state.listeners.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      // The listener may still be bound. Cleanup does not proceed and STOPPED
      // is unreachable; the failed unbind is retried like a failed store close.
      return {
        state: changed(state, {
          listeners: { ...state.listeners, unbindFailed: true },
          health: 'DEGRADED',
        }),
        effects: [],
      };
    }

    case 'heartbeat-started': {
      if (state.heartbeat.phase === 'STARTING' && state.heartbeat.attemptId === event.attemptId) {
        const attempt = state.attempt;
        const running = changed(state, {
          heartbeat: { phase: 'RUNNING', attemptId: event.attemptId },
        });
        if (
          attempt?.id === event.attemptId &&
          attempt.disposition === 'ACTIVE' &&
          attempt.phase === 'HEARTBEATING' &&
          state.lifecycle !== 'STOPPING' &&
          state.health === 'HEALTHY' &&
          state.store.phase === 'OPEN' &&
          state.store.attemptId === event.attemptId &&
          state.listeners.phase === 'BOUND' &&
          state.listeners.attemptId === event.attemptId
        ) {
          return {
            state: changed(running, { attempt: null, lifecycle: 'READY', health: 'HEALTHY' }),
            effects: [],
          };
        }
        return cleanupAttempt(
          running,
          state.lifecycle === 'STOPPING' ? 'CANCELLED' : 'CLEANING_UP',
        );
      }
      // A late timer start must be stopped even though it cannot change lifecycle.
      return { state, effects: [{ effect: 'stop-heartbeat', attemptId: event.attemptId }] };
    }

    case 'heartbeat-start-failed': {
      if (state.heartbeat.phase !== 'STARTING' || state.heartbeat.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      const stopped = changed(state, { heartbeat: { phase: 'STOPPED' } });
      const attempt = state.attempt;
      if (attempt?.id === event.attemptId && attempt.disposition === 'ACTIVE') {
        return cleanupAttempt(stopped, 'CLEANING_UP');
      }
      return withEffects(stopped, []);
    }

    case 'heartbeat-stopped': {
      if (state.heartbeat.phase !== 'STOPPING' || state.heartbeat.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      const reason = state.heartbeat.reason;
      const stoppedState = changed(state, { heartbeat: { phase: 'STOPPED' } });
      const attempt = stoppedState.attempt;
      if (attempt !== null && attempt.disposition !== 'ACTIVE') {
        return cleanupAttempt(stoppedState, attempt.disposition);
      }
      if (attempt?.kind === 'REACQUISITION' && attempt.disposition === 'ACTIVE') {
        const cleaned = resourceCleanup(stoppedState, 'REACQUIRE');
        return withEffects(cleaned.state, cleaned.effects);
      }
      if (attempt === null && stoppedState.lifecycle === 'STOPPING') {
        // A shutdown drain stops the heartbeat at request time but must keep the store open
        // for settlement. Teardown has begun only when shutdown-completed/close marked the
        // store CLOSING while waiting for this completion.
        if (stoppedState.store.phase === 'CLOSING') {
          const cleaned = resourceCleanup(stoppedState, reason, true);
          return withEffects(cleaned.state, cleaned.effects);
        }
        return withEffects(stoppedState, []);
      }
      return withEffects(stoppedState, []);
    }

    case 'heartbeat-stop-failed': {
      if (state.heartbeat.phase !== 'STOPPING' || state.heartbeat.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      // The timer may still be live. Cleanup does not proceed and STOPPED is unreachable;
      // only an explicit close may retry the stop.
      return withEffects(
        changed(state, { heartbeat: { ...state.heartbeat, stopFailed: true } }),
        [],
      );
    }

    case 'lease-lost': {
      const currentAttemptId =
        state.store.phase !== 'NONE' ? state.store.attemptId : (state.attempt?.id ?? null);
      if (event.attemptId !== currentAttemptId) {
        return { state, effects: [] };
      }
      if (state.attempt?.disposition === 'ACTIVE') {
        return cleanupAttempt(state, 'CLEANING_UP');
      }
      const degraded = changed(state, { health: 'DEGRADED' });
      return stopHeartbeat(degraded, state.lifecycle === 'STOPPING' ? 'CLOSE' : 'FAILED_ATTEMPT');
    }

    case 'lease-available':
    case 'quiesce-timed-out':
      return { state, effects: [] };

    case 'quiesce-requested': {
      if (
        state.lifecycle !== 'READY' ||
        state.attempt !== null ||
        state.store.phase !== 'OPEN' ||
        resourceTransitionInFlight(state)
      ) {
        return { state, effects: [] };
      }
      return { state: changed(state, { lifecycle: 'QUIESCING' }), effects: [] };
    }

    case 'resume-requested': {
      if (
        state.lifecycle !== 'QUIESCING' ||
        state.health !== 'HEALTHY' ||
        state.attempt !== null ||
        state.store.phase !== 'OPEN' ||
        resourceTransitionInFlight(state)
      ) {
        return { state, effects: [] };
      }
      return {
        state: changed(state, {
          lifecycle: 'READY',
          recovery: recoveryForContinuedSettlement(state),
        }),
        effects: abandonedDrain(state),
      };
    }

    case 'reacquire-requested': {
      if (
        (state.lifecycle !== 'READY' && state.lifecycle !== 'QUIESCING') ||
        state.health !== 'DEGRADED' ||
        state.attempt !== null ||
        (state.store.phase !== 'OPEN' && state.store.phase !== 'NONE') ||
        resourceTransitionInFlight(state)
      ) {
        return { state, effects: [] };
      }
      const id = state.nextAttemptId;
      const current = changed(state, {
        nextAttemptId: id + 1,
        attempt: {
          id,
          kind: 'REACQUISITION',
          origin: state.lifecycle,
          phase: 'ACQUIRING',
          disposition: 'ACTIVE',
        },
        recovery: null,
      });
      const effects: CoordinatorEffect[] = [...abandonedDrain(state)];
      // An explicit reacquisition may retry a previously failed heartbeat stop. Listener and
      // store teardown wait for the heartbeat to be terminal; settleResources then opens the
      // replacement only after every old resource is gone.
      const begun = beginCleanup(current, 'REACQUIRE', true);
      return { state: begun.state, effects: [...effects, ...begun.effects] };
    }

    case 'shutdown-requested': {
      if (
        (state.lifecycle !== 'READY' && state.lifecycle !== 'QUIESCING') ||
        state.attempt !== null ||
        (state.store.phase !== 'OPEN' && state.store.phase !== 'NONE') ||
        resourceTransitionInFlight(state)
      ) {
        return { state, effects: [] };
      }
      const stopping = changed(state, {
        lifecycle: 'STOPPING',
        recovery: recoveryForContinuedSettlement(state),
      });
      const stopped = stopHeartbeat(stopping, 'SHUTDOWN');
      return {
        state: stopped.state,
        effects: [...stopped.effects, ...abandonedDrain(state)],
      };
    }

    case 'shutdown-completed': {
      if (
        state.lifecycle !== 'STOPPING' ||
        state.attempt !== null ||
        !isDrained(state) ||
        state.store.phase === 'CLOSING' ||
        state.store.phase === 'OPENING'
      ) {
        return { state, effects: [] };
      }
      // This completion sweep begins teardown for a shutdown drain; it never
      // retries a cleanup that already failed. A pending unbind failure is
      // retried only by an explicit close. A failed store close cannot reach
      // here: a store stuck CLOSING+closeFailed is excluded by the guards above.
      if (state.listeners.phase === 'UNBINDING' && state.listeners.unbindFailed) {
        return { state, effects: [] };
      }
      return cleanupWithoutAttempt(state, 'SHUTDOWN');
    }

    case 'close-requested': {
      const stopping = changed(state, { lifecycle: 'STOPPING', health: 'DEGRADED' });
      const drained = abandonedDrain(state);
      if (stopping.attempt !== null) {
        const cleaned = cleanupAttempt(stopping, 'CANCELLED', true);
        return { state: cleaned.state, effects: [...drained, ...cleaned.effects] };
      }
      const cleaned = cleanupWithoutAttempt(stopping, 'CLOSE', true);
      return { state: cleaned.state, effects: [...drained, ...cleaned.effects] };
    }

    case 'store-closed': {
      if (state.store.phase !== 'CLOSING' || state.store.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      return withEffects(
        changed(state, { store: { phase: 'NONE' }, schemaVersion: null, health: 'DEGRADED' }),
        [],
      );
    }

    case 'store-close-failed': {
      if (state.store.phase !== 'CLOSING' || state.store.attemptId !== event.attemptId) {
        return { state, effects: [] };
      }
      // The outcome is not promoted to STOPPED. The resource remains CLOSING and only an
      // explicit later close may retry it.
      return {
        state: changed(state, {
          store: { ...state.store, closeFailed: true },
          health: 'DEGRADED',
        }),
        effects: [],
      };
    }

    case 'dispatch-recorded': {
      if (state.outstanding.some((entry) => entry.intentId === event.entry.intentId)) {
        return { state, effects: [] };
      }
      return {
        state: changed(state, { outstanding: [...state.outstanding, event.entry] }),
        effects: [],
      };
    }

    case 'dispatch-settled': {
      const exists = state.outstanding.some((entry) => entry.intentId === event.intentId);
      if (!exists) {
        return { state, effects: [] };
      }
      const recovery = state.recovery;
      const pendingIntentIds =
        recovery?.pendingIntentIds.filter((id) => id !== event.intentId) ?? [];
      return {
        state: changed(state, {
          outstanding: state.outstanding.filter((entry) => entry.intentId !== event.intentId),
          recovery:
            recovery === null || pendingIntentIds.length === 0
              ? null
              : { ...recovery, pendingIntentIds },
        }),
        effects: [],
      };
    }
  }
}
