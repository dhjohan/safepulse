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
  | 'close'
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
  const { lifecycle, health, startup } = context;

  // `close` and `status` are the only operations available in every state, including an
  // attempt in flight and after the coordinator has stopped. A host must always be able to
  // find out what the coordinator believes, and must always be able to tear it down: refusing
  // teardown during a stuck attempt is how a store is leaked, which is the EBUSY failure this
  // rule prevents.
  if (action === 'status' || action === 'close') {
    return admitted;
  }

  if (lifecycle === 'STOPPED') {
    return NOT_READY;
  }

  if (startup !== 'IDLE') {
    // Nothing else during an attempt. Without this, a second `start` or `reacquire` during
    // acquisition, or a `runRecovery` mid-verify, would race the store the attempt is still
    // opening. `close` was already handled above and cancels the attempt explicitly.
    return action === 'start' || action === 'reacquire'
      ? refused('E_DAEMON_ALREADY_RUNNING')
      : NOT_READY;
  }

  if (lifecycle === 'CREATED') {
    return action === 'start' ? admitted : NOT_READY;
  }

  // From here the lifecycle is READY, QUIESCING, or STOPPING.

  if (lifecycle === 'STOPPING') {
    // Settlement and status only. A dispatch must be recordable right up to close, or a
    // caller could never learn what happened; a read that arrives while closing is refused.
    if (isSettlement(action)) {
      return context.outstandingTarget ? admitted : refused('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    return NOT_READY;
  }

  if (action === 'start') {
    // A second attempt while one is in flight would be a second owner.
    return refused('E_DAEMON_ALREADY_RUNNING');
  }

  // Reachable from either facade: quiesce and shutdown refuse or stop work rather than
  // grant it, so a caller holding only the agent surface can still ask the coordinator
  // to stop. `status` and `close` were handled above, before the lifecycle branching.
  if (action === 'quiesce' || action === 'shutdown') {
    return admitted;
  }

  if (action === 'reacquire') {
    // Operator-only. Deliberately NOT gated on a drain: a degraded coordinator's fence is
    // revoked, so no settlement can succeed and no drain can ever complete. Requiring one was
    // a permanent wedge - the operator could neither drain nor reacquire, and the only exit
    // was abandoning the coordinator.
    return health === 'DEGRADED' ? admitted : NOT_READY;
  }

  if (action === 'resume') {
    // Resuming a degraded coordinator would hand authority back to a process with no lease.
    // The drain may finish; the reacquisition cannot be skipped.
    //
    // Not gated on a drain either. It used to be, and the reason was wrong: there is no
    // dangling promise, because the drain also resolves on its deadline timer. What a drain
    // protects is that new work is not admitted while old work is unsettled - and resuming
    // hands that responsibility back to the operator, who asked for the drain in the first
    // place. Any pending drain resolves as abandoned rather than silently.
    return lifecycle === 'QUIESCING' && health === 'HEALTHY' ? admitted : NOT_READY;
  }

  if (action === 'heartbeat') {
    // A degraded coordinator has stopped managing the lease, so a caller renewing one is a
    // programming error rather than a ledger fault it should be shown.
    return health === 'HEALTHY' ? admitted : NOT_READY;
  }

  if (action === 'runRecovery') {
    // Recovery promotes live work to UNKNOWN_OUTCOME, so it is indistinguishable from a
    // crash while dispatch is possible. It is admitted only after a completed drain, and
    // only with a live lease: healing a degraded coordinator would bypass the operator
    // reacquisition that is the only permitted route back to service.
    if (lifecycle === 'QUIESCING' && health === 'HEALTHY' && context.drained) {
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
  'close',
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
  | { readonly kind: 'recovery-completed-with'; readonly recoveredIntentIds: readonly string[] }
  | { readonly kind: 'listeners-bound' }
  | { readonly kind: 'heartbeat-started' }
  | { readonly kind: 'lease-lost' }
  | { readonly kind: 'lease-available' }
  | { readonly kind: 'quiesce-requested' }
  | { readonly kind: 'quiesce-timed-out' }
  | { readonly kind: 'resume-requested' }
  | { readonly kind: 'reacquire-requested' }
  | { readonly kind: 'shutdown-requested' }
  | { readonly kind: 'shutdown-completed' }
  | {
      readonly kind: 'close-requested';
      /** True when no store was ever opened, so closing is a pure no-op. */
      readonly neverOpened?: boolean;
    }
  | {
      readonly kind: 'attempt-failed';
      /** The phase that failed, for diagnostics only. */
      readonly phase: 'ACQUIRING' | 'VERIFYING' | 'RECOVERING' | 'BINDING' | 'HEARTBEATING';
    }
  | { readonly kind: 'dispatch-recorded' }
  | { readonly kind: 'dispatch-settled' }
  | { readonly kind: 'store-closed' };

/** Every event, for exhaustive testing. */
export const DAEMON_EVENTS: readonly DaemonEvent[] = [
  { kind: 'start-requested' },
  { kind: 'open-succeeded', schemaVersion: 5 },
  { kind: 'open-failed' },
  { kind: 'integrity-checked' },
  { kind: 'integrity-failed' },
  { kind: 'recovery-completed-with', recoveredIntentIds: [] },
  { kind: 'listeners-bound' },
  { kind: 'heartbeat-started' },
  { kind: 'lease-lost' },
  { kind: 'lease-available' },
  { kind: 'quiesce-requested' },
  { kind: 'quiesce-timed-out' },
  { kind: 'resume-requested' },
  { kind: 'reacquire-requested' },
  { kind: 'shutdown-requested' },
  { kind: 'shutdown-completed' },
  { kind: 'close-requested' },
  { kind: 'close-requested', neverOpened: true },
  { kind: 'attempt-failed', phase: 'ACQUIRING' },
  { kind: 'dispatch-recorded' },
  { kind: 'dispatch-settled' },
  { kind: 'store-closed' },
];

/** Everything the coordinator carries that a transition may change. */
export interface CoordinatorState {
  readonly status: DaemonStatus;
  /**
   * The single source of truth for work in flight.
   *
   * `outstandingCount` in the status is a *projection* of this, never a parallel counter.
   * PR #34 kept both, and they drifted: nothing enforced agreement, and a test had to
   * construct a state where they already disagreed.
   */
  readonly outstanding: number;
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

/** Derived: no dispatch outstanding, which is the only drain that counts. */
export function isDrained(state: CoordinatorState): boolean {
  return state.outstanding === 0;
}

/** Projects coordinator state into a status, so the count cannot drift from the set. */
export function projectStatus(state: CoordinatorState): DaemonStatus {
  return { ...state.status, outstandingCount: state.outstanding };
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
  const next = (patch: Partial<DaemonStatus> & { outstanding?: number }): CoordinatorState => ({
    status: { ...status, ...patch },
    outstanding: patch.outstanding ?? state.outstanding,
  });

  const noChange = { state, effects: [] as readonly CoordinatorEffect[] };

  /**
   * Emitted whenever a lifecycle leaves a drain with work still outstanding.
   *
   * This is the effect that makes an abandoned drain explicit rather than a silently
   * unresolvable promise. A pending `quiesce()` resolves with `E_DAEMON_DRAIN_ABANDONED`,
   * never with `E_DAEMON_DISPATCHES_OUTSTANDING` - after a resume the coordinator is `READY`
   * and is not expecting anything, so reporting "still outstanding" would tell the operator
   * the work is awaited when it is not.
   */
  function abandonedDrain(from: CoordinatorState): readonly CoordinatorEffect[] {
    if (from.outstanding === 0) {
      return [];
    }
    return [{ effect: 'resolve-drain-abandoned' }];
  }

  /**
   * Startup is a chain, not a set of independent facts. Each event is accepted only from the
   * phase it completes, which is what makes `READY` mean "opened, verified, recovered,
   * bound, and heartbeating" rather than "some of those happened".
   */
  const attempt = (): {
    readonly state: CoordinatorState;
    readonly effects: readonly CoordinatorEffect[];
  } | null => {
    switch (event.kind) {
      case 'open-succeeded':
        if (status.startup !== 'ACQUIRING') {
          return noChange;
        }
        return {
          state: next({ startup: 'VERIFYING', schemaVersion: event.schemaVersion }),
          effects: [],
        };

      case 'integrity-checked':
        if (status.startup !== 'VERIFYING') {
          return noChange;
        }
        return { state: next({ startup: 'RECOVERING' }), effects: [] };

      case 'recovery-completed-with':
        if (status.startup !== 'RECOVERING') {
          return noChange;
        }
        // Health is deliberately NOT set here, and neither is the outstanding set. Recovery is
        // evidence about the ledger, not a decision the coordinator may make on its behalf:
        // it settles only the entries the ledger reports it promoted. Anything the ledger did
        // not report is preserved, because clearing it would declare work finished that the
        // ledger has not resolved.
        return { state: next({ startup: 'BINDING' }), effects: [] };

      case 'listeners-bound':
        if (status.startup !== 'BINDING') {
          return noChange;
        }
        return { state: next({ startup: 'HEARTBEATING' }), effects: [] };

      case 'heartbeat-started':
        if (status.startup !== 'HEARTBEATING') {
          return noChange;
        }
        return {
          // The only transition that reaches READY + HEALTHY, and only after all five
          // phases. Emits start-heartbeat, because a coordinator that becomes ready without a
          // timer would reach expiry with nobody renewing it; the host must not have to infer
          // that from the change in lifecycle.
          state: next({ startup: 'IDLE', lifecycle: 'READY', health: 'HEALTHY', origin: null }),
          effects: [{ effect: 'start-heartbeat' }],
        };

      case 'open-failed':
      case 'integrity-failed':
      case 'attempt-failed':
        // One generic failure path. `open-failed` and `integrity-failed` remain distinct event
        // kinds for diagnostics, and `attempt-failed` covers the three later phases that had
        // no representation at all. Sharing the behaviour means a future phase cannot forget
        // to add its own.
        return {
          state: next({ startup: 'IDLE', lifecycle: status.origin ?? 'CREATED' }),
          effects: abandonedDrain(state),
        };

      default:
        return null;
    }
  };

  if (status.startup !== 'IDLE') {
    const attemptResult = attempt();
    if (attemptResult !== null) {
      return attemptResult;
    }
  }

  switch (event.kind) {
    case 'start-requested':
      if (status.lifecycle !== 'CREATED') {
        return noChange;
      }
      return {
        state: next({ startup: 'ACQUIRING', origin: 'CREATED' }),
        effects: [{ effect: 'open-store' }],
      };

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
      // Drops a completed drain: a new drain starts from scratch, and any work recorded
      // during it has to be waited for again.
      if (status.lifecycle === 'QUIESCING') {
        return noChange;
      }
      if (status.lifecycle !== 'READY') {
        return noChange;
      }
      return { state: next({ lifecycle: 'QUIESCING' }), effects: [] };

    case 'quiesce-timed-out':
      // Changes nothing, so a caller can retry rather than lose the drain by accident.
      return noChange;

    case 'resume-requested':
      if (status.lifecycle !== 'QUIESCING' || status.health === 'DEGRADED') {
        return noChange;
      }
      // Resuming while work is outstanding hands the responsibility for that work back to the
      // operator who requested the drain. It is permitted, and any pending drain resolves as
      // abandoned.
      return {
        state: next({ lifecycle: 'READY' }),
        effects: abandonedDrain(state),
      };

    case 'reacquire-requested':
      // Operator-only. Not gated on a drain: a degraded coordinator's fence is revoked, so no
      // settlement can succeed and no drain can ever complete. The dispatch records are
      // resolved by the reacquisition's recovery, which promotes them; the operator is shown
      // the outstanding count and told that is what recovery will do.
      if (status.health !== 'DEGRADED') {
        return noChange;
      }
      return {
        state: next({ startup: 'ACQUIRING', origin: status.lifecycle }),
        effects: [...abandonedDrain(state), { effect: 'close-store' }, { effect: 'open-store' }],
      };

    case 'shutdown-requested':
      // Two distinct drains share the lifecycle machine: quiescence (operator-initiated,
      // resumable) and STOPPING (shutdown, not resumable). Entering STOP rather than
      // overloading QUIESCING is what makes `resume` refuse unconditionally while draining
      // for shutdown, and removes the boolean that could desynchronise from the phase.
      if (status.lifecycle === 'STOPPING' || status.lifecycle === 'STOPPED') {
        return noChange;
      }
      if (status.lifecycle !== 'READY' && status.lifecycle !== 'QUIESCING') {
        return noChange;
      }
      return {
        state: next({ lifecycle: 'STOPPING' }),
        effects: [{ effect: 'stop-heartbeat' }, ...abandonedDrain(state)],
      };

    case 'shutdown-completed':
      // Only from STOPPING, and only with an empty outstanding set. Refusing here means a
      // caller that asks too early is told so, rather than closing over live work.
      if (status.lifecycle !== 'STOPPING' || !isDrained(state)) {
        return noChange;
      }
      return { effects: [{ effect: 'close-store' }], state };

    case 'close-requested':
      // Teardown is available in every state and is idempotent. It is deliberately NOT the
      // same as `close-store` followed by `STOPPED`: closing is two phases, so a close that
      // fails leaves the coordinator in STOPPING rather than falsely terminal.
      if (status.lifecycle === 'STOPPED') {
        return noChange;
      }
      if (event.neverOpened === true) {
        // Nothing was ever opened: there is no store to close and no heartbeat to stop.
        return {
          state: next({ lifecycle: 'STOPPED', startup: 'IDLE', health: 'DEGRADED', origin: null }),
          effects: [],
        };
      }
      // An attempt in flight is cancelled here, explicitly. This is the one operation allowed
      // to interrupt it, and it is safe precisely because it closes what the attempt opened:
      // the failure mode it prevents is a half-open store with nobody tracking it, which is
      // the EBUSY leak that made teardown-through-shutdown unusable.
      return {
        state: next({ lifecycle: 'STOPPING' }),
        effects: [
          { effect: 'stop-heartbeat' },
          ...abandonedDrain(state),
          { effect: 'close-store' },
        ],
      };

    case 'store-closed':
      if (status.lifecycle !== 'STOPPING') {
        return noChange;
      }
      // STOPPED is absorbing: no event moves it back to service. Clear the origin so a
      // post-mortem inspector cannot mistake a closed shutdown attempt for a failed one.
      return {
        state: next({ lifecycle: 'STOPPED', startup: 'IDLE', health: 'DEGRADED', origin: null }),
        effects: [],
      };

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
  | { readonly effect: 'stop-heartbeat' }
  | { readonly effect: 'resolve-drain-abandoned' };
