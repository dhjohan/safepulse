/**
 * The admission model and the transition function.
 *
 * Both are pure and total: `admit` answers for every (lifecycle, health, action) triple, and
 * `transition` answers for every (state, event) pair. Totality is the contract, not a
 * convenience — a cell that silently returns "allowed" or "no change" is a cell an
 * implementation can get away with, so the exhaustive test in `lifecycle-model.test.ts`
 * enumerates the entire cross-product and fails on anything unhandled.
 *
 * No caller identity appears here. Authority is the caller's facade, expressed by which
 * method was reached; this model decides what that action may do.
 */

import type { DaemonErrorCode } from './errors.js';
import type { CoordinatorContext, DaemonStatus } from './lifecycle-types.js';

/** Every operation the coordinator admits or refuses. */
export type DaemonAction =
  // Agent surface.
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
  // Operator surface.
  | 'requestHumanResolution'
  | 'resolveHuman'
  | 'registerRetryAuthorization'
  | 'createSupersedingIntent'
  | 'runRecovery'
  | 'runRetention'
  | 'inspectIntegrity'
  | 'describe'
  // Lifecycle, reachable from either facade.
  | 'start'
  | 'quiesce'
  | 'resume'
  | 'reacquire'
  | 'shutdown'
  | 'status'
  | 'heartbeat';

/** The answer to "may this action run now". */
export type AdmissionDecision =
  { readonly admissible: true } | { readonly admissible: false; readonly code: DaemonErrorCode };

const admitted: AdmissionDecision = { admissible: true };

function refused(code: DaemonErrorCode): AdmissionDecision {
  return { admissible: false, code };
}

const NOT_READY = refused('E_DAEMON_NOT_READY');

/** True for the two settlement operations, which are the drainable exception. */
function isSettlement(action: DaemonAction): boolean {
  return action === 'commitDispatchedIntent' || action === 'markUnknownOutcome';
}

/**
 * True for read-only operations.
 *
 * These survive a lost lease - an operator must be able to inspect before deciding - but not
 * stopping, because a read that arrives after the store is gone is simply refused.
 */
function isReadOnly(action: DaemonAction): boolean {
  return (
    action === 'getIntent' ||
    action === 'listClaims' ||
    action === 'inspectIntegrity' ||
    action === 'describe'
  );
}

/**
 * Decides whether an action may run.
 *
 * The rules, in the order they are checked:
 *
 * 1. In an active lifecycle the lease must be healthy for new work. Reads and settlement
 *    survive degradation because a dispatch in flight must be finishable — even though the
 *    ledger will then refuse the write, the coordinator must attempt it so the caller learns
 *    the truth.
 * 2. `QUIESCING` refuses new work and admits settlement, reads, and `resume`.
 * 3. `STOPPING` admits settlement only: a dispatch must be recordable up to close, or a
 *    caller could never learn what happened.
 * 4. `STOPPED` admits only `status`.
 * 5. Recovery needs a completed drain; reacquisition needs a completed drain and degraded.
 */
export function admit(action: DaemonAction, context: CoordinatorContext): AdmissionDecision {
  const { lifecycle, health } = context;

  if (lifecycle === 'STOPPED') {
    return action === 'status' ? admitted : NOT_READY;
  }

  if (lifecycle === 'CREATED') {
    return action === 'start' || action === 'status' ? admitted : NOT_READY;
  }

  // From here the lifecycle is READY, QUIESCING, or STOPPING.

  if (lifecycle === 'STOPPING') {
    // Settlement and status only. A dispatch must be recordable right up to close, or a
    // caller could never learn what happened; a read that arrives while closing is refused.
    if (isSettlement(action)) {
      return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    return action === 'status' ? admitted : NOT_READY;
  }

  if (action === 'start') {
    // A second attempt while one is in flight would be a second owner.
    return refused('E_DAEMON_ALREADY_RUNNING');
  }

  // Reachable from either facade: status, quiesce, and shutdown refuse or stop work rather
  // than grant it, so a caller holding only the agent surface can still ask the coordinator
  // to stop.
  if (action === 'status' || action === 'quiesce' || action === 'shutdown') {
    return admitted;
  }

  if (action === 'reacquire') {
    // Operator-only, and only after the drain settles: reacquiring over outstanding work
    // would promote the very dispatches the operator is still trying to finish.
    return health === 'DEGRADED' && context.drained ? admitted : NOT_READY;
  }

  if (action === 'resume') {
    // Resuming a degraded coordinator would hand authority back to a process with no
    // lease. The drain may finish; the reacquisition cannot be skipped.
    return lifecycle === 'QUIESCING' && health === 'HEALTHY' ? admitted : NOT_READY;
  }

  if (action === 'heartbeat') {
    // A degraded coordinator has stopped managing the lease, so a caller renewing one is a
    // programming error rather than a ledger fault it should be shown.
    return health === 'HEALTHY' ? admitted : NOT_READY;
  }

  if (action === 'runRecovery') {
    // Recovery promotes live work to UNKNOWN_OUTCOME, so it is indistinguishable from a
    // crash while dispatch is possible. It is admitted only after a completed drain.
    if (lifecycle === 'QUIESCING' && context.drained) {
      return admitted;
    }
    return NOT_READY;
  }

  if (isReadOnly(action)) {
    // Reads survive a lost lease: an operator must be able to inspect before deciding.
    return admitted;
  }

  if (isSettlement(action)) {
    // Admitted in QUIESCING, DEGRADED, and STOPPING alike. In QUIESCING the ledger will
    // still accept the write; when degraded it will refuse it, and the caller must receive
    // that refusal unchanged rather than a claim the coordinator had already decided.
    return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
  }

  if (lifecycle === 'QUIESCING') {
    return NOT_READY;
  }

  if (health === 'DEGRADED') {
    return NOT_READY;
  }

  return admitted;
}

/** Every action the coordinator knows, in a stable order for exhaustive testing. */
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
  'runRetention',
  'inspectIntegrity',
  'describe',
  'start',
  'quiesce',
  'resume',
  'reacquire',
  'shutdown',
  'status',
  'heartbeat',
];

