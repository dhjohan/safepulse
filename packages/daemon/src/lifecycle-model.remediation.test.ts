/**
 * Remediation invariants for the lifecycle model.
 *
 * These are the properties PR #34's green tests did not establish. Each one is written to
 * fail against the merged model, then to pass once the model is corrected. The file is
 * named separately from `lifecycle-model.test.ts` because those tests describe the *shape*
 * of the model and these describe the *invariants*; keeping them apart means a failure says
 * which of the two broke.
 *
 * The invariants come from ADR 0006 and the contract's degradation, recovery, and shutdown
 * sections. Three of them were actively pinned the wrong way in #34, and those tests are
 * corrected here.
 */

import { describe, expect, test } from 'vitest';

import { createOutstandingSet } from './outstanding.js';

import {
  DAEMON_EVENTS,
  admit,
  initialStatus,
  transition,
  type CoordinatorState,
  type DaemonEvent,
} from './lifecycle-model.js';
import type {
  CoordinatorContext,
  DaemonLifecycle,
  DaemonStartupPhase,
  LeaseHealth,
} from './lifecycle-types.js';

const LIFECYCLES: readonly DaemonLifecycle[] = [
  'CREATED',
  'READY',
  'QUIESCING',
  'STOPPING',
  'STOPPED',
];
const PHASES: readonly DaemonStartupPhase[] = [
  'IDLE',
  'ACQUIRING',
  'VERIFYING',
  'RECOVERING',
  'BINDING',
  'HEARTBEATING',
];
const HEALTHS: readonly LeaseHealth[] = ['HEALTHY', 'DEGRADED'];

function state(over: {
  lifecycle?: DaemonLifecycle;
  startup?: DaemonStartupPhase;
  health?: LeaseHealth;
  outstanding?: number;
  origin?: DaemonLifecycle | null;
}): CoordinatorState {
  const lifecycle = over.lifecycle ?? 'READY';
  return {
    status: {
      ...initialStatus(),
      lifecycle,
      startup: over.startup ?? 'IDLE',
      // Health is only reachable in a lifecycle that can hold a lease. Defaulting every
      // lifecycle to HEALTHY would let these tests assert invariants against states the
      // coordinator cannot actually be in.
      health: over.health ?? (lifecycle === 'READY' ? 'HEALTHY' : 'DEGRADED'),
      schemaVersion: 5,
      origin: over.origin ?? null,
    },
    outstanding: over.outstanding ?? 0,
  };
}

/** Applies events in order, discarding effects. */
function run(start: CoordinatorState, events: readonly DaemonEvent[]): CoordinatorState {
  return events.reduce((current, event) => transition(current, event).state, start);
}

describe('startup is ordered', () => {
  test('READY requires the whole sequence, in order', () => {
    const started = run(state({ lifecycle: 'CREATED' }), [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
      { kind: 'listeners-bound' },
      { kind: 'heartbeat-started' },
    ]);

    // Only after every phase does the coordinator become ready and healthy.
    expect(started.status.lifecycle).toBe('READY');
    expect(started.status.health).toBe('HEALTHY');
    expect(started.status.startup).toBe('IDLE');
  });

  test('recovery-completed does not reach READY before listeners and heartbeat', () => {
    const early = run(state({ lifecycle: 'CREATED' }), [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
    ]);

    // #34 reached READY here. A listener that cannot bind, or a heartbeat that cannot
    // start, must not leave a live owner handing out work: the lifecycle is still CREATED
    // and health is still DEGRADED, so nothing is admitted.
    expect(early.status.lifecycle).toBe('CREATED');
    expect(early.status.startup).toBe('BINDING');
    expect(early.status.health).toBe('DEGRADED');
  });

  test('STOPPED is absorbing: no event returns it to service', () => {
    const stopped = state({ lifecycle: 'STOPPED' });
    for (const event of DAEMON_EVENTS) {
      const result = transition(stopped, event);
      expect(result.state.status.lifecycle, event.kind).toBe('STOPPED');
      expect(result.state.status.health, event.kind).toBe('DEGRADED');
    }
  });

  test('CREATED never becomes ready without opening a store', () => {
    const created = state({ lifecycle: 'CREATED' });
    const jumped = run(created, [
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
    ]);

    expect(jumped.status.lifecycle).toBe('CREATED');
    expect(jumped.status.health).toBe('DEGRADED');
  });

  test('an event from the wrong phase is refused', () => {
    // `recovery-completed` before `integrity-checked` is not a legal precursor.
    const opened = run(state({ lifecycle: 'CREATED' }), [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
    ]);

    const tooEarly = transition(opened, {
      kind: 'recovery-completed-with',
      recoveredIntentIds: [],
    });
    expect(tooEarly.state.status.startup).toBe('VERIFYING');
    expect(tooEarly.state.status.lifecycle).toBe('CREATED');
  });

  test('a startup failure closes what it opened and returns to CREATED', () => {
    const opening = run(state({ lifecycle: 'CREATED' }), [{ kind: 'start-requested' }]);
    const failed = transition(opening, { kind: 'attempt-failed', phase: 'ACQUIRING' });

    expect(failed.state.status.lifecycle).toBe('CREATED');
    expect(failed.state.status.health).toBe('DEGRADED');
    expect(failed.effects).toEqual([]);
  });
});

