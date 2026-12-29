/**
 * Quiescence and outstanding-dispatch acceptance tests against the real ledger.
 *
 * Covers daemon-v1.md "Required tests" items 1–5 (quiescence) and 11–13 (outstanding
 * set). Every test goes through the real `@safepulse/daemon/node` coordinator against a
 * real SQLite ledger in a temporary directory; nothing is mocked.
 */

import { afterEach, describe, expect, test } from 'vitest';

import {
  buildIntent,
  createDaemonFixture,
  prepareAndDispatch,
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

describe('quiescence', () => {
  test('1a. quiescence with no outstanding dispatch completes immediately', async () => {
    const fx = await startedFixture();

    const result = await fx.operator.quiesce(100);

    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.value.lifecycle).toBe('QUIESCING');
      expect(result.value.outstandingCount).toBe(0);
    }
  });

  test('1b. an outstanding dispatch does not block QUIESCING -> READY, but the drain waits for it', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-q-0001' });

    // Quiescing parks in QUIESCING while the dispatch is unsettled; it does not complete.
    const pending = operator.quiesce(10_000);
    // Let the quiesce attempt run before asserting on it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(agent.status().lifecycle).toBe('QUIESCING');

    // Resume is still admitted with outstanding work: it abandons the drain, it does not wait.
    const resumed = await operator.resume();
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.value.lifecycle).toBe('READY');
    }
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'E_DAEMON_DRAIN_ABANDONED' },
    });

    // The outstanding work is untouched by the abandoned drain.
    expect(agent.status().outstandingCount).toBe(1);
  });

  test('1c. quiesce times out with E_DAEMON_DISPATCHES_OUTSTANDING while a dispatch is unsettled', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-q-0002' });

    const result = await operator.quiesce(25);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }
    expect(agent.status().lifecycle).toBe('QUIESCING');
    expect(agent.status().outstandingCount).toBe(1);
  });

  test('2. settlement is admitted for a recorded dispatch and refused for an unrecorded one', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-q-0003' });
    const quiesced = await operator.quiesce(25);
    expect(quiesced.ok).toBe(false);

    const refused = await agent.commitDispatchedIntent({
      intentId: 'intent-q-9999',
      expectedRecordVersion: 2,
      occurredAt: '2026-02-01T10:05:00Z',
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }

    const settled = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: '2026-02-01T10:05:00Z',
    });
    expect(settled.ok).toBe(true);
    expect(agent.status().outstandingCount).toBe(0);
  });

  test('3. new work is refused while quiescing and the ledger is untouched', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-q-0004' });
    const quiescing = await operator.quiesce(25);
    expect(quiescing.ok).toBe(false);

    const before = await agent.getIntent({ intentId: 'intent-q-0004' });
    expect(before.ok).toBe(true);
    if (!before.ok) {
      return;
    }

    const markFailed = await agent.markFailedSafe({
      intentId: 'intent-q-0004',
      expectedRecordVersion: before.value.recordVersion,
      occurredAt: '2026-02-01T10:05:00Z',
    });
    expect(markFailed.ok).toBe(false);
    if (!markFailed.ok) {
      expect(markFailed.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const prepared = await agent.prepareIntent({
      candidate: {
        version: 1,
        intentId: 'intent-q-0005',
        operation: 'create-pull-request',
        surface: 'cli',
        adapter: 'github',
        agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: 'a'.repeat(64) },
        targets: [
          {
            targetId: 'target-pr-0005',
            naturalKey: 'github:acme/widgets:pull-request-5',
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: 'anchor-preflight-0001',
            evidenceRefs: [],
          },
        ],
        state: 'INTENT_PREPARED',
        stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
        createdAt: '2026-02-01T10:05:00Z',
        updatedAt: '2026-02-01T10:05:00Z',
        dispatch: null,
        supersedesIntentId: null,
        supersededByIntentId: null,
        retryAuthorization: null,
        evidence: [],
        resolution: [],
      },
    });
    expect(prepared.ok).toBe(false);

    // The ledger record was not rewritten by the refused operations.
    const after = await agent.getIntent({ intentId: 'intent-q-0004' });
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.recordVersion).toBe(before.value.recordVersion);
      expect(after.value.record.state).toBe('DISPATCHED');
    }
  });

  test('4. settling the last outstanding dispatch admits runRecovery; an unsettled one does not', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-q-0006' });
    const quiesced = await operator.quiesce(25);
    expect(quiesced.ok).toBe(false);

    const refused = await operator.runRecovery();
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const settled = await agent.markUnknownOutcome({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: '2026-02-01T10:05:00Z',
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(settled.ok).toBe(true);

    // The drain completes on its own: the runRecovery admission now succeeds.
    const report = await operator.runRecovery();
    expect(report.ok).toBe(true);
  });

  test('5. a settlement for a never-dispatched intent is refused and leaves the ledger untouched', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    // The intent exists in the ledger (prepared) but never dispatched.
    const prepared = await agent.prepareIntent({
      candidate: {
        version: 1,
        intentId: 'intent-q-0007',
        operation: 'create-pull-request',
        surface: 'cli',
        adapter: 'github',
        agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: 'a'.repeat(64) },
        targets: [
          {
            targetId: 'target-pr-0007',
            naturalKey: 'github:acme/widgets:pull-request-7',
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: 'anchor-preflight-0001',
            evidenceRefs: [],
          },
        ],
        state: 'INTENT_PREPARED',
        stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
        createdAt: '2026-02-01T10:00:00Z',
        updatedAt: '2026-02-01T10:00:00Z',
        dispatch: null,
        supersedesIntentId: null,
        supersededByIntentId: null,
        retryAuthorization: null,
        evidence: [],
        resolution: [],
      },
    });
    expect(prepared.ok).toBe(true);
    await operator.quiesce(1_000);

    const settled = await agent.markUnknownOutcome({
      intentId: 'intent-q-0007',
      expectedRecordVersion: 1,
      occurredAt: '2026-02-01T10:05:00Z',
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }

    const after = await agent.getIntent({ intentId: 'intent-q-0007' });
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.record.state).toBe('INTENT_PREPARED');
    }
  });

  // The three tests below pin Finding 9: a quiesce that is waiting on admitted
  // store requests (zero outstanding dispatches) must never report success when
  // it is overtaken out of QUIESCING. The trailing getIntent registers a pending
  // store request BEFORE its own turn runs, so quiesce sees a non-drained drain
  // and parks a waiter; the overtaking operation is enqueued behind quiesce but
  // ahead of the read, so it runs while the waiter is still pending.
  test('a quiesce waiting on a pending store request is abandoned when resume overtakes it', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    const preparePromise = agent.prepareIntent({
      candidate: buildIntent({ intentId: 'intent-q-0008' }),
    });
    const quiescePromise = operator.quiesce(10_000);
    const resumePromise = operator.resume();
    const readPromise = agent.getIntent({ intentId: 'intent-q-0008-missing' });

    const prepared = await preparePromise;
    expect(prepared.ok).toBe(true);
    const resumed = await resumePromise;
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.value.lifecycle).toBe('READY');
    }
    await expect(quiescePromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'E_DAEMON_DRAIN_ABANDONED' },
    });
    await readPromise.catch(() => undefined);
  });

  test('a quiesce waiting on a pending store request is abandoned when shutdown overtakes it', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    const preparePromise = agent.prepareIntent({
      candidate: buildIntent({ intentId: 'intent-q-0009' }),
    });
    const quiescePromise = operator.quiesce(10_000);
    const shutdownPromise = operator.shutdown(10_000);
    const readPromise = agent.getIntent({ intentId: 'intent-q-0009-missing' });

    const prepared = await preparePromise;
    expect(prepared.ok).toBe(true);
    const stopped = await shutdownPromise;
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      expect(stopped.value.lifecycle).toBe('STOPPED');
    }
    await expect(quiescePromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'E_DAEMON_DRAIN_ABANDONED' },
    });
    await readPromise.catch(() => undefined);
  });

  test('a quiesce waiting on a pending store request is abandoned when close overtakes it', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    const preparePromise = agent.prepareIntent({
      candidate: buildIntent({ intentId: 'intent-q-0010' }),
    });
    const quiescePromise = operator.quiesce(10_000);
    const closePromise = fx.coordinator.close();
    const readPromise = agent.getIntent({ intentId: 'intent-q-0010-missing' });

    const prepared = await preparePromise;
    expect(prepared.ok).toBe(true);
    const closed = await closePromise;
    expect(closed.ok).toBe(true);
    if (closed.ok) {
      expect(closed.value.lifecycle).toBe('STOPPED');
    }
    await expect(quiescePromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'E_DAEMON_DRAIN_ABANDONED' },
    });
    await readPromise.catch(() => undefined);
  });
});