/** Events the transition function accepts. */
export type DaemonEvent =
  | { readonly kind: 'start-requested' }
  | { readonly kind: 'open-succeeded'; readonly schemaVersion: number }
  | { readonly kind: 'open-failed' }
  | { readonly kind: 'integrity-checked' }
  | { readonly kind: 'integrity-failed' }
  | { readonly kind: 'recovery-completed' }
  | { readonly kind: 'listeners-bound' }
  | { readonly kind: 'heartbeat-started' }
  | { readonly kind: 'lease-lost' }
  | { readonly kind: 'lease-available' }
  | { readonly kind: 'quiesce-requested' }
  | { readonly kind: 'quiesce-resolved' }
  | { readonly kind: 'quiesce-timed-out' }
  | { readonly kind: 'drain-completed' }
  | { readonly kind: 'resume-requested' }
  | { readonly kind: 'reacquire-requested' }
  | { readonly kind: 'shutdown-requested' }
  | { readonly kind: 'shutdown-completed' }
  | { readonly kind: 'dispatch-recorded' }
  | { readonly kind: 'dispatch-settled' };

/** Every event, for exhaustive testing. */
export const DAEMON_EVENTS: readonly DaemonEvent[] = [
  { kind: 'start-requested' },
  { kind: 'open-succeeded', schemaVersion: 5 },
  { kind: 'open-failed' },
  { kind: 'integrity-checked' },
  { kind: 'integrity-failed' },
  { kind: 'recovery-completed' },
  { kind: 'listeners-bound' },
  { kind: 'heartbeat-started' },
  { kind: 'lease-lost' },
  { kind: 'lease-available' },
  { kind: 'quiesce-requested' },
  { kind: 'quiesce-resolved' },
  { kind: 'quiesce-timed-out' },
  { kind: 'drain-completed' },
  { kind: 'resume-requested' },
  { kind: 'reacquire-requested' },
  { kind: 'shutdown-requested' },
  { kind: 'shutdown-completed' },
  { kind: 'dispatch-recorded' },
  { kind: 'dispatch-settled' },
];

/** Everything the coordinator carries that a transition may change. */
export interface CoordinatorState {
  readonly status: DaemonStatus;
  readonly outstanding: number;
  readonly drainResolved: boolean;
}

export function initialStatus(): DaemonStatus {
  return {
    lifecycle: 'CREATED',
    startup: 'IDLE',
    health: 'DEGRADED',
    outstandingCount: 0,
    schemaVersion: null,
  };
}

/**
 * Applies an event.
 *
 * Returns the next state, and whether an effect is owed (`openStore`, `closeStore`,
 * `startHeartbeat`, `stopHeartbeat`) so the caller is never expected to re-derive the
 * effect from the transition it observes.
 */
