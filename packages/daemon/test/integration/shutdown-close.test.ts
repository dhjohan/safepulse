/**
 * Shutdown and close acceptance tests against the real ledger.
 *
 * Covers daemon-v1.md "Required tests" items 14–19, 22 and 29. Close-during-attempt,
 * repeated close before `store-closed`, and the failed-close retry are driven where the
 * integration layer can observe them deterministically; the remaining halves of those
 * invariants (unsolicited completions, duplicate `shutdown-completed`, failed-close retry)
 * are enforced by the model and covered in lifecycle-model.remediation.test.ts, which this
 * file's comments reference where relevant.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStoreReadOnly } from '@safepulse/ledger/node';

import {
  createDaemonFixture,
  prepareAndDispatch,
  unwrap,
  ISO,
  type DaemonFixture,
} from '../support/fixture.js';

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
    throw new Error(`fixture could not start the coordinator: ${started.error.code}`);
  }
  return fixture;
}

/** Flush the microtask queue so queued effects and real ledger calls can land. */
async function flush(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('shutdown', () => {
  test('14. shutdown with outstanding work enters STOPPING, stops the heartbeat, and still admits settlement', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-s-0001' });

    const timedOut = await operator.shutdown(25);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }
    expect(agent.status().lifecycle).toBe('STOPPING');
    expect(fx.scheduler.running).toBe(false);

    // Settlement is still admitted while STOPPING.
    const settled = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(settled.ok).toBe(true);

    // The drain that was outstanding when shutdown timed out completes the shutdown itself.
    expect(agent.status().lifecycle).toBe('STOPPED');
    expect(agent.status().outstandingCount).toBe(0);
  });

  test('14b. settlement is admitted while the shutdown heartbeat stop is still pending', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-s-0004' });

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'stop-heartbeat',
    );
    const shutdownPromise = operator.shutdown(25);
    await gate.hit;
    const timedOut = await shutdownPromise;
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }
    expect(agent.status().lifecycle).toBe('STOPPING');

    // The gate is still held, so the settlement queues behind a heartbeat that is
    // contracted to stop but has not completed termination yet. The store remains OPEN.
    const settlementPromise = agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    gate.release();

    const settled = await settlementPromise;
    expect(settled.ok).toBe(true);
    expect(agent.status().lifecycle).toBe('STOPPED');
    expect(agent.status().outstandingCount).toBe(0);
  });

  test('14c. sequential settlement of two outstanding dispatches does not deadlock', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const first = await prepareAndDispatch(agent, {
      intentId: 'intent-s-0005',
      naturalKey: 'github:acme/widgets:pull-request-5a',
      targetId: 'target-pr-0005a',
    });
    const second = await prepareAndDispatch(agent, {
      intentId: 'intent-s-0006',
      naturalKey: 'github:acme/widgets:pull-request-5b',
      targetId: 'target-pr-0005b',
    });

    const timedOut = await operator.shutdown(25);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }
    expect(agent.status()).toMatchObject({ lifecycle: 'STOPPING', outstandingCount: 2 });

    let firstSettled = false;
    const firstPromise = agent.commitDispatchedIntent({
      intentId: first.intentId,
      expectedRecordVersion: first.recordVersion,
      occurredAt: ISO.dispatched,
    });
    void firstPromise.then(() => {
      firstSettled = true;
    });
    await flush();

    // The first settlement drained one of two entries, so it must return its own ledger
    // result instead of waiting for a shutdown completion that still needs the second.
    expect(firstSettled).toBe(true);
    expect(agent.status()).toMatchObject({ lifecycle: 'STOPPING', outstandingCount: 1 });

    const firstResult = await firstPromise;
    expect(firstResult.ok).toBe(true);

    const secondResult = await agent.commitDispatchedIntent({
      intentId: second.intentId,
      expectedRecordVersion: second.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(secondResult.ok).toBe(true);
    expect(agent.status().lifecycle).toBe('STOPPED');
    expect(agent.status().outstandingCount).toBe(0);
  });

  test('15. a timed-out shutdown changes nothing on disk', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-s-0002' });

    const timedOut = await operator.shutdown(25);
    expect(timedOut.ok).toBe(false);

    // Reads are refused while STOPPING (contract admission matrix), so the disk state is
    // verified through a separate read-only connection instead.
    const refused = await agent.getIntent({ intentId: dispatched.intentId });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const reader = unwrap(openLedgerStoreReadOnly({ databasePath: fx.databasePath }));
    try {
      const read = unwrap(await reader.getIntent({ intentId: dispatched.intentId }));
      expect(read.record.state).toBe('DISPATCHED');
      expect(read.recordVersion).toBe(dispatched.recordVersion);
    } finally {
      await reader.close();
    }
    expect(agent.status().lifecycle).toBe('STOPPING');
    expect(agent.status().outstandingCount).toBe(1);
  });

  test('16. shutdown with no outstanding work reaches STOPPED', async () => {
    const fx = await startedFixture();
    const { coordinator, operator } = fx;

    const result = await operator.shutdown();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.lifecycle).toBe('STOPPED');
    }
    expect(coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('17. resume and runRecovery are refused in STOPPING; status is admitted', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-s-0003' });

    const timedOut = await operator.shutdown(25);
    expect(timedOut.ok).toBe(false);

    const resumed = await operator.resume();
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) {
      expect(resumed.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const recovery = await operator.runRecovery();
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) {
      expect(recovery.error.code).toBe('E_DAEMON_NOT_READY');
    }

    expect(agent.status().lifecycle).toBe('STOPPING');
    expect(agent.status().outstandingCount).toBe(1);

    // Settlement is admitted; the drain finishes the shutdown.
    const settled = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(settled.ok).toBe(true);
    expect(agent.status().lifecycle).toBe('STOPPED');
  });

  test('18. a shutdown requested while a startup attempt is in flight is refused', async () => {
    fixture = createDaemonFixture();
    const coordinator = fixture.coordinator;
    const operator = fixture.operator;

    // start() is synchronous up to its first await, so the attempt is registered before
    // this call returns; the shutdown admission must see it.
    const started = coordinator.start();
    const refused = await operator.shutdown();
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_ALREADY_RUNNING');
    }
    const completed = await started;
    expect(completed.ok).toBe(true);
    expect(coordinator.status().lifecycle).toBe('READY');
  });

  test('19. STOPPED is absorbing for every operation, including close', async () => {
    const fx = await startedFixture();
    const { coordinator, agent, operator } = fx;

    const closed = await coordinator.close();
    expect(closed.ok).toBe(true);

    expect(coordinator.status().lifecycle).toBe('STOPPED');

    const attempts = [
      coordinator.start(),
      operator.quiesce(),
      operator.resume(),
      operator.reacquire(),
      operator.shutdown(),
      agent.heartbeat(),
      agent.prepareIntent({
        candidate: {
          version: 1,
          intentId: 'intent-s-0019',
          operation: 'create-pull-request',
          surface: 'cli',
          adapter: 'github',
          agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: 'a'.repeat(64) },
          targets: [
            {
              targetId: 'target-pr-0019',
              naturalKey: 'github:acme/widgets:pull-request-19',
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: 'anchor-preflight-0001',
              evidenceRefs: [],
            },
          ],
          state: 'INTENT_PREPARED',
          stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
          createdAt: ISO.created,
          updatedAt: ISO.created,
          dispatch: null,
          supersedesIntentId: null,
          supersededByIntentId: null,
          retryAuthorization: null,
          evidence: [],
          resolution: [],
        },
      }),
    ];
    for (const attempt of attempts) {
      const result = await attempt;
      if (result.ok && 'lifecycle' in result) {
        expect(result.value).toMatchObject({ lifecycle: 'STOPPED' });
      } else if (!result.ok) {
        // Every refusal is a bounded daemon code, never a crash.
        expect(result.error.code).toMatch(/^E_DAEMON_/u);
      }
    }
    expect(coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('22. repeated close calls are idempotent and cannot resurrect STOPPED', async () => {
    const fx = await startedFixture();
    const { coordinator } = fx;

    const first = await coordinator.close();
    expect(first.ok).toBe(true);
    expect(coordinator.status().lifecycle).toBe('STOPPED');

    const second = await coordinator.close();
    expect(second.ok).toBe(true);
    expect(coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('29. a close during startup cancels the attempt without wedging the coordinator', async () => {
    fixture = createDaemonFixture();
    const coordinator = fixture.coordinator;

    // Close in the same synchronous turn as start: the pending open is cancelled.
    const started = coordinator.start();
    const closed = await coordinator.close();
    expect(closed.ok).toBe(true);
    expect(coordinator.status().lifecycle).toBe('STOPPED');

    const result = await started;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_NOT_READY');
    }

    // A cancelled coordinator cannot later report readiness.
    const status = coordinator.status();
    expect(status.lifecycle).toBe('STOPPED');
  });
});