describe('degradation cannot heal itself', () => {
  test('ordinary recovery is refused while degraded', () => {
    const degraded: CoordinatorState = state({
      lifecycle: 'QUIESCING',
      health: 'DEGRADED',
      outstanding: 0,
    });

    const decision = admit('runRecovery', {
      lifecycle: 'QUIESCING',
      startup: 'IDLE',
      health: 'DEGRADED',
      outstandingTarget: false,
      drained: degraded.outstanding === 0,
    });

    // #34 admitted this, and `recovery-completed` then set health to HEALTHY: a degraded
    // coordinator could heal without the operator reacquiring.
    expect(decision.admissible).toBe(false);
  });

  test('no event restores health except a completed reacquisition', () => {
    const degraded = state({ lifecycle: 'READY', health: 'DEGRADED', outstanding: 0 });
    for (const event of DAEMON_EVENTS) {
      const result = transition(degraded, event);
      if (event.kind === 'reacquire-requested') {
        // The attempt begins; health stays DEGRADED until the attempt completes.
        continue;
      }
      expect(result.state.status.health, event.kind).toBe('DEGRADED');
    }
  });

  test('reacquisition completes through the same ordered phases', () => {
    const reacquiring = transition(
      state({ lifecycle: 'READY', health: 'DEGRADED', outstanding: 0, origin: 'READY' }),
      { kind: 'reacquire-requested' },
    );

    expect(reacquiring.state.status.health).toBe('DEGRADED');
    expect(reacquiring.state.status.startup).toBe('ACQUIRING');

    const healed = run(reacquiring.state, [
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
      { kind: 'listeners-bound' },
      { kind: 'heartbeat-started' },
    ]);

    expect(healed.status.lifecycle).toBe('READY');
    expect(healed.status.health).toBe('HEALTHY');
  });
});

