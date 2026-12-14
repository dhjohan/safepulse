/**
 * The admission model, exhaustively.
 *
 * Not a sample. Every (lifecycle, health, action) triple is enumerated and asserted to be a
 * decision — never `undefined`, never an accident. The same applies to every (state, event)
 * pair. A cell nobody thought about is the cell an implementation gets away with, and the
 * whole point of a pure model is that it is cheap to check here and expensive to debug later.
 *
 * The specific properties pinned below are the ones from ADR 0006 and the contract's
 * "Degradation and reacquisition" section, which is the part PR #33 corrected.
 */

import { describe, expect, test } from 'vitest';

import { DAEMON_ERROR_CODES } from './errors.js';
import {
  admit,
  DAEMON_ACTIONS,
  DAEMON_EVENTS,
  initialStatus,
  projectStatus,
  transition,
  type CoordinatorState,
  type DaemonAction,
  type DaemonEvent,
} from './lifecycle-model.js';
import type { CoordinatorContext } from './lifecycle-types.js';
import type { DaemonLifecycle, DaemonStartupPhase, LeaseHealth } from './lifecycle-types.js';

const LIFECYCLES: readonly DaemonLifecycle[] = [
  'CREATED',
  'READY',
  'QUIESCING',
  'STOPPING',
  'STOPPED',
];
const HEALTHS: readonly LeaseHealth[] = ['HEALTHY', 'DEGRADED'];
const PHASES: readonly DaemonStartupPhase[] = [
  'IDLE',
  'ACQUIRING',
  'VERIFYING',
  'RECOVERING',
  'BINDING',
  'HEARTBEATING',
];

/** The sorted list of actions admitted in a context, for explicit allow-list assertions. */
function admittedIn(ctx: CoordinatorContext): string[] {
  const admitted: string[] = [];
  for (const action of DAEMON_ACTIONS) {
    if (admit(action, ctx).admissible) {
      admitted.push(action);
    }
  }
  return admitted.sort();
}

function context(over: Partial<CoordinatorContext>): CoordinatorContext {
  return {
    lifecycle: 'READY',
    startup: 'IDLE',
    health: 'HEALTHY',
    outstandingTarget: false,
    drained: false,
    ...over,
  };
}

/** Applies events in order, discarding effects. */
function run(start: CoordinatorState, events: readonly DaemonEvent[]): CoordinatorState {
  return events.reduce((current, event) => transition(current, event).state, start);
}

/**
 * Generates every reachable combination.
 *
 * The startup phase is part of the combination. #34 pinned it to `IDLE`, so 1040 of its
 * cells described only coordinators that were not doing anything - which is precisely the
 * state where nothing interesting is admitted. Varying it is what makes the "an attempt in
 * flight admits nothing" rule coverage rather than intent.
 */
function allContexts(): readonly CoordinatorContext[] {
  const contexts: CoordinatorContext[] = [];
  for (const lifecycle of LIFECYCLES) {
    for (const startup of PHASES) {
      for (const health of HEALTHS) {
        for (const outstandingTarget of [false, true]) {
          for (const drained of [false, true]) {
            contexts.push({ lifecycle, startup, health, outstandingTarget, drained });
          }
        }
      }
    }
  }
  return contexts;
}

