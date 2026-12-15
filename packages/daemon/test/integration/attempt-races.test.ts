/**
 * Attempt and resource races at the acceptance surface.
 *
 * Covers daemon-v1.md "Required tests" items 23, 24, 26, 27 and 28 against the real
 * ledger. Two notes on scope honesty:
 *
 * - The mid-flight interleavings that a synchronous open path cannot express (a store-open
 *   completing after `close()` was already admitted, listener-unbind ordering) are enforced
 *   by the pure model and covered in lifecycle-model.remediation.test.ts. What is coverable
 *   here deterministically — cancel-by-close, suppression of the replacement open, and
 *   recovery identity semantics end to end — is covered here.
 * - `divergence` is not projected through `status()` by design (the status contract names
 *   lifecycle, health, startup phase, outstanding count and schema version only), so its
 *   accumulation rules are unit-tested in the model suite rather than asserted here.
 */

import { afterEach, describe, expect, test } from 'vitest';

import type { LedgerResult, RecoveryReport } from '@safepulse/ledger';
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

/** Flush the microtask queue so an unawaited heartbeat tick can land. */
async function flush(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('attempt and resource races', () => {
  test('23/29. a close issued during startup cancels the attempt and reports not-ready', async () => {
    fixture = createDaemonFixture();
    const coordinator = fixture.coordinator;

    const started = coordinator.start();
    const closed = await coordinator.close();
    expect(closed.ok).toBe(true);
    expect(coordinator.status().lifecycle).toBe('STOPPED');

    const result = await started;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_NOT_READY');
    }

    // And the coordinator stays down.
    const restart = await coordinator.start();
    expect(restart.ok).toBe(false);
  });

  test('24. close during reacquisition cleanup suppresses the replacement open', async () => {
    const fx = await startedFixture();
    const { agent, operator, coordinator } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-r-0001' });

    // Force the lease away, then release it so a replacement could open if one were attempted.
    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    expect(agent.status().health).toBe('DEGRADED');
    await fx.releaseCompetitors();

    // Same synchronous turn: the reacquisition is cancelled before the replacement opens.
    const reacquired = operator.reacquire();
    const closed = await coordinator.close();
    expect(closed.ok).toBe(true);
    const reacquireResult = await reacquired;
    expect(reacquireResult.ok).toBe(false);

    expect(coordinator.status().lifecycle).toBe('STOPPED');

    // The replacement never opened, so recovery never promoted the dispatched record.
    // A raw read of the database proves the record was never touched.
    const reader = unwrap(openLedgerStoreReadOnly({ databasePath: fx.databasePath }));
    try {
      const record = unwrap(await reader.getIntent({ intentId: 'intent-r-0001' }));
      expect(record.record.state).toBe('DISPATCHED');
    } finally {
      await reader.close();
    }
  });

  test('26. a heartbeat-start failure completes cleanup without leaving the attempt pending', async () => {
    fixture = createDaemonFixture();
    fixture.scheduler.failNextStart = true;

    const failed = await fixture.coordinator.start();
    expect(failed.ok).toBe(false);

    // The attempt cleaned up after itself: not started, not half-started, not wedged.
    const status = fixture.coordinator.status();
    expect(status.lifecycle).toBe('CREATED');
    expect(status.health).toBe('DEGRADED');
    expect(status.outstandingCount).toBe(0);

    // And a plain retry succeeds once the scheduler cooperates again.
    const retried = await fixture.coordinator.start();
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.value.lifecycle).toBe('READY');
      expect(retried.value.health).toBe('HEALTHY');
    }
  });

  test('26b. a tick after the lease is lost stops the heartbeat and degrades once', async () => {
    const fx = await startedFixture();
    const { agent } = fx;
    await prepareAndDispatch(agent, { intentId: 'intent-r-0002' });

    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();

    expect(agent.status().health).toBe('DEGRADED');
    expect(fx.scheduler.running).toBe(false);

    // Further ticks are inert: the heartbeat is stopped and does not half-fire.
    fx.scheduler.tick();
    await flush();
    expect(agent.status().health).toBe('DEGRADED');
  });

  test('27a. reacquisition recovery settles exactly the matched outstanding intents', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const first = await prepareAndDispatch(agent, {
      intentId: 'intent-r-0003',
      naturalKey: 'github:acme/widgets:pull-request-r3',
    });
    const second = await prepareAndDispatch(agent, {
      intentId: 'intent-r-0004',
      naturalKey: 'github:acme/widgets:pull-request-r4',
    });
    expect(agent.status().outstandingCount).toBe(2);

    // Lose the lease, release it, and let the daemon reacquire. Promotion happens inside
    // the reacquisition's own recovery sweep.
    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    expect(agent.status().health).toBe('DEGRADED');
    await fx.releaseCompetitors();

    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);

    expect(agent.status().outstandingCount).toBe(0);
    const first_ = await agent.getIntent({ intentId: first.intentId });
    const second_ = await agent.getIntent({ intentId: second.intentId });
    expect(first_.ok && first_.value.record.state).toBe('UNKNOWN_OUTCOME');
    expect(second_.ok && second_.value.record.state).toBe('UNKNOWN_OUTCOME');
  });

  test('27b. an empty recovery cannot drain outstanding work', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-r-0005' });

    // The competitor promotes the record before the daemon ever reacquires.
    const competitor = fx.acquireCompetitor();
    const promoted: LedgerResult<RecoveryReport> = await competitor.runRecovery({
      recoveredAt: ISO.dispatched,
    });
    expect(promoted.ok).toBe(true);
    fx.scheduler.tick();
    await flush();
    await fx.releaseCompetitors();

    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);

    // Nothing left for the daemon's own recovery to promote: the entry survives.
    expect(agent.status().outstandingCount).toBe(1);

    const read = await agent.getIntent({ intentId: dispatched.intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
    }
  });

  test('27c. an unmatched recovered id settles nothing and does not wedge the coordinator', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;
    // A prepared-but-never-dispatched intent exists; no outstanding entries exist at all.
    const prepared = await agent.prepareIntent({
      candidate: {
        version: 1,
        intentId: 'intent-r-0006',
        operation: 'create-pull-request',
        surface: 'cli',
        adapter: 'github',
        agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: 'a'.repeat(64) },
        targets: [
          {
            targetId: 'target-pr-0006',
            naturalKey: 'github:acme/widgets:pull-request-r6',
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
    expect(prepared.ok).toBe(true);

    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    await fx.releaseCompetitors();

    const reacquired = await operator.reacquire();
    expect(reacquired.ok).toBe(true);
    expect(agent.status().health).toBe('HEALTHY');
    expect(agent.status().outstandingCount).toBe(0);

    const read = await agent.getIntent({ intentId: 'intent-r-0006' });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
    }
  });

  test('28. operator recovery requires a drained quiescence and is refused elsewhere', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    // Not quiescing at all.
    const inReady = await operator.runRecovery();
    expect(inReady.ok).toBe(false);

    // Quiescing but not drained.
    const dispatched = await prepareAndDispatch(agent, { intentId: 'intent-r-0007' });
    const timedOut = await operator.quiesce(25);
    expect(timedOut.ok).toBe(false);
    const whileDraining = await operator.runRecovery();
    expect(whileDraining.ok).toBe(false);
    if (!whileDraining.ok) {
      expect(whileDraining.error.code).toBe('E_DAEMON_NOT_READY');
    }

    // Drained: the operator recovery is admitted and returns a report.
    const settled = await agent.markUnknownOutcome({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(settled.ok).toBe(true);
    const recovered = await operator.runRecovery();
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.recoveredIntentIds).toEqual([]);
    }

    // A second one is admitted too; recovery never invents work.
    const again = await operator.runRecovery();
    expect(again.ok).toBe(true);
  });
});
