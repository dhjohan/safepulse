/**
 * Failure, race, and reconciliation invariants.
 *
 * Every scenario is driven as a sequence of correlated events. These are the cases that a
 * cell-by-cell lifecycle matrix cannot establish: late opens, repeated close, stale attempt
 * completions, cleanup after binding, and per-intent recovery settlement.
 */

import { describe, expect, test } from 'vitest';

import {
  admit,
  coordinatorContext,
  DAEMON_EVENTS,
  initialState,
  transition,
  type CoordinatorEffect,
  type CoordinatorState,
  type DaemonEvent,
} from './lifecycle-model.js';

function entry(intentId: string): {
  readonly intentId: string;
  readonly requestId: string;
  readonly startedAtMs: number;
} {
  return { intentId, requestId: `request-${intentId}`, startedAtMs: 1_000_000 };
}

function run(start: CoordinatorState, events: readonly DaemonEvent[]): CoordinatorState {
  return events.reduce((current, event) => transition(current, event).state, start);
}

function ready(): CoordinatorState {
  return run(initialState(), [
    { kind: 'start-requested' },
    { kind: 'open-succeeded', attemptId: 1, schemaVersion: 5 },
    { kind: 'integrity-checked', attemptId: 1 },
    { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
    { kind: 'listeners-bound', attemptId: 1 },
    { kind: 'heartbeat-started', attemptId: 1 },
  ]);
}

function throughRecovering(state: CoordinatorState): CoordinatorState {
  return run(state, [
    { kind: 'start-requested' },
    { kind: 'open-succeeded', attemptId: 1, schemaVersion: 5 },
    { kind: 'integrity-checked', attemptId: 1 },
  ]);
}

function stopped(): CoordinatorState {
  return run(ready(), [
    { kind: 'close-requested' },
    { kind: 'heartbeat-stopped', attemptId: 1 },
    { kind: 'store-closed', attemptId: 1 },
    { kind: 'listeners-unbound', attemptId: 1 },
  ]);
}

function reacquiringAfterLoss(state: CoordinatorState): CoordinatorState {
  const stoppingHeartbeat = transition(state, { kind: 'lease-lost', attemptId: 1 }).state;
  const degraded = transition(stoppingHeartbeat, {
    kind: 'heartbeat-stopped',
    attemptId: 1,
  }).state;
  const requested = transition(degraded, { kind: 'reacquire-requested' }).state;
  return run(requested, [
    { kind: 'store-closed', attemptId: 1 },
    { kind: 'listeners-unbound', attemptId: 1 },
    { kind: 'open-succeeded', attemptId: 2, schemaVersion: 5 },
    { kind: 'integrity-checked', attemptId: 2 },
  ]);
}

describe('attempt failure and resource cleanup', () => {
  test('failure before open waits for a definitive open outcome', () => {
    const started = transition(initialState(), { kind: 'start-requested' }).state;
    const failed = transition(started, {
      kind: 'attempt-failed',
      attemptId: 1,
      phase: 'ACQUIRING',
    });
    expect(failed.state.store.phase).toBe('OPENING');
    expect(failed.state.health).toBe('DEGRADED');
    expect(failed.effects).toEqual([]);

    const finished = transition(failed.state, { kind: 'open-failed', attemptId: 1 });
    expect(finished.state.lifecycle).toBe('CREATED');
    expect(finished.state.attempt).toBeNull();
    expect(finished.state.store.phase).toBe('NONE');
  });

  test('failure after open closes the store before restoring CREATED', () => {
    const opened = run(initialState(), [
      { kind: 'start-requested' },
      { kind: 'open-succeeded', attemptId: 1, schemaVersion: 5 },
    ]);
    const failed = transition(opened, {
      kind: 'attempt-failed',
      attemptId: 1,
      phase: 'VERIFYING',
    });
    expect(failed.state.lifecycle).toBe('CREATED');
    expect(failed.state.health).toBe('DEGRADED');
    expect(failed.state.store.phase).toBe('CLOSING');
    expect(failed.effects).toEqual([{ effect: 'close-store', attemptId: 1 }]);

    const finished = transition(failed.state, { kind: 'store-closed', attemptId: 1 });
    expect(finished.state.attempt).toBeNull();
    expect(finished.state.store.phase).toBe('NONE');
    expect(finished.state.health).toBe('DEGRADED');
  });

  test('failed reacquisition after open cannot return READY + HEALTHY without a store', () => {
    const reacquiring = reacquiringAfterLoss(ready());
    const failed = transition(reacquiring, {
      kind: 'attempt-failed',
      attemptId: 2,
      phase: 'VERIFYING',
    });
    const finished = transition(failed.state, { kind: 'store-closed', attemptId: 2 }).state;

    expect(finished.lifecycle).toBe('READY');
    expect(finished.health).toBe('DEGRADED');
    expect(finished.store.phase).toBe('NONE');
    expect(admit('prepareIntent', coordinatorContext(finished)).admissible).toBe(false);
    expect(admit('heartbeat', coordinatorContext(finished)).admissible).toBe(false);
    expect(admit('reacquire', coordinatorContext(finished)).admissible).toBe(true);
  });

  test('retrying reacquisition with no old store opens without a redundant close', () => {
    const failed = transition(reacquiringAfterLoss(ready()), {
      kind: 'attempt-failed',
      attemptId: 2,
      phase: 'VERIFYING',
    }).state;
    const degraded = transition(failed, { kind: 'store-closed', attemptId: 2 }).state;
    const retry = transition(degraded, { kind: 'reacquire-requested' });

    expect(retry.effects).toEqual([{ effect: 'open-store', attemptId: 3 }]);
    expect(retry.state.store).toEqual({ phase: 'OPENING', attemptId: 3 });
  });

  test('a second start or reacquisition during an attempt is inert', () => {
    const started = transition(initialState(), { kind: 'start-requested' }).state;
    expect(transition(started, { kind: 'start-requested' }).state).toBe(started);
    expect(transition(started, { kind: 'reacquire-requested' }).state).toBe(started);
    expect(transition(started, { kind: 'shutdown-requested' }).state).toBe(started);
  });
});

describe('close and shutdown are completion-based', () => {
  test('STOPPED is absorbing in every field and emits no effects', () => {
    const terminal = stopped();
    expect(terminal.lifecycle).toBe('STOPPED');
    for (const event of DAEMON_EVENTS) {
      const result = transition(terminal, event);
      expect(result.state, event.kind).toBe(terminal);
      expect(result.effects, event.kind).toEqual([]);
    }
  });

  test('a complete reacquisition chain cannot reopen STOPPED', () => {
    const reopened = run(stopped(), [
      { kind: 'reacquire-requested' },
      { kind: 'open-succeeded', attemptId: 99, schemaVersion: 5 },
      { kind: 'integrity-checked', attemptId: 99 },
      { kind: 'recovery-completed-with', recoveryId: 99, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 99 },
      { kind: 'heartbeat-started', attemptId: 99 },
    ]);
    expect(reopened.lifecycle).toBe('STOPPED');
    expect(reopened.store.phase).toBe('NONE');
    expect(reopened.attempt).toBeNull();
  });

  test('repeated close cannot bypass an in-flight close', () => {
    const first = transition(ready(), { kind: 'close-requested' });
    expect(first.state.lifecycle).toBe('STOPPING');
    expect(first.state.heartbeat.phase).toBe('STOPPING');
    expect(first.effects).toEqual([{ effect: 'stop-heartbeat', attemptId: 1 }]);

    const second = transition(first.state, { kind: 'close-requested' });
    expect(second.state.lifecycle).toBe('STOPPING');
    expect(second.effects).toEqual([]);
    expect(second.state.store.phase).toBe('CLOSING');

    const stoppedHeartbeat = transition(second.state, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    });
    expect(stoppedHeartbeat.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
    const stillClosing = transition(stoppedHeartbeat.state, {
      kind: 'store-closed',
      attemptId: 1,
    }).state;
    expect(stillClosing.lifecycle).toBe('STOPPING');
    expect(
      transition(stillClosing, { kind: 'listeners-unbound', attemptId: 1 }).state.lifecycle,
    ).toBe('STOPPED');
  });

  test('close while open is pending closes the late open before STOPPED', () => {
    const started = transition(initialState(), { kind: 'start-requested' }).state;
    const closing = transition(started, { kind: 'close-requested' });
    expect(closing.state.store.phase).toBe('OPENING');
    expect(closing.effects).toEqual([]);

    const late = transition(closing.state, {
      kind: 'open-succeeded',
      attemptId: 1,
      schemaVersion: 5,
    });
    expect(late.effects).toEqual([{ effect: 'close-store', attemptId: 1 }]);
    expect(late.state.store.phase).toBe('CLOSING');
    expect(late.state.lifecycle).toBe('STOPPING');

    const terminal = transition(late.state, { kind: 'store-closed', attemptId: 1 });
    expect(terminal.state.lifecycle).toBe('STOPPED');
  });

  test('close during reacquisition never opens the replacement', () => {
    const stoppingHeartbeat = transition(ready(), { kind: 'lease-lost', attemptId: 1 }).state;
    const degraded = transition(stoppingHeartbeat, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    }).state;
    const reacquiring = transition(degraded, { kind: 'reacquire-requested' }).state;
    const closing = transition(reacquiring, { kind: 'close-requested' }).state;
    const oldClosed = transition(closing, { kind: 'store-closed', attemptId: 1 });
    expect(oldClosed.effects).toEqual([]);
    expect(oldClosed.state.store.phase).toBe('NONE');

    const terminal = transition(oldClosed.state, { kind: 'listeners-unbound', attemptId: 1 });
    expect(terminal.state.lifecycle).toBe('STOPPED');
    expect(terminal.effects).toEqual([]);
  });

  test('repeated shutdown completion and close cannot duplicate or skip close', () => {
    const stopping = transition(ready(), { kind: 'shutdown-requested' }).state;
    const heartbeatStopped = transition(stopping, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    });
    expect(heartbeatStopped.state.store.phase).toBe('OPEN');
    expect(heartbeatStopped.effects).toEqual([]);

    const first = transition(heartbeatStopped.state, { kind: 'shutdown-completed' });
    const second = transition(first.state, { kind: 'shutdown-completed' });
    const close = transition(first.state, { kind: 'close-requested' });

    expect(first.state.store.phase).toBe('CLOSING');
    expect(first.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
    expect(second.effects).toEqual([]);
    expect(close.state.lifecycle).toBe('STOPPING');
    expect(close.effects).toEqual([]);
  });

  test('a failed heartbeat stop stays STOPPING and only an explicit close retries it', () => {
    const closing = transition(ready(), { kind: 'close-requested' });
    expect(closing.state.heartbeat).toMatchObject({ phase: 'STOPPING', stopFailed: false });

    const failed = transition(closing.state, { kind: 'heartbeat-stop-failed', attemptId: 1 });
    expect(failed.state.lifecycle).toBe('STOPPING');
    expect(failed.state.heartbeat).toMatchObject({ phase: 'STOPPING', stopFailed: true });
    expect(failed.state.store.phase).toBe('CLOSING');
    expect(failed.effects).toEqual([]);

    const retried = transition(failed.state, { kind: 'close-requested' });
    expect(retried.effects).toEqual([{ effect: 'stop-heartbeat', attemptId: 1 }]);
    expect(retried.state.heartbeat).toMatchObject({ phase: 'STOPPING', stopFailed: false });

    const stoppedHeartbeat = transition(retried.state, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    });
    expect(stoppedHeartbeat.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
  });

  test('a failed close stays STOPPING and only an explicit close retries it', () => {
    const stoppingHeartbeat = transition(ready(), { kind: 'close-requested' }).state;
    const closing = transition(stoppingHeartbeat, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    }).state;
    const failed = transition(closing, { kind: 'store-close-failed', attemptId: 1 });
    expect(failed.state.lifecycle).toBe('STOPPING');
    expect(failed.state.store).toMatchObject({ phase: 'CLOSING', closeFailed: true });
    expect(failed.effects).toEqual([]);

    const retried = transition(failed.state, { kind: 'close-requested' });
    expect(retried.effects).toEqual([{ effect: 'close-store', attemptId: 1 }]);
    expect(retried.state.store).toMatchObject({ phase: 'CLOSING', closeFailed: false });
  });

  test('an unsolicited store-closed cannot terminate a shutdown drain', () => {
    const dispatched = transition(ready(), {
      kind: 'dispatch-recorded',
      entry: entry('intent-a'),
    }).state;
    const stopping = transition(dispatched, { kind: 'shutdown-requested' }).state;
    const result = transition(stopping, { kind: 'store-closed', attemptId: 1 });

    expect(result.state).toBe(stopping);
    expect(result.state.outstanding).toHaveLength(1);
    expect(result.effects).toEqual([]);
  });
});