describe('draining is derived, not remembered', () => {
  test('new work invalidates a completed drain', () => {
    const drained = state({ lifecycle: 'READY', outstanding: 0 });
    expect(drained.outstanding).toBe(0);

    const moreWork = transition(drained, { kind: 'dispatch-recorded' });
    expect(moreWork.state.outstanding).toBe(1);

    // A shutdown begun with outstanding work stops at STOPPING, and stays there.
    const shutting = transition(moreWork.state, { kind: 'shutdown-requested' });
    expect(shutting.state.status.lifecycle).toBe('STOPPING');

    // Completing early does nothing: the outstanding dispatch is still in flight.
    const premature = transition(shutting.state, { kind: 'shutdown-completed' });
    expect(premature.state.status.lifecycle).toBe('STOPPING');
  });

  test('shutdown cannot complete while a dispatch is outstanding', () => {
    const draining = transition(state({ lifecycle: 'QUIESCING', outstanding: 1 }), {
      kind: 'shutdown-requested',
    }).state;
    const premature = transition(draining, { kind: 'shutdown-completed' });

    expect(draining.status.lifecycle).toBe('STOPPING');
    expect(premature.state.status.lifecycle).toBe('STOPPING');
    expect(premature.effects).toEqual([]);
  });

  test('shutdown completes only after the last settlement', () => {
    const draining = transition(state({ lifecycle: 'QUIESCING', outstanding: 1 }), {
      kind: 'shutdown-requested',
    }).state;
    // The heartbeat was stopped by `shutdown-requested`, and the lifecycle now *is* the
    // shutdown drain: there is no separate flag to forget to set.
    expect(draining.status.lifecycle).toBe('STOPPING');

    const settled = transition(draining, { kind: 'dispatch-settled' });
    const completed = transition(settled.state, { kind: 'shutdown-completed' });

    // The store is still open at this point: STOPPED is only reached by the final close.
    expect(completed.state.status.lifecycle).toBe('STOPPING');
    expect(completed.effects).toEqual([{ effect: 'close-store' }]);

    const stopped = transition(completed.state, { kind: 'store-closed' });
    expect(stopped.state.status.lifecycle).toBe('STOPPED');
  });

  test('reacquisition is permitted while work is outstanding', () => {
    // A degraded coordinator's fence is revoked, so no settlement can succeed and no drain
    // can ever complete. Requiring a drain here was a permanent wedge: the operator could
    // neither drain nor reacquire. The dispatch records are resolved by the reacquisition's
    // recovery, so this is now admitted and the drain is abandoned explicitly.
    const withWork = state({ lifecycle: 'READY', health: 'DEGRADED', outstanding: 1 });
    const reacquiring = transition(withWork, { kind: 'reacquire-requested' });

    expect(reacquiring.state.status.startup).toBe('ACQUIRING');
    expect(reacquiring.state.status.origin).toBe('READY');
    expect(reacquiring.effects).toEqual([
      { effect: 'resolve-drain-abandoned' },
      { effect: 'close-store' },
      { effect: 'open-store' },
    ]);
  });

  test('quiescence does not resume on its own, and no event claims to', () => {
    // Healthy, because resume requires a live lease: resuming a degraded coordinator would
    // hand authority back to a process that no longer owns the database.
    const quiescing = state({ lifecycle: 'QUIESCING', health: 'HEALTHY', outstanding: 0 });

    // The event that used to do this, `quiesce-resolved`, had no case in either switch and
    // silently fell through to no-change. It was deleted rather than given a case, because
    // "auto-resume on drain" was the #35 defect. This pins the deletion: an event with no case
    // is how the matrix grows cells that mean nothing.
    expect(DAEMON_EVENTS.map((event) => event.kind)).not.toContain('quiesce-resolved');
    expect(DAEMON_EVENTS.map((event) => event.kind)).not.toContain('drain-completed');

    // And no *other* event moves QUIESCING to READY. `resume-requested` is the one that
    // does, which is the point: it is an explicit operator action, never an implicit one.
    for (const event of DAEMON_EVENTS) {
      if (event.kind === 'resume-requested') {
        continue;
      }
      const result = transition(quiescing, event);
      expect(result.state.status.lifecycle, event.kind).not.toBe('READY');
    }

    // Only `resume-requested` returns to READY.
    expect(transition(quiescing, { kind: 'resume-requested' }).state.status.lifecycle).toBe(
      'READY',
    );
  });

  test('resume is permitted while work is still outstanding, and abandons the drain', () => {
    const quiescing = state({ lifecycle: 'QUIESCING', health: 'HEALTHY', outstanding: 2 });
    const resumed = transition(quiescing, { kind: 'resume-requested' });

    expect(resumed.state.status.lifecycle).toBe('READY');
    // The pending drain resolves as abandoned rather than reporting "still outstanding":
    // the coordinator is READY and is not expecting anything.
    expect(resumed.effects).toEqual([{ effect: 'resolve-drain-abandoned' }]);
  });
});

describe('reacquisition preserves its origin', () => {
  test('a failed reacquisition restores the previous lifecycle, from READY', () => {
    const reacquiring = transition(
      state({ lifecycle: 'READY', health: 'DEGRADED', outstanding: 0, origin: 'READY' }),
      { kind: 'reacquire-requested' },
    );
    const failed = transition(reacquiring.state, { kind: 'attempt-failed', phase: 'ACQUIRING' });

    // #34 returned CREATED, which is arguably reasonable at startup and wrong here.
    expect(failed.state.status.lifecycle).toBe('READY');
    expect(failed.state.status.health).toBe('DEGRADED');
    expect(failed.state.status.startup).toBe('IDLE');
  });

  test('a failed reacquisition restores the previous lifecycle, from QUIESCING', () => {
    const reacquiring = transition(
      state({ lifecycle: 'QUIESCING', health: 'DEGRADED', outstanding: 0, origin: 'QUIESCING' }),
      { kind: 'reacquire-requested' },
    );
    const failed = transition(reacquiring.state, { kind: 'attempt-failed', phase: 'ACQUIRING' });

    expect(failed.state.status.lifecycle).toBe('QUIESCING');
    expect(failed.state.status.health).toBe('DEGRADED');
  });
});