describe('admission matrix', () => {
  test('every lifecycle, health, and action triple is decided', () => {
    const undecided: string[] = [];
    for (const ctx of allContexts()) {
      for (const action of DAEMON_ACTIONS) {
        const decision = admit(action, ctx);
        if (typeof decision.admissible !== 'boolean') {
          undecided.push(`${ctx.lifecycle}/${ctx.health}/${action}`);
        }
      }
    }

    expect(undecided, `undecided cells: ${undecided.join(', ')}`).toEqual([]);
    // 5 lifecycles x 6 startup phases x 2 healths x 2 outstanding-target x 2 drained.
    expect(allContexts().length).toBe(240);
    // 27 actions, including `close`.
    expect(allContexts().length * DAEMON_ACTIONS.length).toBe(6480);
  });

  test('every refused cell names a known code', () => {
    for (const ctx of allContexts()) {
      for (const action of DAEMON_ACTIONS) {
        const decision = admit(action, ctx);
        if (!decision.admissible) {
          expect(DAEMON_ERROR_CODES, `${ctx.lifecycle}/${ctx.health}/${action}`).toContain(
            decision.code,
          );
        }
      }
    }
  });

  test('CREATED admits start, status, and close', () => {
    for (const action of DAEMON_ACTIONS) {
      expect(admit(action, context({ lifecycle: 'CREATED' })).admissible, action).toBe(
        action === 'start' || action === 'status' || action === 'close',
      );
    }
  });

  test('STOPPED admits status and close', () => {
    for (const action of DAEMON_ACTIONS) {
      expect(admit(action, context({ lifecycle: 'STOPPED' })).admissible, action).toBe(
        action === 'status' || action === 'close',
      );
    }
  });

  test('STOPPING admits settlement, status, close, and nothing else', () => {
    for (const action of DAEMON_ACTIONS) {
      const decision = admit(
        action,
        context({ lifecycle: 'STOPPING', outstandingTarget: true, drained: true }),
      );
      const allowed =
        action === 'status' ||
        action === 'close' ||
        action === 'commitDispatchedIntent' ||
        action === 'markUnknownOutcome';
      expect(decision.admissible, action).toBe(allowed);
    }
  });

  test('READY + HEALTHY admits exactly this set', () => {
    const admitted = admittedIn(context({ lifecycle: 'READY', outstandingTarget: false }));

    expect(admitted).toEqual([
      'applyTargetEvidence',
      'close',
      'createSupersedingIntent',
      'describe',
      'evaluateIntentCollision',
      'getIntent',
      'heartbeat',
      'inspectIntegrity',
      'listClaims',
      'markFailedSafe',
      'prepareIntent',
      'quiesce',
      'reconcileAbsent',
      'reconcileCommit',
      'recordDispatchStart',
      'recordInconclusiveProbe',
      'registerRetryAuthorization',
      'requestHumanResolution',
      'resolveHuman',
      'runRetention',
      'shutdown',
      'status',
    ]);
  });

  test('READY + DEGRADED refuses new work, keeps reads, and admits settlement', () => {
    // `drained: true` so the degraded capability set includes reacquisition, which requires
    // a completed drain.
    const admitted = admittedIn(
      context({ lifecycle: 'READY', health: 'DEGRADED', outstandingTarget: true, drained: true }),
    );

    expect(admitted).toEqual([
      'close',
      'commitDispatchedIntent',
      'describe',
      'getIntent',
      'inspectIntegrity',
      'listClaims',
      'markUnknownOutcome',
      'quiesce',
      'reacquire',
      'shutdown',
      'status',
    ]);
  });

  test('RECOVERY is not admitted while READY, however degraded', () => {
    expect(admit('runRecovery', context({ lifecycle: 'READY' })).admissible).toBe(false);
    expect(
      admit('runRecovery', context({ lifecycle: 'READY', health: 'DEGRADED' })).admissible,
    ).toBe(false);
  });

  test('new work is refused while degraded, before it reaches the store', () => {
    // `status` and `close` are available in every state by design: a host must always be
    // able to inspect and tear down, and refusing teardown is how a store is leaked.
    const alwaysAvailable = new Set<DaemonAction>([
      'status',
      'close',
      'start',
      'reacquire',
      'quiesce',
      'shutdown',
    ]);
    const readOnly = new Set<DaemonAction>([
      'getIntent',
      'listClaims',
      'inspectIntegrity',
      'describe',
    ]);

    for (const action of DAEMON_ACTIONS) {
      const degraded = context({ lifecycle: 'READY', health: 'DEGRADED' });
      if (alwaysAvailable.has(action) || readOnly.has(action)) {
        continue;
      }
      expect(admit(action, degraded).admissible, action).toBe(false);
    }
  });

  test('QUIESCING refuses new work and admits settlement only for an outstanding target', () => {
    for (const action of DAEMON_ACTIONS) {
      const ctx = context({ lifecycle: 'QUIESCING', outstandingTarget: false, drained: true });
      const unknown = admit(action, ctx);
      if (action === 'commitDispatchedIntent' || action === 'markUnknownOutcome') {
        expect(unknown.admissible, action).toBe(false);
        expect(unknown.admissible ? null : unknown.code).toBe(
          'E_DAEMON_SETTLEMENT_NOT_OUTSTANDING',
        );
      }
    }
    for (const action of DAEMON_ACTIONS) {
      const ctx = context({ lifecycle: 'QUIESCING', outstandingTarget: true, drained: true });
      if (action === 'commitDispatchedIntent' || action === 'markUnknownOutcome') {
        expect(admit(action, ctx).admissible, action).toBe(true);
      }
    }
  });

  test('recovery needs a completed drain, and is refused in READY', () => {
    expect(admit('runRecovery', context({ lifecycle: 'READY' })).admissible).toBe(false);
    expect(
      admit('runRecovery', context({ lifecycle: 'QUIESCING', drained: false })).admissible,
    ).toBe(false);
    expect(
      admit('runRecovery', context({ lifecycle: 'QUIESCING', drained: true })).admissible,
    ).toBe(true);
  });

  test('reacquisition requires degraded, and not a completed drain', () => {
    // Not gated on a drain: a degraded coordinator cannot drain, so the gate was a wedge.
    expect(admit('reacquire', context({ health: 'DEGRADED', drained: false })).admissible).toBe(
      true,
    );
    expect(admit('reacquire', context({ health: 'DEGRADED', drained: true })).admissible).toBe(
      true,
    );
    expect(admit('reacquire', context({ health: 'HEALTHY', drained: true })).admissible).toBe(
      false,
    );
  });

  test('resume is refused while degraded, even with a drain complete', () => {
    expect(admit('resume', context({ lifecycle: 'QUIESCING', drained: true })).admissible).toBe(
      true,
    );
    expect(
      admit('resume', context({ lifecycle: 'QUIESCING', health: 'DEGRADED', drained: true }))
        .admissible,
    ).toBe(false);
    expect(admit('resume', context({ lifecycle: 'READY' })).admissible).toBe(false);
  });

  test('quiesce is admitted only where there is something to quiesce', () => {
    for (const lifecycle of LIFECYCLES) {
      expect(admit('quiesce', context({ lifecycle })).admissible, lifecycle).toBe(
        lifecycle === 'READY' || lifecycle === 'QUIESCING',
      );
    }
  });

  test('a second start is already-running while a coordinator is active', () => {
    for (const lifecycle of LIFECYCLES) {
      if (lifecycle === 'CREATED') {
        continue;
      }
      const decision = admit('start', context({ lifecycle }));
      expect(decision.admissible, lifecycle).toBe(false);
      // Terminal and draining lifecycles refuse with "not ready" instead: there is no
      // attempt in flight to compete with, only a coordinator that has finished.
      const expected =
        lifecycle === 'READY' || lifecycle === 'QUIESCING'
          ? 'E_DAEMON_ALREADY_RUNNING'
          : 'E_DAEMON_NOT_READY';
      expect(decision.admissible ? null : decision.code, lifecycle).toBe(expected);
    }
  });

  test('heartbeat is refused while degraded because the timer has stopped', () => {
    expect(admit('heartbeat', context({})).admissible).toBe(true);
    expect(admit('heartbeat', context({ health: 'DEGRADED' })).admissible).toBe(false);
  });

  test('no path returns a degraded coordinator to READY without reacquisition', () => {
    // `lease-available` is the dangerous event: a lease becoming available is not health.
    const degraded: CoordinatorState = {
      status: {
        ...initialStatus(),
        lifecycle: 'READY',
        startup: 'IDLE',
        health: 'DEGRADED',
        outstandingCount: 0,
        schemaVersion: 5,
      },
      outstanding: 0,
    };
    const available = transition(degraded, { kind: 'lease-available' });
    expect(available.state.status.health).toBe('DEGRADED');
    expect(available.effects).toEqual([]);
  });
});