describe('attempt identity and late successes', () => {
  test('a stale open cannot advance a replacement attempt and is closed by its own id', () => {
    const first = transition(initialState(), { kind: 'start-requested' }).state;
    const failed = transition(first, {
      kind: 'attempt-failed',
      attemptId: 1,
      phase: 'ACQUIRING',
    }).state;
    const settled = transition(failed, { kind: 'open-failed', attemptId: 1 }).state;
    const second = transition(settled, { kind: 'start-requested' }).state;

    const stale = transition(second, {
      kind: 'open-succeeded',
      attemptId: 1,
      schemaVersion: 5,
    });
    expect(stale.state).toBe(second);
    expect(stale.state.attempt?.id).toBe(2);
    expect(stale.state.attempt?.phase).toBe('ACQUIRING');
    expect(stale.effects).toEqual([{ effect: 'close-store', attemptId: 1 }]);

    const actual = transition(stale.state, {
      kind: 'open-succeeded',
      attemptId: 2,
      schemaVersion: 5,
    });
    expect(actual.state.attempt?.phase).toBe('VERIFYING');
  });

  test('failure after listener binding unbinds and closes before restoring the origin', () => {
    const recovering = throughRecovering(initialState());
    const bound = run(recovering, [
      { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 1 },
    ]);
    const failed = transition(bound, {
      kind: 'attempt-failed',
      attemptId: 1,
      phase: 'HEARTBEATING',
    });
    expect(failed.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);

    const lateHeartbeat = transition(failed.state, { kind: 'heartbeat-started', attemptId: 1 });
    expect(lateHeartbeat.effects).toEqual([{ effect: 'stop-heartbeat', attemptId: 1 }]);
    expect(lateHeartbeat.state.heartbeat.phase).toBe('STOPPING');

    const finished = run(lateHeartbeat.state, [
      { kind: 'heartbeat-stopped', attemptId: 1 },
      { kind: 'listeners-unbound', attemptId: 1 },
      { kind: 'store-closed', attemptId: 1 },
    ]);
    expect(finished.lifecycle).toBe('CREATED');
    expect(finished.health).toBe('DEGRADED');
    expect(finished.attempt).toBeNull();
  });

  test('listener bind failure closes the store without waiting for a bind that never happened', () => {
    const binding = transition(throughRecovering(initialState()), {
      kind: 'recovery-completed-with',
      recoveryId: 1,
      recoveredIntentIds: [],
    }).state;
    const failed = transition(binding, { kind: 'listeners-bind-failed', attemptId: 1 });
    expect(failed.state.listeners.phase).toBe('NONE');
    expect(failed.effects).toEqual([{ effect: 'close-store', attemptId: 1 }]);

    const finished = transition(failed.state, { kind: 'store-closed', attemptId: 1 });
    expect(finished.state.lifecycle).toBe('CREATED');
    expect(finished.state.health).toBe('DEGRADED');
    expect(finished.state.attempt).toBeNull();
  });

  test('close while listener binding is pending unbinds the late listener', () => {
    const binding = transition(throughRecovering(initialState()), {
      kind: 'recovery-completed-with',
      recoveryId: 1,
      recoveredIntentIds: [],
    }).state;
    const closing = transition(binding, { kind: 'close-requested' }).state;
    const late = transition(closing, { kind: 'listeners-bound', attemptId: 1 });
    expect(late.effects).toEqual([{ effect: 'unbind-listeners', attemptId: 1 }]);
    expect(late.state.lifecycle).toBe('STOPPING');
  });

  test('heartbeat start failure unbinds and closes without leaving a pending timer', () => {
    const starting = run(throughRecovering(initialState()), [
      { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 1 },
    ]);
    const failed = transition(starting, { kind: 'heartbeat-start-failed', attemptId: 1 });
    expect(failed.state.heartbeat.phase).toBe('STOPPED');
    expect(failed.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
  });

  test('close while heartbeat start is pending stops the late timer', () => {
    const starting = run(throughRecovering(initialState()), [
      { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 1 },
    ]);
    const closing = transition(starting, { kind: 'close-requested' }).state;
    const late = transition(closing, { kind: 'heartbeat-started', attemptId: 1 });
    expect(late.effects).toEqual([{ effect: 'stop-heartbeat', attemptId: 1 }]);
    expect(late.state.heartbeat.phase).toBe('STOPPING');
  });
});

describe('recovery reconciles identities and preserves divergence', () => {
  test('only recovered outstanding intents are settled, one at a time', () => {
    const dispatched = run(ready(), [
      { kind: 'dispatch-recorded', entry: entry('intent-a') },
      { kind: 'dispatch-recorded', entry: entry('intent-b') },
    ]);
    const recovering = reacquiringAfterLoss(dispatched);
    const recovered = transition(recovering, {
      kind: 'recovery-completed-with',
      recoveryId: 2,
      recoveredIntentIds: ['intent-a', 'unknown-intent'],
    });

    expect(recovered.effects).toEqual([
      { effect: 'settle-recovered-intent', recoveryId: 2, intentId: 'intent-a' },
      { effect: 'bind-listeners', attemptId: 2 },
    ]);
    expect(recovered.state.outstanding.map((item) => item.intentId)).toEqual([
      'intent-a',
      'intent-b',
    ]);
    expect(recovered.state.divergence).toEqual(['unknown-intent']);

    const wrong = transition(recovered.state, {
      kind: 'recovered-intent-settled',
      recoveryId: 2,
      intentId: 'intent-b',
    });
    expect(wrong.state).toBe(recovered.state);

    const settled = transition(recovered.state, {
      kind: 'recovered-intent-settled',
      recoveryId: 2,
      intentId: 'intent-a',
    });
    expect(settled.state.outstanding.map((item) => item.intentId)).toEqual(['intent-b']);
    expect(settled.state.recovery).toBeNull();
    expect(settled.state.divergence).toEqual(['unknown-intent']);
  });

  test('empty recovery emits no recovery settlement and cannot drain work', () => {
    const dispatched = transition(ready(), {
      kind: 'dispatch-recorded',
      entry: entry('intent-a'),
    }).state;
    const recovering = reacquiringAfterLoss(dispatched);
    const recovered = transition(recovering, {
      kind: 'recovery-completed-with',
      recoveryId: 2,
      recoveredIntentIds: [],
    });
    expect(recovered.effects).toEqual([{ effect: 'bind-listeners', attemptId: 2 }]);
    expect(recovered.state.outstanding).toHaveLength(1);

    const settlement = transition(recovered.state, {
      kind: 'recovered-intent-settled',
      recoveryId: 2,
      intentId: 'intent-a',
    });
    expect(settlement.state).toBe(recovered.state);
  });

  test('operator recovery requires a request and a completed drain', () => {
    const dispatched = transition(ready(), {
      kind: 'dispatch-recorded',
      entry: entry('intent-a'),
    }).state;
    const quiescing = transition(dispatched, { kind: 'quiesce-requested' }).state;
    expect(transition(quiescing, { kind: 'recovery-requested' }).effects).toEqual([]);

    const drained = run(ready(), [{ kind: 'quiesce-requested' }]);
    const requested = transition(drained, { kind: 'recovery-requested' });
    expect(requested.effects).toEqual([{ effect: 'run-recovery', recoveryId: 2 }]);

    const completed = transition(requested.state, {
      kind: 'recovery-completed-with',
      recoveryId: 2,
      recoveredIntentIds: ['ghost-a'],
    });
    expect(completed.state.lifecycle).toBe('QUIESCING');
    expect(completed.state.divergence).toEqual(['ghost-a']);
    expect(completed.state.recovery).toBeNull();
  });

  test('later operator recovery preserves earlier divergence', () => {
    const quiescing = run(ready(), [
      { kind: 'quiesce-requested' },
      { kind: 'recovery-requested' },
      { kind: 'recovery-completed-with', recoveryId: 2, recoveredIntentIds: ['ghost-a'] },
      { kind: 'recovery-requested' },
      { kind: 'recovery-completed-with', recoveryId: 3, recoveredIntentIds: ['ghost-b'] },
    ]);
    expect(quiescing.divergence).toEqual(['ghost-a', 'ghost-b']);
  });

  test('a late operator recovery completion cannot overwrite newer evidence', () => {
    const quiescing = run(ready(), [
      { kind: 'quiesce-requested' },
      { kind: 'recovery-requested' },
      { kind: 'recovery-completed-with', recoveryId: 2, recoveredIntentIds: ['ghost-a'] },
      { kind: 'recovery-requested' },
    ]);
    const stale = transition(quiescing, {
      kind: 'recovery-completed-with',
      recoveryId: 2,
      recoveredIntentIds: ['stale-ghost'],
    });
    expect(stale.state).toBe(quiescing);
    expect(stale.state.divergence).toEqual(['ghost-a']);
  });
});

describe('degradation and reacquisition preserve their contracts', () => {
  test('lease loss preserves lifecycle and outstanding work, and availability does not heal it', () => {
    const dispatched = transition(ready(), {
      kind: 'dispatch-recorded',
      entry: entry('intent-a'),
    }).state;
    const quiescing = transition(dispatched, { kind: 'quiesce-requested' }).state;
    const lost = transition(quiescing, { kind: 'lease-lost', attemptId: 1 });

    expect(lost.state.lifecycle).toBe('QUIESCING');
    expect(lost.state.health).toBe('DEGRADED');
    expect(lost.state.outstanding).toHaveLength(1);
    expect(lost.effects).toEqual([{ effect: 'stop-heartbeat', attemptId: 1 }]);

    const available = transition(lost.state, { kind: 'lease-available' });
    expect(available.state).toBe(lost.state);
    expect(available.effects).toEqual([]);
    expect(transition(lost.state, { kind: 'resume-requested' }).state).toBe(lost.state);
  });

  test('reacquisition waits for old resources and completes with the new attempt id', () => {
    const stoppingHeartbeat = transition(ready(), { kind: 'lease-lost', attemptId: 1 }).state;
    const degraded = transition(stoppingHeartbeat, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    }).state;
    const requested = transition(degraded, { kind: 'reacquire-requested' });
    expect(requested.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
    expect(requested.state.store.phase).toBe('CLOSING');

    const oldStoreClosed = transition(requested.state, { kind: 'store-closed', attemptId: 1 });
    expect(oldStoreClosed.effects).toEqual([]);
    const opening = transition(oldStoreClosed.state, { kind: 'listeners-unbound', attemptId: 1 });
    expect(opening.effects).toEqual([{ effect: 'open-store', attemptId: 2 }]);

    const reacquired = run(opening.state, [
      { kind: 'open-succeeded', attemptId: 2, schemaVersion: 5 },
      { kind: 'integrity-checked', attemptId: 2 },
      { kind: 'recovery-completed-with', recoveryId: 2, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 2 },
      { kind: 'heartbeat-started', attemptId: 2 },
    ]);
    expect(reacquired.lifecycle).toBe('READY');
    expect(reacquired.health).toBe('HEALTHY');
    expect(reacquired.store).toEqual({ phase: 'OPEN', attemptId: 2 });
    expect(reacquired.heartbeat).toEqual({ phase: 'RUNNING', attemptId: 2 });
    expect(reacquired.attempt).toBeNull();
  });

  test('a stale lease-loss observation cannot degrade the replacement generation', () => {
    const stoppingHeartbeat = transition(ready(), { kind: 'lease-lost', attemptId: 1 }).state;
    const degraded = transition(stoppingHeartbeat, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    }).state;
    const requested = transition(degraded, { kind: 'reacquire-requested' }).state;
    const reacquired = run(requested, [
      { kind: 'store-closed', attemptId: 1 },
      { kind: 'listeners-unbound', attemptId: 1 },
      { kind: 'open-succeeded', attemptId: 2, schemaVersion: 5 },
      { kind: 'integrity-checked', attemptId: 2 },
      { kind: 'recovery-completed-with', recoveryId: 2, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 2 },
      { kind: 'heartbeat-started', attemptId: 2 },
    ]);

    const stale = transition(reacquired, { kind: 'lease-lost', attemptId: 1 });
    expect(stale.state).toBe(reacquired);
    expect(stale.effects).toEqual([]);
    expect(stale.state.health).toBe('HEALTHY');
  });
});