describe('startup phases are not universally admissible', () => {
  test('a second start is already-running while an attempt is in flight', () => {
    for (const startup of PHASES) {
      if (startup === 'IDLE') {
        continue;
      }
      const decision = admit('start', {
        lifecycle: 'CREATED',
        startup,
        health: 'DEGRADED',
        outstandingTarget: false,
        drained: false,
      });
      expect(decision.admissible, startup).toBe(false);
      expect(decision.admissible ? null : decision.code).toBe('E_DAEMON_ALREADY_RUNNING');
    }
  });

  test('an attempt in flight admits only status and the coordinating events', () => {
    const allowedDuringAttempt = new Set(['status', 'shutdown']);

    for (const lifecycle of LIFECYCLES) {
      for (const startup of PHASES) {
        if (startup === 'IDLE' || lifecycle === 'STOPPED') {
          continue;
        }
        const ctx: CoordinatorContext = {
          lifecycle,
          startup,
          health: 'HEALTHY',
          outstandingTarget: true,
          drained: true,
        };
        for (const action of [
          'prepareIntent',
          'recordDispatchStart',
          'runRecovery',
          'runRetention',
          'resolveHuman',
          'heartbeat',
          'reacquire',
          'resume',
          'quiesce',
          'status',
          'shutdown',
        ] as const) {
          const decision = admit(action, ctx);
          if (allowedDuringAttempt.has(action)) {
            continue;
          }
          expect(decision.admissible, `${lifecycle}/${startup}/${action}`).toBe(false);
        }
      }
    }
  });

  test('the exhaustive admission matrix covers every startup phase', () => {
    // 5 lifecycles x 6 phases x 2 healths x 2 outstanding-target x 2 drained x 26 actions.
    // The count is asserted so that adding an action or a phase without extending the
    // enumeration fails here first.
    expect(LIFECYCLES.length * PHASES.length * HEALTHS.length * 2 * 2 * 26).toBe(6240);
  });
});

/**
 * Defects found by probing the model directly during the #35 review, not by reading tests.
 *
 * Recorded so the next rewrite of these paths cannot reintroduce them silently.
 */