describe('outstanding set', () => {
  test('11. entries are keyed by intentId; a repeated requestId is not refused, a duplicate intentId is', async () => {
    const fx = await startedFixture();
    const { agent } = fx;

    // Same requestId, different intentIds: both are fine.
    const first = await prepareAndDispatch(agent, {
      intentId: 'intent-q-0011',
      naturalKey: 'github:acme/widgets:pull-request-11a',
      requestId: 'request-shared',
    });
    await prepareAndDispatch(agent, {
      intentId: 'intent-q-0012',
      naturalKey: 'github:acme/widgets:pull-request-11b',
      requestId: 'request-shared',
    });
    expect(agent.status().outstandingCount).toBe(2);

    // The same intentId twice: refused, and the ledger is not written a second time.
    const readAgain = await agent.getIntent({ intentId: first.intentId });
    expect(readAgain.ok).toBe(true);
    if (!readAgain.ok) {
      throw new Error('unreachable');
    }
    const duplicate = await agent.recordDispatchStart(
      {
        intentId: first.intentId,
        expectedRecordVersion: readAgain.value.recordVersion,
        dispatchedAt: '2026-02-01T10:06:00Z',
      },
      { requestId: 'request-other' },
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('E_DAEMON_ALREADY_RUNNING');
    }
    expect(agent.status().outstandingCount).toBe(2);
  });

  test('12. settlement is evaluated against the ledger’s current version, not a remembered one', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-q-0012' });

    // A stale record version is refused by the ledger itself; the entry survives.
    const stale = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion + 100,
      occurredAt: '2026-02-01T10:05:00Z',
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('E_LEDGER_CONFLICT');
    }
    expect(agent.status().outstandingCount).toBe(1);

    // The exact current version settles the dispatch.
    const current = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: '2026-02-01T10:05:00Z',
    });
    expect(current.ok).toBe(true);
    expect(agent.status().outstandingCount).toBe(0);
  });

  test('13. a failed settlement leaves the entry in place and quiescence keeps waiting', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-q-0013' });

    // An incorrect version makes the settlement fail; the dispatch stays outstanding.
    const failed = await agent.markUnknownOutcome({
      intentId: 'intent-q-0013',
      expectedRecordVersion: 999,
      occurredAt: '2026-02-01T10:05:00Z',
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(failed.ok).toBe(false);
    expect(agent.status().outstandingCount).toBe(1);

    const timedOut = await operator.quiesce(25);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    }

    // Once the settlement lands, a later quiescence completes.
    const read = await agent.getIntent({ intentId: 'intent-q-0013' });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      throw new Error('unreachable');
    }
    const settled = await agent.markUnknownOutcome({
      intentId: 'intent-q-0013',
      expectedRecordVersion: read.value.recordVersion,
      occurredAt: '2026-02-01T10:06:00Z',
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(settled.ok).toBe(true);
    const done = await operator.quiesce(100);
    expect(done.ok).toBe(true);
  });
});