describe('recovery settlement survives later lifecycle operations', () => {
  test('shutdown drains an already-issued recovered-intent settlement instead of cancelling it', () => {
    const dispatched = transition(ready(), {
      kind: 'dispatch-recorded',
      entry: entry('intent-a'),
    }).state;
    const reacquired = run(reacquiringAfterLoss(dispatched), [
      { kind: 'recovery-completed-with', recoveryId: 2, recoveredIntentIds: ['intent-a'] },
      { kind: 'listeners-bound', attemptId: 2 },
      { kind: 'heartbeat-started', attemptId: 2 },
    ]);
    expect(reacquired.lifecycle).toBe('READY');
    expect(reacquired.recovery?.pendingIntentIds).toEqual(['intent-a']);

    const stopping = transition(reacquired, { kind: 'shutdown-requested' }).state;
    expect(stopping.recovery?.pendingIntentIds).toEqual(['intent-a']);
    const settled = transition(stopping, {
      kind: 'recovered-intent-settled',
      recoveryId: 2,
      intentId: 'intent-a',
    }).state;
    expect(settled.outstanding).toEqual([]);
    expect(settled.recovery).toBeNull();

    const heartbeatStopped = transition(settled, {
      kind: 'heartbeat-stopped',
      attemptId: 2,
    });
    expect(heartbeatStopped.state.store.phase).toBe('OPEN');
    expect(heartbeatStopped.effects).toEqual([]);

    const closing = transition(heartbeatStopped.state, { kind: 'shutdown-completed' });
    expect(closing.state.store.phase).toBe('CLOSING');
    expect(closing.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 2 },
      { effect: 'close-store', attemptId: 2 },
    ]);
  });
});