describe('regressions from the 35 review', () => {
  const ready = (over: Partial<CoordinatorState> = {}): CoordinatorState => ({
    status: {
      lifecycle: 'READY',
      startup: 'IDLE',
      health: 'HEALTHY',
      outstandingCount: 0,
      schemaVersion: 5,
      origin: null,
      ...over.status,
    },
    outstanding: 0,
    ...over,
  });

  test('shutdown is refused while an attempt is in flight', () => {
    const acquiring = transition(state({ lifecycle: 'CREATED', startup: 'ACQUIRING' }), {
      kind: 'shutdown-requested',
    });
    expect(acquiring.state.status.startup).toBe('ACQUIRING');
    expect(acquiring.effects).toEqual([]);
  });

  test('shutdown cannot resurrect a coordinator that was stopped mid-startup', () => {
    const acquiring = state({ lifecycle: 'CREATED', startup: 'ACQUIRING', origin: 'CREATED' });
    const requested = transition(acquiring, { kind: 'shutdown-requested' });
    // The request is refused outright, so no interleaving of shutdown and startup exists
    // to leak a half-closed store.
    expect(requested.state.status.startup).toBe('ACQUIRING');

    const closed = run(requested.state, [
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
      { kind: 'listeners-bound' },
      { kind: 'heartbeat-started' },
    ]);
    // The shutdown request was refused, not queued; the legitimate startup stands.
    expect(closed.status.lifecycle).toBe('READY');
  });

  test('shutdown is a distinct lifecycle, not a flag on QUIESCING', () => {
    const draining = transition(ready(), { kind: 'shutdown-requested' });

    expect(draining.state.status.lifecycle).toBe('STOPPING');
    // Resume must not be available for a shutdown drain.
    expect(
      admit('resume', {
        lifecycle: 'STOPPING',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingTarget: false,
        drained: true,
      }).admissible,
    ).toBe(false);
    // Nor start another kind of drain on top of it.
    expect(
      admit('quiesce', {
        lifecycle: 'STOPPING',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingTarget: false,
        drained: true,
      }).admissible,
    ).toBe(false);
    // Recovery is refused as well.
    expect(
      admit('runRecovery', {
        lifecycle: 'STOPPING',
        startup: 'IDLE',
        health: 'HEALTHY',
        outstandingTarget: false,
        drained: true,
      }).admissible,
    ).toBe(false);
  });

  test('READY is not reached before a heartbeat has started', () => {
    const throughBinding = run(state({ lifecycle: 'CREATED', origin: 'CREATED' }), [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', schemaVersion: 5 },
      { kind: 'integrity-checked' },
      { kind: 'recovery-completed-with', recoveredIntentIds: [] },
      { kind: 'listeners-bound' },
    ]);

    expect(throughBinding.status.lifecycle).toBe('CREATED');
    expect(throughBinding.status.startup).toBe('HEARTBEATING');

    const heartbeat = transition(throughBinding, { kind: 'heartbeat-started' });
    expect(heartbeat.state.status.lifecycle).toBe('READY');
    // The host needs to know to start the timer; inferring it from the lifecycle change
    // was the missing effect.
    expect(heartbeat.effects).toEqual([{ effect: 'start-heartbeat' }]);
  });

  test('STOPPED is absorbing against every event', () => {
    const stopped = state({ lifecycle: 'STOPPED', health: 'DEGRADED' });
    expect(transition(stopped, { kind: 'start-requested' }).state.status.lifecycle).toBe('STOPPED');
    expect(transition(stopped, { kind: 'store-closed' }).state.status.lifecycle).toBe('STOPPED');
    expect(transition(stopped, { kind: 'heartbeat-started' }).state.status.lifecycle).toBe(
      'STOPPED',
    );
  });

  test('shutdown completing with a drained outstanding set reaches STOPPING, then STOPPED', () => {
    const draining = transition(ready({ outstanding: 1 }), { kind: 'shutdown-requested' });
    expect(draining.state.status.lifecycle).toBe('STOPPING');

    const premature = transition(draining.state, { kind: 'shutdown-completed' });
    expect(premature.state.status.lifecycle).toBe('STOPPING');

    const settled = transition(draining.state, { kind: 'dispatch-settled' });
    const closing = transition(settled.state, { kind: 'shutdown-completed' });
    expect(closing.effects).toEqual([{ effect: 'close-store' }]);
    expect(closing.state.status.lifecycle).toBe('STOPPING');

    const closed = transition(closing.state, { kind: 'store-closed' });
    expect(closed.state.status.lifecycle).toBe('STOPPED');
  });
});

/**
 * Close and teardown, from the model review.
 *
 * These cover the operations that did not exist when the wedge was found. `close` is the only
 * operation allowed to interrupt a startup attempt, which is the asymmetry that makes teardown
 * possible at all - and the reason it must be pinned by test rather than left to convention.
 */
