/**
 * Deterministic coordinator linearization races (E2 Step 6, D-9/D-10).
 *
 * The manual effect gate suspends the real coordinator at named points around real ledger
 * calls. Tests enqueue competing operations while a point is held, release it explicitly, and
 * assert the linearization order. No timers or mock ledger are used to manufacture races.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStoreReadOnly } from '@safepulse/ledger/node';

import { buildIntent, createDaemonFixture, ISO, type DaemonFixture } from '../support/fixture.js';

let fixture: DaemonFixture | null = null;

afterEach(async () => {
  if (fixture) {
    await fixture.cleanup();
    fixture = null;
  }
});

async function startedFixture(): Promise<DaemonFixture> {
  fixture = createDaemonFixture();
  const started = await fixture.coordinator.start();
  if (!started.ok) {
    throw new Error(`fixture could not start: ${started.error.code}`);
  }
  return fixture;
}

function unwrap<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: { readonly code: string } },
): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

async function quiescedPreparedFixture(intentId: string): Promise<DaemonFixture> {
  const fx = await startedFixture();
  unwrap(
    await fx.agent.prepareIntent({
      candidate: buildIntent({
        intentId,
        naturalKey: `github:acme/widgets:pull-request-${intentId}`,
      }),
    }),
  );
  unwrap(await fx.operator.quiesce(1_000));
  return fx;
}

/** Reads a record through an independent connection after the daemon store has closed. */
async function readRecordState(databasePath: string, intentId: string): Promise<string> {
  const reader = unwrap(openLedgerStoreReadOnly({ databasePath }));
  try {
    const read = unwrap(await reader.getIntent({ intentId }));
    return read.record.state;
  } finally {
    await reader.close();
  }
}