describe('listener unbind failure', () => {
  test('a failed unbind keeps the listener pending and never reaches STOPPED', () => {
    const first = transition(ready(), { kind: 'close-requested' });
    const heartbeatStopped = transition(first.state, { kind: 'heartbeat-stopped', attemptId: 1 });
    const storeClosed = transition(heartbeatStopped.state, {
      kind: 'store-closed',
      attemptId: 1,
    }).state;

    const failed = transition(storeClosed, { kind: 'listeners-unbind-failed', attemptId: 1 });
    expect(failed.state.lifecycle).toBe('STOPPING');
    expect(failed.state.health).toBe('DEGRADED');
    expect(failed.state.listeners).toEqual({
      phase: 'UNBINDING',
      attemptId: 1,
      unbindFailed: true,
    });
    expect(failed.effects).toEqual([]);
  });

  test('a repeated close retries the failed unbind exactly once and STOPPED waits for it', () => {
    const first = transition(ready(), { kind: 'close-requested' });
    const heartbeatStopped = transition(first.state, { kind: 'heartbeat-stopped', attemptId: 1 });
    const storeClosed = transition(heartbeatStopped.state, {
      kind: 'store-closed',
      attemptId: 1,
    }).state;
    const failed = transition(storeClosed, { kind: 'listeners-unbind-failed', attemptId: 1 }).state;

    const retry = transition(failed, { kind: 'close-requested' });
    expect(retry.effects).toEqual([{ effect: 'unbind-listeners', attemptId: 1 }]);
    expect(retry.state.listeners).toEqual({
      phase: 'UNBINDING',
      attemptId: 1,
      unbindFailed: false,
    });

    // The flag is cleared: a second close must not duplicate the unbind.
    expect(transition(retry.state, { kind: 'close-requested' }).effects).toEqual([]);

    const unbound = transition(retry.state, { kind: 'listeners-unbound', attemptId: 1 });
    expect(unbound.state.lifecycle).toBe('STOPPED');
    expect(unbound.state.listeners.phase).toBe('NONE');
    expect(unbound.effects).toEqual([]);
  });

  test('the shutdown-completed sweep does not retry a failed unbind', () => {
    const first = transition(ready(), { kind: 'close-requested' });
    const heartbeatStopped = transition(first.state, { kind: 'heartbeat-stopped', attemptId: 1 });
    const storeClosed = transition(heartbeatStopped.state, {
      kind: 'store-closed',
      attemptId: 1,
    }).state;
    const failed = transition(storeClosed, { kind: 'listeners-unbind-failed', attemptId: 1 }).state;

    // The coordinator fires this completion once teardown looks drained (store
    // NONE, heartbeat stopped, attempt null). It must not re-issue the failed
    // unbind: only an explicit close retries it, and STOPPED waits for the
    // retried unbind - never for a sweep.
    const sweep = transition(failed, { kind: 'shutdown-completed' });
    expect(sweep.effects).toEqual([]);
    expect(sweep.state).toBe(failed);
    expect(sweep.state.lifecycle).toBe('STOPPING');
    expect(sweep.state.listeners).toEqual({
      phase: 'UNBINDING',
      attemptId: 1,
      unbindFailed: true,
    });
  });

  test('a failed unbind during attempt cleanup delays finalization until an explicit close retries it', () => {
    const starting = run(throughRecovering(initialState()), [
      { kind: 'recovery-completed-with', recoveryId: 1, recoveredIntentIds: [] },
      { kind: 'listeners-bound', attemptId: 1 },
    ]);
    const failed = transition(starting, { kind: 'heartbeat-start-failed', attemptId: 1 });
    // Cleanup emits the unbind and the store close together.
    expect(failed.effects).toEqual([
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
    ]);
    const storeClosed = transition(failed.state, { kind: 'store-closed', attemptId: 1 }).state;
    const unbindFailed = transition(storeClosed, {
      kind: 'listeners-unbind-failed',
      attemptId: 1,
    }).state;

    // The attempt cannot finalize while the listener is pending, and an ordinary
    // repeat does not re-issue; only an explicit close retries it. The close has
    // already committed the lifecycle to STOPPING, so STOPPED becomes reachable
    // exactly when the retried unbind completes - never before.
    expect(unbindFailed.attempt?.disposition).toBe('CLEANING_UP');
    expect(unbindFailed.lifecycle).toBe('CREATED');
    const closing = transition(unbindFailed, { kind: 'close-requested' });
    expect(closing.effects).toEqual([{ effect: 'unbind-listeners', attemptId: 1 }]);
    expect(closing.state.lifecycle).toBe('STOPPING');
    const unbound = transition(closing.state, { kind: 'listeners-unbound', attemptId: 1 });
    expect(unbound.state.attempt).toBeNull();
    expect(unbound.state.health).toBe('DEGRADED');
    expect(unbound.state.lifecycle).toBe('STOPPED');
  });

  test('a failed unbind of a late bind is retried like any other', () => {
    const late = transition(initialState(), { kind: 'listeners-bound', attemptId: 7 });
    expect(late.effects).toEqual([{ effect: 'unbind-listeners', attemptId: 7 }]);
    expect(late.state.listeners).toEqual({
      phase: 'UNBINDING',
      attemptId: 7,
      unbindFailed: false,
    });

    const failed = transition(late.state, { kind: 'listeners-unbind-failed', attemptId: 7 });
    expect(failed.state.listeners).toEqual({
      phase: 'UNBINDING',
      attemptId: 7,
      unbindFailed: true,
    });

    const retry = transition(failed.state, { kind: 'close-requested' });
    expect(retry.effects).toEqual([{ effect: 'unbind-listeners', attemptId: 7 }]);
    const unbound = transition(retry.state, { kind: 'listeners-unbound', attemptId: 7 });
    expect(unbound.state.listeners.phase).toBe('NONE');
  });

  test('a stale unbind-failed is inert in every phase and attempt', () => {
    const readyState = ready();
    // BOUND is not UNBINDING: inert.
    expect(transition(readyState, { kind: 'listeners-unbind-failed', attemptId: 1 }).state).toBe(
      readyState,
    );

    const stopping = transition(readyState, { kind: 'close-requested' }).state;
    const heartbeatStopped = transition(stopping, {
      kind: 'heartbeat-stopped',
      attemptId: 1,
    }).state;
    // UNBINDING but a foreign attempt id: inert.
    expect(
      transition(heartbeatStopped, { kind: 'listeners-unbind-failed', attemptId: 99 }).state,
    ).toBe(heartbeatStopped);
  });
});