export function transition(
  state: CoordinatorState,
  event: DaemonEvent,
): { readonly state: CoordinatorState; readonly effects: readonly CoordinatorEffect[] } {
  const { status } = state;
  const next = (patch: Partial<DaemonStatus> & Partial<Omit<CoordinatorState, 'status'>>) => ({
    status: { ...status, ...patch },
    outstanding: patch.outstanding ?? state.outstanding,
    drainResolved: patch.drainResolved ?? state.drainResolved,
  });

  const noChange = { state, effects: [] as readonly CoordinatorEffect[] };

  switch (event.kind) {
    case 'start-requested':
      if (status.lifecycle !== 'CREATED') {
        return noChange;
      }
      return {
        state: next({ lifecycle: 'CREATED', startup: 'ACQUIRING' }),
        effects: [{ effect: 'open-store' }],
      };

    case 'open-succeeded':
      if (status.startup !== 'ACQUIRING') {
        return noChange;
      }
      return {
        state: next({ startup: 'RECOVERING', schemaVersion: event.schemaVersion }),
        effects: [],
      };

    case 'open-failed':
      // A failed startup returns to CREATED. A failed reacquisition keeps the previous
      // lifecycle and stays degraded: the operator asked to heal, and the honest state is
      // "still broken", never "ready".
      if (status.startup === 'ACQUIRING') {
        return { state: next({ startup: 'IDLE', lifecycle: 'CREATED' }), effects: [] };
      }
      return { state: next({ startup: 'IDLE' }), effects: [] };

    case 'integrity-checked':
      return { state: next({ startup: 'RECOVERING' }), effects: [] };

    case 'integrity-failed':
      return {
        state: next({
          startup: 'IDLE',
          lifecycle: status.lifecycle === 'READY' ? 'READY' : 'CREATED',
        }),
        effects: [{ effect: 'close-store' }],
      };

    case 'recovery-completed':
      if (status.startup !== 'RECOVERING') {
        return noChange;
      }
      return {
        state: next({ startup: 'IDLE', lifecycle: 'READY', health: 'HEALTHY' }),
        effects: [{ effect: 'start-heartbeat' }],
      };

    case 'listeners-bound':
    case 'heartbeat-started':
      // Startup order is enforced by the caller's sequencing; reaching READY is the only
      // transition that admits work.
      return noChange;

    case 'lease-lost':
      // Health only. Never touches lifecycle, so a drain survives the loss of the lease it
      // was waiting through.
      return {
        state: next({ health: 'DEGRADED' }),
        effects: [{ effect: 'stop-heartbeat' }],
      };

    case 'lease-available':
      // A lease becoming available is not health. Only reacquisition restores it, so an
      // operator cannot be surprised by a coordinator that resumed on its own.
      return noChange;

    case 'quiesce-requested':
      if (status.lifecycle === 'QUIESCING') {
        return noChange;
      }
      if (status.lifecycle !== 'READY') {
        return noChange;
      }
      return { state: next({ lifecycle: 'QUIESCING', drainResolved: false }), effects: [] };

    case 'quiesce-resolved':
      if (status.lifecycle !== 'QUIESCING') {
        return noChange;
      }
      return { state: next({ lifecycle: 'READY', drainResolved: true }), effects: [] };

    case 'quiesce-timed-out':
      // Remains quiescing and changes nothing, so a caller can retry rather than lose the
      // drain by accident.
      return noChange;

    case 'drain-completed':
      return { state: next({ drainResolved: true }), effects: [] };

    case 'resume-requested':
      if (status.lifecycle !== 'QUIESCING' || status.health === 'DEGRADED') {
        return noChange;
      }
      return { state: next({ lifecycle: 'READY' }), effects: [] };

    case 'reacquire-requested':
      // Reacquisition is a fresh startup attempt: the old store is closed, a new one opened.
      if (status.health !== 'DEGRADED' || !state.drainResolved) {
        return noChange;
      }
      return {
        state: next({ startup: 'ACQUIRING' }),
        effects: [{ effect: 'close-store' }, { effect: 'open-store' }],
      };

    case 'shutdown-requested':
      if (status.lifecycle === 'STOPPING' || status.lifecycle === 'STOPPED') {
        return noChange;
      }
      // Draining happens before stopping, so this transitions through QUIESCING.
      return { state: next({ lifecycle: 'QUIESCING', drainResolved: false }), effects: [] };

    case 'shutdown-completed':
      if (status.lifecycle === 'QUIESCING') {
        return {
          state: next({ lifecycle: 'STOPPING' }),
          effects: [{ effect: 'stop-heartbeat' }],
        };
      }
      return noChange;

    case 'dispatch-recorded':
      return {
        state: next({
          outstanding: state.outstanding + 1,
          outstandingCount: state.outstanding + 1,
        }),
        effects: [],
      };

    case 'dispatch-settled':
      return {
        state: next({
          outstanding: Math.max(0, state.outstanding - 1),
          outstandingCount: Math.max(0, state.outstanding - 1),
        }),
        effects: [],
      };

    default:
      return noChange;
  }
}

export type CoordinatorEffect =
  | { readonly effect: 'open-store' }
  | { readonly effect: 'close-store' }
  | { readonly effect: 'start-heartbeat' }
  | { readonly effect: 'stop-heartbeat' };
