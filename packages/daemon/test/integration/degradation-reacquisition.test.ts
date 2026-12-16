/**
 * Degradation and reacquisition acceptance tests against the real ledger.
 *
 * Covers daemon-v1.md "Required tests" items 6–10 (degradation) and 20–21 (reacquisition
 * failure paths). Lease loss is induced the honest way: the fixture clock is advanced past
 * the lease TTL and a second store takes ownership, exactly as in the ledger's own ownership
 * suite — the coordinator discovers it by failing a fenced call, never by being told.
 */

import { afterEach, describe, expect, test } from 'vitest';

import type { LedgerResult, RecoveryReport } from '@safepulse/ledger';

import {
  createDaemonFixture,
  prepareAndDispatch,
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

/** Flush the microtask queue so an unawaited heartbeat tick can land. */
async function flush(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Degrade the fixture's coordinator by taking the lease away and ticking the heartbeat. */
async function degrade(fx: DaemonFixture): Promise<void> {
  fx.acquireCompetitor();
  fx.scheduler.tick();
  await flush();
}

describe('degradation', () => {
  test('6. losing the lease mid-quiescence yields QUIESCING + DEGRADED with the work intact', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-d-0001' });
    const quiesced = await operator.quiesce(25);
    expect(quiesced.ok).toBe(false);

    await degrade(fx);

    const status = agent.status();
    expect(status.lifecycle).toBe('QUIESCING');
    expect(status.health).toBe('DEGRADED');
    expect(status.outstandingCount).toBe(1);
    // The heartbeat stopped; it is not silently retried.
    expect(fx.scheduler.running).toBe(false);
  });

  test('7. settlement while degraded fails with E_LEDGER_OWNERSHIP_LOST, unchanged', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0002' });
    await degrade(fx);

    const result = await agent.markUnknownOutcome({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Never remapped into a daemon code.
      expect(result.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }
  });

  test('7b. degraded reads and settlement remain available while the heartbeat stop is pending', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0008' });

    const gate = fx.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'stop-heartbeat',
    );
    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    await gate.hit;
    expect(agent.status().health).toBe('DEGRADED');
    expect(agent.status().outstandingCount).toBe(1);

    // Both operations queue behind the gated stop effect and therefore execute while the
    // heartbeat is still STOPPING but the store is still OPEN.
    const readPromise = agent.getIntent({ intentId: dispatched.intentId });
    const settlementPromise = agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    gate.release();

    const read = await readPromise;
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('DISPATCHED');
    }

    const settled = await settlementPromise;
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      // The coordinator admits the settlement; the fence refuses it unchanged.
      expect(settled.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }
    expect(agent.status().outstandingCount).toBe(1);
  });

  test('7c. degraded reads and settlement survive a failed heartbeat stop; close retries it', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0009' });

    fx.scheduler.failNextStop = true;
    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    expect(agent.status().health).toBe('DEGRADED');
    expect(fx.scheduler.running).toBe(true);

    const read = await agent.getIntent({ intentId: dispatched.intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('DISPATCHED');
    }

    const settled = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }
    expect(agent.status().outstandingCount).toBe(1);

    // The stop failure leaves teardown pending; only an explicit close retries it.
    const closed = await fx.coordinator.close();
    expect(closed.ok).toBe(true);
    if (closed.ok) {
      expect(closed.value.lifecycle).toBe('STOPPED');
    }
    expect(fx.scheduler.running).toBe(false);
  });

  test('8. the outstanding entry survives the fence refusal and every retry', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0003' });
    await degrade(fx);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await agent.commitDispatchedIntent({
        intentId: dispatched.intentId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.dispatched,
      });
      expect(result.ok).toBe(false);
      expect(agent.status().outstandingCount).toBe(1);
    }
    const read = await agent.getIntent({ intentId: dispatched.intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('DISPATCHED');
    }
  });

  test('9. reacquisition recovery promotes the pinned record; a later commit is refused', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0004' });
    await degrade(fx);

    // The competitor closes, releasing the lease so the daemon can reacquire.
    await fx.releaseCompetitors();
    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);
    if (reacquired.ok) {
      expect(reacquired.value.health).toBe('HEALTHY');
    }

    const read = await agent.getIntent({ intentId: dispatched.intentId });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      throw new Error('unreachable');
    }
    expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');

    // The outstanding entry was resolved by the reacquisition's recovery (matched id),
    // so the settlement is refused as not outstanding — never silently accepted.
    expect(agent.status().outstandingCount).toBe(0);
    const commit = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: read.value.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(commit.ok).toBe(false);
  });

  test('9b. a record promoted out-of-band stays pinned and refuses commit with a state error', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-d-0005' });

    // The competitor takes the lease and promotes the record itself.
    const competitor = fx.acquireCompetitor();
    const promoted: LedgerResult<RecoveryReport> = await competitor.runRecovery({
      recoveredAt: ISO.dispatched,
    });
    if (!promoted.ok) {
      throw new Error(`competitor recovery failed: ${promoted.error.code}`);
    }
    // The daemon notices the loss on its next heartbeat.
    fx.scheduler.tick();
    await flush();
    expect(agent.status().health).toBe('DEGRADED');

    await fx.releaseCompetitors();

    // The daemon's own recovery finds nothing new, so the outstanding entry survives.
    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);
    expect(agent.status().outstandingCount).toBe(1);

    const current = await agent.getIntent({ intentId: dispatched.intentId });
    expect(current.ok).toBe(true);
    if (!current.ok) {
      throw new Error('unreachable');
    }
    expect(current.value.record.state).toBe('UNKNOWN_OUTCOME');

    const commit = await agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: current.value.recordVersion,
      occurredAt: ISO.dispatched,
    });
    expect(commit.ok).toBe(false);
    if (!commit.ok) {
      expect(commit.error.code).toBe('E_INVALID_STATE_TRANSITION');
    }
    // The failure did not settle the entry.
    expect(agent.status().outstandingCount).toBe(1);
  });

  test('10. quiesce is admitted while degraded and stops new work; resume is not', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await degrade(fx);

    const quiesced = await operator.quiesce();
    expect(quiesced.ok).toBe(true);
    if (quiesced.ok) {
      expect(quiesced.value.lifecycle).toBe('QUIESCING');
      expect(quiesced.value.health).toBe('DEGRADED');
    }

    const resumed = await operator.resume();
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) {
      expect(resumed.error.code).toBe('E_DAEMON_NOT_READY');
    }

    const prepared = await agent.prepareIntent({
      candidate: {
        version: 1,
        intentId: 'intent-d-0006',
        operation: 'create-pull-request',
        surface: 'cli',
        adapter: 'github',
        agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: 'a'.repeat(64) },
        targets: [
          {
            targetId: 'target-pr-0006',
            naturalKey: 'github:acme/widgets:pull-request-6',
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
    });
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) {
      expect(prepared.error.code).toBe('E_DAEMON_NOT_READY');
    }
  });
});