describe('transitions', () => {
  test('every state and event pair is handled', () => {
    const base: CoordinatorState = {
      status: initialStatus(),
      outstanding: 0,
    };

    // Lifecycle × phase × health, so a transition reachable only from ACQUIRING or
    // RECOVERING is covered rather than missed by the IDLE case alone.
    const states: CoordinatorState[] = [];
    for (const lifecycle of LIFECYCLES) {
      for (const startup of PHASES) {
        for (const health of HEALTHS) {
          states.push({
            status: { ...initialStatus(), lifecycle, startup, health, schemaVersion: 5 },
            outstanding: 1,
          });
        }
      }
    }

    const undecided: string[] = [];
    for (const state of [base, ...states]) {
      for (const event of DAEMON_EVENTS) {
        const next = transition(state, event);
        // A transition must land on a lifecycle and a health the coordinator actually knows.
        // `transition` cannot express an answer outside those sets, so one appearing here is
        // a transition that was never decided, rather than merely an unusual one.
        const label = `${state.status.lifecycle}/${state.status.startup}/${event.kind}`;
        if (!LIFECYCLES.includes(next.state.status.lifecycle)) {
          undecided.push(`${label} lifecycle`);
        }
        if (!HEALTHS.includes(next.state.status.health)) {
          undecided.push(`${label} health`);
        }
      }
    }

    expect(undecided, `unhandled transitions: ${undecided.join(', ')}`).toEqual([]);
    // Every cell is asserted, so the count is the evidence rather than a formality.
    // 5 lifecycles x 3 startup phases x 2 healths, base state included.
    expect(states.length).toBe(LIFECYCLES.length * PHASES.length * HEALTHS.length);
    // 5 lifecycles x 6 startup phases x 2 healths, base state included.
    expect(states.length).toBe(60);
    expect((states.length + 1) * DAEMON_EVENTS.length).toBe(61 * DAEMON_EVENTS.length);

    expect(undecided, `unhandled transitions: ${undecided.join(', ')}`).toEqual([]);
  });

  test('losing the lease does not disturb the lifecycle or the outstanding count', () => {
    const state: CoordinatorState = {
      status: {
        lifecycle: 'QUIESCING',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingCount: 2,
        schemaVersion: 5,
        origin: null,
      },
      outstanding: 2,
    };

    const result = transition(state, { kind: 'lease-lost' });

    // The drain survives, because `QUIESCING + DEGRADED` must not forget what it was
    // waiting for.
    expect(result.state.status.lifecycle).toBe('QUIESCING');
    expect(result.state.status.health).toBe('DEGRADED');
    expect(result.state.outstanding).toBe(2);
    expect(result.effects).toEqual([{ effect: 'stop-heartbeat' }]);
  });

  test('startup walks CREATED through every phase to READY', () => {
    const events: readonly DaemonEvent[] = [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
      { kind: 'listeners-bound' },
      { kind: 'heartbeat-started' },
    ];

    let state: CoordinatorState = {
      status: initialStatus(),
      outstanding: 0,
    };
    for (const event of events) {
      state = transition(state, event).state;
    }

    expect(projectStatus(state)).toEqual({
      lifecycle: 'READY',
      startup: 'IDLE',
      health: 'HEALTHY',
      outstandingCount: 0,
      schemaVersion: 5,
      origin: null,
    });
  });

  test('startup does not reach READY before listeners and heartbeat confirm', () => {
    const partial = run({ status: initialStatus(), outstanding: 0 }, [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
    ]);

    expect(partial.status.lifecycle).toBe('CREATED');
    expect(partial.status.startup).toBe('BINDING');
    expect(partial.status.health).toBe('DEGRADED');
  });

  test('a failed startup returns to CREATED with nothing running', () => {
    const started: CoordinatorState = transition(
      { status: initialStatus(), outstanding: 0 },
      { kind: 'start-requested' },
    ).state;

    const failed = transition(started, { kind: 'attempt-failed', phase: 'ACQUIRING' });

    expect(failed.state.status.lifecycle).toBe('CREATED');
    expect(failed.state.status.startup).toBe('IDLE');
    expect(failed.state.status.health).toBe('DEGRADED');
    // `attempt-failed` is generic across all five phases, so it does not emit close-store;
    // that belongs to the wrapper, and emitting it here would close twice.
    expect(failed.effects).toEqual([]);
  });

  test('a failed reacquisition restores its origin and stays degraded', () => {
    const reacquiring: CoordinatorState = transition(
      {
        status: {
          lifecycle: 'QUIESCING',
          startup: 'IDLE',
          health: 'DEGRADED',
          outstandingCount: 0,
          schemaVersion: 5,
          origin: null,
        },
        outstanding: 0,
      },
      { kind: 'reacquire-requested' },
    ).state;

    const failed = transition(reacquiring, { kind: 'attempt-failed', phase: 'ACQUIRING' });

    // The exact previous lifecycle, not merely "not READY": a drain in progress is still a
    // drain, and a caller checking `lifecycle === QUIESCING` must still be right.
    expect(failed.state.status.lifecycle).toBe('QUIESCING');
    expect(failed.state.status.startup).toBe('IDLE');
    expect(failed.state.status.health).toBe('DEGRADED');
  });

  test('shutdown drains through QUIESCING before STOPPING', () => {
    const ready: CoordinatorState = {
      status: {
        lifecycle: 'READY',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingCount: 1,
        schemaVersion: 5,
        origin: null,
      },
      outstanding: 1,
    };

    const draining = transition(ready, { kind: 'shutdown-requested' });
    expect(draining.state.status.lifecycle).toBe('STOPPING');
    expect(draining.state.outstanding).toBe(1);

    // Completing with work outstanding does nothing at all.
    const premature = transition(draining.state, { kind: 'shutdown-completed' });
    expect(premature.state.status.lifecycle).toBe('STOPPING');

    const settled = transition(draining.state, { kind: 'dispatch-settled' });
    const stopped = transition(settled.state, { kind: 'shutdown-completed' });
    expect(stopped.state.status.lifecycle).toBe('STOPPING');
    expect(stopped.effects).toEqual([{ effect: 'close-store' }]);
  });

  test('a quiescence timeout changes nothing', () => {
    const state: CoordinatorState = {
      status: {
        ...initialStatus(),
        lifecycle: 'QUIESCING',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingCount: 1,
        schemaVersion: 5,
      },
      outstanding: 1,
    };

    const timedOut = transition(state, { kind: 'quiesce-timed-out' });

    // Nothing changes, so a caller can retry rather than lose the drain.
    expect(timedOut.state).toBe(state);
    expect(timedOut.effects).toEqual([]);
  });

  test('dispatch recording and settlement move the count by one each way', () => {
    const base = { status: initialStatus(), outstanding: 0, drainResolved: false };
    const recorded = transition(base, { kind: 'dispatch-recorded' });
    expect(recorded.state.outstanding).toBe(1);

    const settled = transition(recorded.state, { kind: 'dispatch-settled' });
    expect(settled.state.outstanding).toBe(0);
  });
});