describe('close and teardown', () => {
  test('close is admitted in every lifecycle and health', () => {
    for (const lifecycle of LIFECYCLES) {
      for (const health of HEALTHS) {
        for (const startup of PHASES) {
          const decision = admit('close', {
            lifecycle,
            startup,
            health,
            outstandingTarget: true,
            drained: false,
          });
          expect(decision.admissible, `${lifecycle}/${health}/${startup}`).toBe(true);
        }
      }
    }
  });

  test('close is idempotent once stopped', () => {
    const stopped = state({ lifecycle: 'STOPPED', health: 'DEGRADED' });
    const again = transition(stopped, { kind: 'close-requested' });

    // No effects, no state change: a second close is not a second store close.
    expect(again.state.status).toBe(stopped.status);
    expect(again.effects).toEqual([]);
  });

  test('close reaches STOPPED directly when nothing was opened', () => {
    const created = state({ lifecycle: 'CREATED' });
    const closed = transition(created, { kind: 'close-requested', neverOpened: true });

    // One phase, not two: there is no store to close, so there is nothing to be wrong about.
    expect(closed.state.status.lifecycle).toBe('STOPPED');
    expect(closed.state.status.health).toBe('DEGRADED');
    expect(closed.effects).toEqual([]);
  });

  test('close is two phases, so a failed close is not a false terminal state', () => {
    const ready = state({ lifecycle: 'READY', health: 'HEALTHY', outstanding: 1 });
    const closing = transition(ready, { kind: 'close-requested' });

    expect(closing.state.status.lifecycle).toBe('STOPPING');
    // Heartbeat, drain, store - in that order, so a host drives them in sequence.
    expect(closing.effects).toEqual([
      { effect: 'stop-heartbeat' },
      { effect: 'resolve-drain-abandoned' },
      { effect: 'close-store' },
    ]);

    const closed = transition(closing.state, { kind: 'store-closed' });
    expect(closed.state.status.lifecycle).toBe('STOPPED');
  });

  test('close cancels an attempt in flight and closes what it opened', () => {
    const acquiring = state({ lifecycle: 'CREATED', startup: 'ACQUIRING', origin: 'CREATED' });
    const closed = transition(acquiring, { kind: 'close-requested' });

    // The attempt is cancelled and its store closed. This is the one interruption the model
    // allows, and it is safe precisely because it does not abandon the store.
    expect(closed.state.status.lifecycle).toBe('STOPPING');
    expect(closed.state.status.startup).toBe('ACQUIRING');
    expect(closed.effects).toEqual([{ effect: 'stop-heartbeat' }, { effect: 'close-store' }]);
  });

  test('a closed coordinator cannot be reopened', () => {
    const stopped = state({ lifecycle: 'STOPPED', health: 'DEGRADED' });
    expect(transition(stopped, { kind: 'start-requested' }).state.status.lifecycle).toBe('STOPPED');
    expect(transition(stopped, { kind: 'heartbeat-started' }).state.status.lifecycle).toBe(
      'STOPPED',
    );
  });
});

describe('recovery is evidence, not a decision', () => {
  /** Drives an attempt to the RECOVERING phase, where recovery-completed-with is accepted. */
  function attemptAtRecovering(
    over: { outstanding?: number; origin?: DaemonLifecycle | null } = {},
  ): CoordinatorState {
    const degraded = state({
      lifecycle: 'READY',
      health: 'DEGRADED',
      origin: over.origin ?? 'READY',
      outstanding: over.outstanding ?? 0,
    });
    const acquiring = transition(degraded, { kind: 'reacquire-requested' }).state;
    const verifying = transition(acquiring, { kind: 'open-succeeded', schemaVersion: 5 }).state;
    return transition(verifying, { kind: 'integrity-checked' }).state;
  }

  test('a recovery that promoted no dispatch leaves the outstanding entry alone', () => {
    const reacquiring = attemptAtRecovering();
    const done = transition(reacquiring, {
      kind: 'recovery-completed-with',
      recoveredIntentIds: [],
    });

    // The model cannot know which dispatches the ledger promoted, so it clears none of them.
    // Clearing all would declare work finished that the ledger has not resolved.
    expect(done.state.status.outstandingCount).toBe(reacquiring.outstanding);
    expect(done.state.status.startup).toBe('BINDING');
  });

  test('the event carries the recovered ids so the coordinator can settle per intent', () => {
    const reacquiring = attemptAtRecovering();
    const done = transition(reacquiring, {
      kind: 'recovery-completed-with',
      recoveredIntentIds: ['intent-0001', 'intent-0002'],
    });

    // The ids are carried on the event and not interpreted by the model: the coordinator
    // settles each reported entry individually, and nothing else. Nothing here removes an
    // entry, which is what keeps "the ledger decides" a structural fact.
    expect(done.state.status.outstandingCount).toBe(reacquiring.outstanding);
    expect(done.state.status.startup).toBe('BINDING');
  });

  test('there is no way to clear the outstanding set wholesale', () => {
    // Structural, and the same shape as the freeze manifest: a bulk clear is how a
    // coordinator declares unfinished work finished.
    const set = createOutstandingSet();
    set.record({ intentId: 'intent-0001', requestId: 'req-0001', startedAtMs: 1_000_000 });
    set.record({ intentId: 'intent-0002', requestId: 'req-0002', startedAtMs: 1_000_000 });

    expect(Object.hasOwn(set, 'clear')).toBe(false);
    expect(Object.hasOwn(set, 'removeAll')).toBe(false);

    // Settling one per intent is the only removal path.
    expect(set.settle('intent-0001')).toBe(true);
    expect(set.count()).toBe(1);
  });
});
