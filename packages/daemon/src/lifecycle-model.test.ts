/**
 * Admission coverage and the ordinary lifecycle path.
 *
 * Sequence-level failure and race invariants live in lifecycle-model.remediation.test.ts.
 * This file proves that every admission cell has a decision and that the normal correlated
 * startup, dispatch, quiescence, and shutdown paths have the intended shape.
 */

import { describe, expect, test } from 'vitest';

import { DAEMON_ERROR_CODES } from './errors.js';
import {
  admit,
  coordinatorContext,
  DAEMON_ACTIONS,
  initialState,
  initialStatus,
  projectStatus,
  transition,
  type CoordinatorState,
  type DaemonEvent,
} from './lifecycle-model.js';
import type {
  CoordinatorContext,
  DaemonLifecycle,
  DaemonStartupPhase,
  LeaseHealth,
  StorePhase,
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
const STORE_PHASES: readonly StorePhase[] = ['NONE', 'OPENING', 'OPEN', 'CLOSING'];

function context(over: Partial<CoordinatorContext> = {}): CoordinatorContext {
  return {
    lifecycle: 'READY',
    startup: 'IDLE',
    health: 'HEALTHY',
    storePhase: 'OPEN',
    outstandingTarget: false,
    drained: false,
    recoveryInFlight: false,
    resourceCleanupInFlight: false,
    heartbeatStopping: false,
    ...over,
  };
}

function allContexts(): readonly CoordinatorContext[] {
  const contexts: CoordinatorContext[] = [];
  for (const lifecycle of LIFECYCLES) {
    for (const startup of PHASES) {
      for (const health of HEALTHS) {
        for (const storePhase of STORE_PHASES) {
          for (const outstandingTarget of [false, true]) {
            for (const drained of [false, true]) {
              for (const recoveryInFlight of [false, true]) {
                for (const resourceCleanupInFlight of [false, true]) {
                  for (const heartbeatStopping of [false, true]) {
                    contexts.push({
                      lifecycle,
                      startup,
                      health,
                      storePhase,
                      outstandingTarget,
                      drained,
                      recoveryInFlight,
                      resourceCleanupInFlight,
                      heartbeatStopping,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return contexts;
}

function admittedIn(ctx: CoordinatorContext): readonly string[] {
  return DAEMON_ACTIONS.filter((action) => admit(action, ctx).admissible).sort();
}

function intent(intentId: string): {
  readonly intentId: string;
  readonly requestId: string;
  readonly startedAtMs: number;
} {
  return { intentId, requestId: `request-${intentId}`, startedAtMs: 1_000_000 };
}

function run(start: CoordinatorState, events: readonly DaemonEvent[]): CoordinatorState {
  return events.reduce((current, event) => transition(current, event).state, start);
}

const STARTUP_EVENTS: readonly DaemonEvent[] = [
  { kind: 'start-requested' },
  { kind: 'open-succeeded', attemptId: 1, schemaVersion: 5 },
  { kind: 'integrity-checked', attemptId: 1 },
  { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
  { kind: 'listeners-bound', attemptId: 1 },
  { kind: 'heartbeat-started', attemptId: 1 },
];

function readyState(): CoordinatorState {
  return run(initialState(), STARTUP_EVENTS);
}

describe('admission matrix', () => {
  test(
    'every lifecycle, phase, health, store phase, drain, and action is decided',
    { timeout: 10_000 },
    () => {
      // Compute the context product once; validating every (context, action) pair still
      // covers every cell, but without re-allocating 7,680 contexts and issuing 215,040 expects.
      const contexts = allContexts();
      const invalid: string[] = [];
      for (const ctx of contexts) {
        for (const action of DAEMON_ACTIONS) {
          const decision = admit(action, ctx);
          if (typeof decision.admissible !== 'boolean') {
            invalid.push(`${action}: admissible is not boolean`);
            continue;
          }
          if (!decision.admissible && !DAEMON_ERROR_CODES.includes(decision.code)) {
            invalid.push(`${action}: ${decision.code} is not a known daemon code`);
          }
        }
      }
      expect(invalid).toEqual([]);

      // 5 lifecycles x 6 phases x 2 healths x 4 store phases x 2 target x 2 drain x
      // 2 recovery x 2 cleanup x 2 heartbeatStopping.
      expect(contexts).toHaveLength(7_680);
      // `runRecovery` was previously absent from DAEMON_ACTIONS despite being a DaemonAction.
      // Its inclusion is why the corrected matrix has 28 actions, not 27.
      expect(contexts.length * DAEMON_ACTIONS.length).toBe(215_040);
      expect(DAEMON_ACTIONS).toHaveLength(28);
    },
  );

  test('CREATED admits start only when no store resource exists', () => {
    for (const action of DAEMON_ACTIONS) {
      expect(
        admit(action, context({ lifecycle: 'CREATED', storePhase: 'NONE' })).admissible,
        action,
      ).toBe(action === 'start' || action === 'status' || action === 'close');
    }
    expect(
      admit('start', context({ lifecycle: 'CREATED', storePhase: 'OPENING' })).admissible,
    ).toBe(false);
  });

  test('STOPPED admits only status and close', () => {
    for (const storePhase of STORE_PHASES) {
      for (const action of DAEMON_ACTIONS) {
        expect(
          admit(action, context({ lifecycle: 'STOPPED', storePhase })).admissible,
          action,
        ).toBe(action === 'status' || action === 'close');
      }
    }
  });

  test('STOPPING admits settlement only while the store is still open', () => {
    for (const action of DAEMON_ACTIONS) {
      const allowed =
        action === 'status' ||
        action === 'close' ||
        action === 'commitDispatchedIntent' ||
        action === 'markUnknownOutcome';
      expect(
        admit(
          action,
          context({ lifecycle: 'STOPPING', outstandingTarget: true, storePhase: 'OPEN' }),
        ).admissible,
        action,
      ).toBe(allowed);
    }
    expect(
      admit(
        'commitDispatchedIntent',
        context({ lifecycle: 'STOPPING', outstandingTarget: true, storePhase: 'CLOSING' }),
      ).admissible,
    ).toBe(false);
  });

  test('a pending heartbeat stop does not refuse STOPPING settlement', () => {
    const stopping = context({
      lifecycle: 'STOPPING',
      outstandingTarget: true,
      heartbeatStopping: true,
    });
    for (const action of DAEMON_ACTIONS) {
      const allowed =
        action === 'status' ||
        action === 'close' ||
        action === 'commitDispatchedIntent' ||
        action === 'markUnknownOutcome';
      expect(admit(action, stopping).admissible, action).toBe(allowed);
    }

    const notOutstanding = admit(
      'commitDispatchedIntent',
      context({ ...stopping, outstandingTarget: false }),
    );
    expect(notOutstanding.admissible).toBe(false);
    expect(notOutstanding.admissible ? null : notOutstanding.code).toBe(
      'E_DAEMON_SETTLEMENT_NOT_OUTSTANDING',
    );

    // A store that is genuinely closing still refuses settlement.
    expect(
      admit('commitDispatchedIntent', context({ ...stopping, storePhase: 'CLOSING' })).admissible,
    ).toBe(false);

    // Hard cleanup is evaluated before the heartbeat exception.
    expect(
      admit('commitDispatchedIntent', context({ ...stopping, resourceCleanupInFlight: true }))
        .admissible,
    ).toBe(false);
  });

  test('a pending heartbeat stop keeps degraded reads and settlement available', () => {
    const degraded = context({
      health: 'DEGRADED',
      outstandingTarget: true,
      heartbeatStopping: true,
    });
    for (const action of ['getIntent', 'listClaims', 'inspectIntegrity', 'describe'] as const) {
      expect(admit(action, degraded).admissible, action).toBe(true);
    }
    expect(admit('commitDispatchedIntent', degraded).admissible).toBe(true);
    expect(admit('markUnknownOutcome', degraded).admissible).toBe(true);
    for (const action of [
      'prepareIntent',
      'recordDispatchStart',
      'reconcileCommit',
      'reconcileAbsent',
      'runRetention',
    ] as const) {
      expect(admit(action, degraded).admissible, action).toBe(false);
    }

    const notOutstanding = admit(
      'markUnknownOutcome',
      context({ ...degraded, outstandingTarget: false }),
    );
    expect(notOutstanding.admissible).toBe(false);
    expect(notOutstanding.admissible ? null : notOutstanding.code).toBe(
      'E_DAEMON_SETTLEMENT_NOT_OUTSTANDING',
    );

    const closing = context({ ...degraded, storePhase: 'CLOSING' });
    expect(admit('getIntent', closing).admissible).toBe(false);
    expect(admit('commitDispatchedIntent', closing).admissible).toBe(false);
  });

  test('READY + HEALTHY admits normal operation', () => {
    expect(admittedIn(context())).toEqual([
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

  test('READY + DEGRADED keeps reads and settlement but refuses new work', () => {
    expect(admittedIn(context({ health: 'DEGRADED', outstandingTarget: true }))).toEqual([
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

  test('a closed store is not readable or writable even when health says healthy', () => {
    for (const action of DAEMON_ACTIONS) {
      if (action === 'close' || action === 'status' || action === 'shutdown') {
        continue;
      }
      expect(admit(action, context({ storePhase: 'NONE' })).admissible, action).toBe(false);
    }
  });

  test('an attempt in flight admits only status and close', () => {
    for (const startup of PHASES) {
      if (startup === 'IDLE') {
        continue;
      }
      for (const action of DAEMON_ACTIONS) {
        const decision = admit(action, context({ lifecycle: 'CREATED', startup }));
        expect(decision.admissible, `${startup}/${action}`).toBe(
          action === 'status' || action === 'close',
        );
        if (action === 'start' || action === 'reacquire' || action === 'shutdown') {
          expect(decision.admissible ? null : decision.code).toBe('E_DAEMON_ALREADY_RUNNING');
        }
      }
    }
  });

  test('operator recovery requires healthy quiescence, a completed drain, and an open store', () => {
    expect(
      admit('runRecovery', context({ lifecycle: 'QUIESCING', drained: true })).admissible,
    ).toBe(true);
    expect(
      admit('runRecovery', context({ lifecycle: 'QUIESCING', drained: false })).admissible,
    ).toBe(false);
    expect(
      admit('runRecovery', context({ lifecycle: 'QUIESCING', drained: true, health: 'DEGRADED' }))
        .admissible,
    ).toBe(false);
    expect(admit('runRecovery', context({ lifecycle: 'READY', drained: true })).admissible).toBe(
      false,
    );
  });

  test('a recovery or resource cleanup already in flight is not raced by another operation', () => {
    const recovering = admit(
      'runRecovery',
      context({ lifecycle: 'QUIESCING', drained: true, recoveryInFlight: true }),
    );
    expect(recovering.admissible).toBe(false);
    expect(recovering.admissible ? null : recovering.code).toBe('E_DAEMON_ALREADY_RUNNING');

    const retry = admit(
      'start',
      context({ lifecycle: 'CREATED', storePhase: 'NONE', resourceCleanupInFlight: true }),
    );
    expect(retry.admissible).toBe(false);
    expect(retry.admissible ? null : retry.code).toBe('E_DAEMON_ALREADY_RUNNING');
  });

  test('reacquisition needs an active lifecycle and degraded health, but no drain', () => {
    expect(admit('reacquire', context({ health: 'DEGRADED', drained: false })).admissible).toBe(
      true,
    );
    expect(admit('reacquire', context({ health: 'HEALTHY' })).admissible).toBe(false);
    expect(
      admit('reacquire', context({ lifecycle: 'STOPPED', health: 'DEGRADED' })).admissible,
    ).toBe(false);
    expect(
      admit('reacquire', context({ health: 'DEGRADED', storePhase: 'CLOSING' })).admissible,
    ).toBe(false);
  });

  test('quiesce is idempotent in QUIESCING and refused everywhere without a live store', () => {
    expect(
      admit('quiesce', context({ lifecycle: 'QUIESCING', storePhase: 'OPEN' })).admissible,
    ).toBe(true);
    expect(
      admit('quiesce', context({ lifecycle: 'QUIESCING', storePhase: 'NONE' })).admissible,
    ).toBe(true);
    expect(admit('quiesce', context({ lifecycle: 'STOPPING' })).admissible).toBe(false);
    expect(admit('quiesce', context({ lifecycle: 'STOPPED' })).admissible).toBe(false);
    expect(admit('quiesce', context({ lifecycle: 'CREATED', storePhase: 'NONE' })).admissible).toBe(
      false,
    );
    expect(admit('quiesce', context({ lifecycle: 'READY', storePhase: 'OPEN' })).admissible).toBe(
      true,
    );
    // And the event is inert: asking twice changes nothing.
    const quiesced = run(readyState(), [{ kind: 'quiesce-requested' }]);
    const again = transition(quiesced, { kind: 'quiesce-requested' });
    expect(again.state).toBe(quiesced);
    expect(again.effects).toEqual([]);
  });

  test('shutdown is admitted from READY and QUIESCING only', () => {
    expect(admit('shutdown', context({ lifecycle: 'READY', storePhase: 'OPEN' })).admissible).toBe(
      true,
    );
    expect(
      admit('shutdown', context({ lifecycle: 'QUIESCING', storePhase: 'OPEN' })).admissible,
    ).toBe(true);
    expect(
      admit('shutdown', context({ lifecycle: 'READY', storePhase: 'NONE', health: 'DEGRADED' }))
        .admissible,
    ).toBe(true);
    expect(
      admit('shutdown', context({ lifecycle: 'CREATED', storePhase: 'NONE' })).admissible,
    ).toBe(false);
    expect(admit('shutdown', context({ lifecycle: 'STOPPING' })).admissible).toBe(false);
    expect(admit('shutdown', context({ lifecycle: 'STOPPED' })).admissible).toBe(false);
  });

  test('resume and heartbeat require a live store', () => {
    expect(admit('resume', context({ lifecycle: 'QUIESCING' })).admissible).toBe(true);
    expect(
      admit('resume', context({ lifecycle: 'QUIESCING', storePhase: 'NONE' })).admissible,
    ).toBe(false);
    expect(admit('heartbeat', context({ storePhase: 'CLOSING' })).admissible).toBe(false);
  });

  test('coordinatorContext is derived rather than independently assembled', () => {
    const ready = readyState();
    expect(coordinatorContext(ready)).toEqual({
      lifecycle: 'READY',
      startup: 'IDLE',
      health: 'HEALTHY',
      storePhase: 'OPEN',
      outstandingTarget: false,
      drained: true,
      recoveryInFlight: false,
      resourceCleanupInFlight: false,
      heartbeatStopping: false,
    });
  });
});

describe('ordinary correlated lifecycle', () => {
  test('startup drives each effect and reaches READY only after every resource is live', () => {
    const created = initialState();
    const started = transition(created, { kind: 'start-requested' });
    expect(started.effects).toEqual([{ effect: 'open-store', attemptId: 1 }]);
    expect(started.state.store).toEqual({ phase: 'OPENING', attemptId: 1 });

    const opened = transition(started.state, {
      kind: 'open-succeeded',
      attemptId: 1,
      schemaVersion: 5,
    });
    expect(opened.state.health).toBe('HEALTHY');
    expect(opened.state.attempt?.phase).toBe('VERIFYING');

    const verified = transition(opened.state, { kind: 'integrity-checked', attemptId: 1 });
    expect(verified.effects).toEqual([{ effect: 'run-recovery', recoveryId: 1 }]);

    const recovered = transition(verified.state, {
      kind: 'recovery-completed-with',
      recoveryId: 1,
      recoveredIntentIds: [],
    });
    expect(recovered.effects).toEqual([{ effect: 'bind-listeners', attemptId: 1 }]);

    const bound = transition(recovered.state, { kind: 'listeners-bound', attemptId: 1 });
    expect(bound.effects).toEqual([{ effect: 'start-heartbeat', attemptId: 1 }]);
    expect(bound.state.lifecycle).toBe('CREATED');

    const ready = transition(bound.state, { kind: 'heartbeat-started', attemptId: 1 });
    expect(ready.effects).toEqual([]);
    expect(projectStatus(ready.state)).toEqual({
      ...initialStatus(),
      lifecycle: 'READY',
      health: 'HEALTHY',
      schemaVersion: 5,
    });
    expect(ready.state.store).toEqual({ phase: 'OPEN', attemptId: 1 });
    expect(ready.state.listeners).toEqual({ phase: 'BOUND', attemptId: 1 });
    expect(ready.state.heartbeat).toEqual({ phase: 'RUNNING', attemptId: 1 });
  });

  test('dispatch recording and settlement use intent identity', () => {
    const ready = readyState();
    const first = transition(ready, { kind: 'dispatch-recorded', entry: intent('intent-a') });
    const second = transition(first.state, {
      kind: 'dispatch-recorded',
      entry: intent('intent-b'),
    });
    const duplicate = transition(second.state, {
      kind: 'dispatch-recorded',
      entry: intent('intent-a'),
    });
    expect(duplicate.state).toBe(second.state);

    const missing = transition(second.state, {
      kind: 'dispatch-settled',
      intentId: 'intent-missing',
    });
    expect(missing.state).toBe(second.state);

    const settled = transition(second.state, {
      kind: 'dispatch-settled',
      intentId: 'intent-a',
    });
    expect(settled.state.outstanding.map((entry) => entry.intentId)).toEqual(['intent-b']);
    expect(projectStatus(settled.state).outstandingCount).toBe(1);
  });

  test('quiescence resumes explicitly and abandons a pending drain', () => {
    const dispatched = transition(readyState(), {
      kind: 'dispatch-recorded',
      entry: intent('intent-a'),
    }).state;
    const quiescing = transition(dispatched, { kind: 'quiesce-requested' }).state;
    expect(quiescing.lifecycle).toBe('QUIESCING');

    const resumed = transition(quiescing, { kind: 'resume-requested' });
    expect(resumed.state.lifecycle).toBe('READY');
    expect(resumed.state.outstanding).toHaveLength(1);
    expect(resumed.effects).toEqual([{ effect: 'resolve-drain-abandoned' }]);
  });

  test('leaving QUIESCING with no outstanding dispatch still abandons a pending drain', () => {
    // A quiesce can be waiting on admitted store requests even with zero
    // outstanding dispatches, so every path that exits QUIESCING must wake
    // that waiter as abandoned rather than letting it observe a plain
    // lifecycle change.
    const quiescing = transition(readyState(), { kind: 'quiesce-requested' }).state;
    expect(quiescing.lifecycle).toBe('QUIESCING');
    expect(quiescing.outstanding).toHaveLength(0);

    const resumed = transition(quiescing, { kind: 'resume-requested' });
    expect(resumed.state.lifecycle).toBe('READY');
    expect(resumed.effects).toEqual([{ effect: 'resolve-drain-abandoned' }]);

    const shutting = transition(quiescing, { kind: 'shutdown-requested' });
    expect(shutting.state.lifecycle).toBe('STOPPING');
    expect(shutting.effects).toContainEqual({ effect: 'resolve-drain-abandoned' });

    const closing = transition(quiescing, { kind: 'close-requested' });
    expect(closing.effects).toContainEqual({ effect: 'resolve-drain-abandoned' });

    // reacquire requires DEGRADED health.
    const degraded: CoordinatorState = { ...quiescing, health: 'DEGRADED' };
    const reacquired = transition(degraded, { kind: 'reacquire-requested' });
    expect(reacquired.effects).toContainEqual({ effect: 'resolve-drain-abandoned' });
  });

  test('shutdown waits for identity-based settlement before closing', () => {
    const dispatched = transition(readyState(), {
      kind: 'dispatch-recorded',
      entry: intent('intent-a'),
    }).state;
    const stopping = transition(dispatched, { kind: 'shutdown-requested' }).state;
    expect(stopping.lifecycle).toBe('STOPPING');
    expect(transition(stopping, { kind: 'shutdown-completed' }).effects).toEqual([]);

    const settled = transition(stopping, {
      kind: 'dispatch-settled',
      intentId: 'intent-a',
    }).state;
    const heartbeatStopped = transition(settled, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    });
    expect(heartbeatStopped.effects).toEqual([]);
    expect(heartbeatStopped.state.store.phase).toBe('OPEN');
    expect(heartbeatStopped.state.lifecycle).toBe('STOPPING');

    const closing = transition(heartbeatStopped.state, { kind: 'shutdown-completed' });
    expect(closing.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
    expect(closing.state.lifecycle).toBe('STOPPING');
  });
});