describe('coordinator linearization', () => {
  test('a gated dispatch commit cannot be overtaken by quiescence or recovery', async () => {
    const fx = await startedFixture();
    const prepared = unwrap(
      await fx.agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-lin-dispatch-0001',
          naturalKey: 'github:acme/widgets:pull-request-lin-dispatch',
        }),
      }),
    );

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'after-store-operation' && point.action === 'recordDispatchStart',
    );
    const dispatchPromise = fx.agent.recordDispatchStart(
      {
        intentId: 'intent-lin-dispatch-0001',
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt: ISO.dispatched,
      },
      { requestId: 'request-lin-dispatch-0001' },
    );
    await gate.hit;

    const quiescePromise = fx.operator.quiesce(5_000);
    const recoveryPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    gate.release();

    const dispatched = unwrap(await dispatchPromise);
    expect(dispatched.record.state).toBe('DISPATCHED');
    expect(fx.agent.status().outstandingCount).toBe(1);

    const recovery = await recoveryPromise;
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) {
      expect(recovery.error.code).toBe('E_DAEMON_NOT_READY');
    }

    unwrap(
      await fx.agent.commitDispatchedIntent({
        intentId: 'intent-lin-dispatch-0001',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    const quiesced = unwrap(await quiescePromise);
    expect(quiesced.lifecycle).toBe('QUIESCING');
    expect(quiesced.outstandingCount).toBe(0);

    const drainedRecovery = unwrap(await fx.operator.runRecovery({ recoveredAt: ISO.recovered }));
    expect(drainedRecovery.recoveredIntentIds).toEqual([]);
  });

  test('a gated prepare with zero outstanding blocks recovery until it completes', async () => {
    const fx = await startedFixture();
    const gate = fx.gate.holdNext(
      (point) => point.kind === 'after-store-operation' && point.action === 'prepareIntent',
    );

    const preparePromise = fx.agent.prepareIntent({
      candidate: buildIntent({
        intentId: 'intent-lin-prepare-0001',
        naturalKey: 'github:acme/widgets:pull-request-lin-prepare',
      }),
    });
    await gate.hit;
    expect(fx.agent.status().outstandingCount).toBe(0);

    const quiescePromise = fx.operator.quiesce(5_000);
    let recoverySettled = false;
    const recoveryPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    void recoveryPromise.then(() => {
      recoverySettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(recoverySettled).toBe(false);

    gate.release();
    const prepared = unwrap(await preparePromise);
    expect(prepared.record.state).toBe('INTENT_PREPARED');

    const quiesced = unwrap(await quiescePromise);
    expect(quiesced.lifecycle).toBe('QUIESCING');

    const recovery = unwrap(await recoveryPromise);
    expect(recovery.recoveredIntentIds).toEqual(['intent-lin-prepare-0001']);
  });

  test('concurrent calls cannot erase the owning attempt failure', async () => {
    fixture = createDaemonFixture();
    const fx = fixture;
    fx.scheduler.failNextStart = true;

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'start-heartbeat',
    );
    const startedPromise = fx.coordinator.start();
    await gate.hit;

    const secondPromise = fx.coordinator.start();
    const readPromise = fx.agent.getIntent({ intentId: 'intent-lin-missing' });
    gate.release();

    const started = await startedPromise;
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('E_DAEMON_INVARIANT');
    }

    const second = await secondPromise;
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('E_DAEMON_ALREADY_RUNNING');
    }

    const read = await readPromise;
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const retried = unwrap(await fx.coordinator.start());
    expect(retried.lifecycle).toBe('READY');
    expect(retried.health).toBe('HEALTHY');
  });

  test('queued recoveries consume only their own results', async () => {
    const fx = await startedFixture();
    unwrap(
      await fx.agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-lin-recovery-0001',
          naturalKey: 'github:acme/widgets:pull-request-lin-recovery',
        }),
      }),
    );
    unwrap(await fx.operator.quiesce(100));

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'run-recovery',
    );
    const firstPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    await gate.hit;
    const secondPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    gate.release();

    const first = unwrap(await firstPromise);
    expect(first.recoveredIntentIds).toEqual(['intent-lin-recovery-0001']);

    const second = await secondPromise;
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('E_DAEMON_ALREADY_RUNNING');
    }

    const third = unwrap(await fx.operator.runRecovery({ recoveredAt: ISO.recovered }));
    expect(third.recoveredIntentIds).toEqual([]);
    expect(fx.operator.status().lifecycle).toBe('QUIESCING');
  });

  test('close queued during a deferred open closes the late handle before STOPPED', async () => {
    fixture = createDaemonFixture();
    const fx = fixture;
    const gate = fx.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'open-store',
    );

    const startedPromise = fx.coordinator.start();
    await gate.hit;
    const closedPromise = fx.coordinator.close();
    gate.release();

    const closed = unwrap(await closedPromise);
    expect(closed.lifecycle).toBe('STOPPED');

    const started = await startedPromise;
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('E_DAEMON_NOT_READY');
    }
    expect(fx.coordinator.status()).toMatchObject({ lifecycle: 'STOPPED', health: 'DEGRADED' });
    expect(fx.scheduler.running).toBe(false);
  });

  test('a recovery committed before resume keeps its actual report after cancellation', async () => {
    const fx = await quiescedPreparedFixture('intent-lin-recovery-resume');
    const intentId = 'intent-lin-recovery-resume';

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'run-recovery',
    );
    const recoveryPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    await gate.hit;
    const resumePromise = fx.operator.resume();
    gate.release();

    // The ledger recovery has already committed; resume cancels only the coordinator's
    // local record before the completion event is applied. The caller still receives the
    // real committed report, because that operation did happen.
    const report = unwrap(await recoveryPromise);
    expect(report.recoveredIntentIds).toEqual([intentId]);

    const resumed = unwrap(await resumePromise);
    expect(resumed.lifecycle).toBe('READY');

    const read = unwrap(await fx.agent.getIntent({ intentId }));
    expect(read.record.state).toBe('UNKNOWN_OUTCOME');

    // A later independent recovery returns only its own (empty) report.
    unwrap(await fx.operator.quiesce(1_000));
    const later = unwrap(await fx.operator.runRecovery({ recoveredAt: ISO.recovered }));
    expect(later.recoveredIntentIds).toEqual([]);
  });

  test('a recovery committed before shutdown keeps its actual report after cancellation', async () => {
    const fx = await quiescedPreparedFixture('intent-lin-recovery-shutdown');
    const intentId = 'intent-lin-recovery-shutdown';

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'run-recovery',
    );
    const recoveryPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    await gate.hit;
    const shutdownPromise = fx.operator.shutdown();
    gate.release();

    const report = unwrap(await recoveryPromise);
    expect(report.recoveredIntentIds).toEqual([intentId]);

    const shutdown = unwrap(await shutdownPromise);
    expect(shutdown.lifecycle).toBe('STOPPED');
    expect(await readRecordState(fx.databasePath, intentId)).toBe('UNKNOWN_OUTCOME');
  });

  test('a recovery committed before close keeps its actual report after cancellation', async () => {
    const fx = await quiescedPreparedFixture('intent-lin-recovery-close');
    const intentId = 'intent-lin-recovery-close';

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'run-recovery',
    );
    const recoveryPromise = fx.operator.runRecovery({ recoveredAt: ISO.recovered });
    await gate.hit;
    const closePromise = fx.coordinator.close();
    gate.release();

    const report = unwrap(await recoveryPromise);
    expect(report.recoveredIntentIds).toEqual([intentId]);

    const closed = unwrap(await closePromise);
    expect(closed.lifecycle).toBe('STOPPED');
    expect(fx.scheduler.running).toBe(false);
    expect(await readRecordState(fx.databasePath, intentId)).toBe('UNKNOWN_OUTCOME');
  });

  test('a failed heartbeat stop cannot reach STOPPED and is retried only by close', async () => {
    const fx = await startedFixture();
    fx.scheduler.failNextStop = true;

    const shutdown = await fx.operator.shutdown(1_000);
    expect(shutdown.ok).toBe(false);
    if (!shutdown.ok) {
      expect(shutdown.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fx.operator.status().lifecycle).toBe('STOPPING');
    expect(fx.scheduler.running).toBe(true);

    const closed = unwrap(await fx.coordinator.close());
    expect(closed.lifecycle).toBe('STOPPED');
    expect(fx.scheduler.running).toBe(false);
  });

  test('repeated shutdown is refused while the first shutdown owns the drain', async () => {
    const fx = await startedFixture();
    const prepared = unwrap(
      await fx.agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-lin-shutdown-0001',
          naturalKey: 'github:acme/widgets:pull-request-lin-shutdown',
        }),
      }),
    );
    const dispatched = unwrap(
      await fx.agent.recordDispatchStart(
        {
          intentId: 'intent-lin-shutdown-0001',
          expectedRecordVersion: prepared.recordVersion,
          dispatchedAt: ISO.dispatched,
        },
        { requestId: 'request-lin-shutdown-0001' },
      ),
    );

    const first = await fx.operator.shutdown(25);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }
    expect(fx.operator.status().lifecycle).toBe('STOPPING');

    const repeated = await fx.operator.shutdown(25);
    expect(repeated.ok).toBe(false);
    if (!repeated.ok) {
      expect(repeated.error.code).toBe('E_DAEMON_NOT_READY');
    }
    expect(fx.operator.status()).toMatchObject({
      lifecycle: 'STOPPING',
      outstandingCount: 1,
    });

    unwrap(
      await fx.agent.commitDispatchedIntent({
        intentId: 'intent-lin-shutdown-0001',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    expect(fx.operator.status().lifecycle).toBe('STOPPED');
  });

  test('an effect-gate fault fails one attempt without wedging the next', async () => {
    fixture = createDaemonFixture();
    const fx = fixture;
    fx.gate.failNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'open-store',
    );

    const first = await fx.coordinator.start();
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fx.coordinator.status().lifecycle).toBe('CREATED');

    const second = unwrap(await fx.coordinator.start());
    expect(second.lifecycle).toBe('READY');
    expect(second.health).toBe('HEALTHY');
  });
});