describe('reacquisition failure', () => {
  test('20. a failed reacquisition restores the origin degraded, with no store, and refuses work until a later reacquisition succeeds', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-d-0007' });
    await degrade(fx);

    // The competitor still holds the lease, so opening the replacement fails.
    const failed = await operator.reacquire();
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
    }

    const status = agent.status();
    expect(status.lifecycle).toBe('READY');
    expect(status.health).toBe('DEGRADED');
    expect(status.outstandingCount).toBe(1);

    const prepared = await agent.prepareIntent({
      candidate: {
        version: 1,
        intentId: 'intent-d-0008',
        operation: 'create-pull-request',
        surface: 'cli',
        adapter: 'github',
        agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: 'a'.repeat(64) },
        targets: [
          {
            targetId: 'target-pr-0008',
            naturalKey: 'github:acme/widgets:pull-request-8',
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
    });
    expect(prepared.ok).toBe(false);

    const heartbeat = await agent.heartbeat();
    expect(heartbeat.ok).toBe(false);

    // A later reacquisition succeeds once the competitor has released the lease.
    await fx.releaseCompetitors();
    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);
    if (reacquired.ok) {
      expect(reacquired.value.health).toBe('HEALTHY');
    }
  });

  test('21. reacquisition from STOPPED is refused and the coordinator stays stopped', async () => {
    const fx = await startedFixture();
    const { operator, coordinator } = fx;

    const closed = await coordinator.close();
    expect(closed.ok).toBe(true);

    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(false);
    if (!reacquired.ok) {
      expect(reacquired.error.code).toBe('E_DAEMON_NOT_READY');
    }
    const status = coordinator.status();
    expect(status.lifecycle).toBe('STOPPED');
    expect(status.health).toBe('DEGRADED');

    const restarted = await coordinator.start();
    expect(restarted.ok).toBe(false);
  });
});