describe('bounded state-space invariants', () => {
  test('an eight-event walk preserves resource, terminal, and identity invariants', () => {
    let frontier = [initialState()];
    const seen = new Set([JSON.stringify(frontier[0])]);
    let transitions = 0;

    for (let depth = 0; depth < 8; depth += 1) {
      const next: CoordinatorState[] = [];
      for (const current of frontier) {
        for (const event of DAEMON_EVENTS) {
          const result = transition(current, event);
          const target = result.state;
          transitions += 1;

          expect(new Set(target.outstanding.map((item) => item.intentId)).size).toBe(
            target.outstanding.length,
          );
          expect(new Set(target.divergence).size).toBe(target.divergence.length);
          if (target.health === 'HEALTHY') {
            expect(target.store.phase).toBe('OPEN');
          }
          if (target.lifecycle === 'READY' && target.health === 'HEALTHY') {
            expect(target.listeners.phase).toBe('BOUND');
            expect(target.heartbeat.phase).toBe('RUNNING');
            expect(target.attempt).toBeNull();
          }
          if (target.lifecycle === 'STOPPED') {
            expect(target.store.phase).toBe('NONE');
            expect(target.listeners.phase).toBe('NONE');
            expect(target.heartbeat.phase).toBe('STOPPED');
            expect(target.attempt).toBeNull();
            expect(target.recovery).toBeNull();
            for (const late of DAEMON_EVENTS) {
              const after = transition(target, late);
              expect(after.state).toBe(target);
              expect(after.effects).toEqual([]);
            }
          }

          const key = JSON.stringify(target);
          if (!seen.has(key)) {
            seen.add(key);
            next.push(target);
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) {
        break;
      }
    }

    // Exact counts make adding an event or a resource state a deliberate test update. They
    // also prevent this walk from silently becoming a trivial sample of the model.
    expect(seen.size).toBe(448);
    expect(transitions).toBe(11_458);
  });
});

describe('effect protocol remains bounded', () => {
  test('all ordinary effects carry their correlation ids', () => {
    const effects: CoordinatorEffect[] = [
      { effect: 'open-store', attemptId: 1 },
      { effect: 'close-store', attemptId: 1 },
      { effect: 'run-recovery', recoveryId: 1 },
      { effect: 'settle-recovered-intent', recoveryId: 1, intentId: 'intent-a' },
      { effect: 'bind-listeners', attemptId: 1 },
      { effect: 'unbind-listeners', attemptId: 1 },
      { effect: 'start-heartbeat', attemptId: 1 },
      { effect: 'stop-heartbeat', attemptId: 1 },
      { effect: 'resolve-drain-abandoned' },
    ];
    expect(effects).toHaveLength(9);
  });
});
