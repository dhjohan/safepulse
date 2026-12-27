/**
 * Lifecycle crash windows (E4.2): crashes during quiesce/shutdown drains,
 * mid-reacquisition, and with the mutation budget saturated.
 *
 * Same discipline as the E4.1 crash-window suite: the kill is delivered inside
 * the coordinator at a named gate point, the client can only observe the
 * connection dying, and a fresh coordinator on the same database is the source
 * of truth afterwards. Lifecycle state is not durable, so a restarted daemon
 * must always come back READY; what must survive is the *ledger* truth about
 * which mutations committed and which never did.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerStore } from '@safepulse/ledger';
import { type DaemonIpcClient } from '@safepulse/daemon/node-ipc';
import { probeUntilConclusive } from '../support/probe-until.js';

import {
  callSuccess,
  candidate,
  cleanupDaemonHosts,
  connectAgent,
  connectOperator,
  CREATED_AT,
  type CrashHarness,
  DISPATCHED_AT,
  endpointFor,
  expectAbruptExit,
  expectIntegrityClean,
  expectOutcomeUnknown,
  expectReadyOnly,
  ipcRequest,
  type LedgerIntentValue,
  pollStatus,
  PROBE_OPTIONS,
  restartCoordinator,
  spawnDaemonHost,
  UNKNOWN_AT,
  waitForAnnouncement,
} from './support/daemon-host-fixture.js';

afterEach(cleanupDaemonHosts);

async function prepareAndDispatch(
  client: DaemonIpcClient,
  intentId: string,
  requestId: string,
): Promise<LedgerIntentValue> {
  const prepared = (await callSuccess(
    client,
    ipcRequest(`${requestId}-prepare`, 'prepareIntent', { candidate: candidate(intentId) }),
  )) as LedgerIntentValue;
  const dispatched = (await callSuccess(
    client,
    ipcRequest(`${requestId}-dispatch`, 'recordDispatchStart', {
      intentId,
      expectedRecordVersion: prepared.recordVersion,
      dispatchedAt: DISPATCHED_AT,
      requestId,
    }),
  )) as LedgerIntentValue;
  return dispatched;
}

function unknownArgs(intentId: string, recordVersion: number): Record<string, unknown> {
  return {
    intentId,
    expectedRecordVersion: recordVersion,
    occurredAt: UNKNOWN_AT,
    cause: 'COMMAND_FAILED_NONZERO',
  };
}

async function expectUnknownOutcomeAtRestart(
  harness: CrashHarness,
  intentId: string,
  expectedVersion: number,
): Promise<void> {
  const restarted = await restartCoordinator(harness);
  const read = await restarted.agent.getIntent({ intentId });
  expect(read.ok).toBe(true);
  if (read.ok) {
    expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
    expect(read.value.recordVersion).toBe(expectedVersion);
  }
  expect(restarted.status().lifecycle).toBe('READY');
  expect(restarted.status().outstandingCount).toBe(0);
  await expectIntegrityClean(restarted);
}

describe('crash during quiesce and shutdown drains', () => {
  test('a settlement committed mid-quiesce survives; the quiesce caller learns only unknown', async () => {
    const intentId = 'intent-lc-quiesce-settled-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'after-store-operation', action: 'markUnknownOutcome' },
    });
    await harness.worker.waitForReady();

    const agent = await connectAgent(harness);
    const operator = await connectOperator(harness);
    const dispatched = await prepareAndDispatch(agent, intentId, 'request-lc-quiesce-0001');

    const quiescing = operator.call(ipcRequest('lc-q1-quiesce', 'quiesce', {}));
    await pollStatus(operator, (status) => status.lifecycle === 'QUIESCING', 'quiescing');

    const settled = await agent.call(
      ipcRequest(
        'lc-q1-settle',
        'markUnknownOutcome',
        unknownArgs(intentId, dispatched.recordVersion),
      ),
    );
    expectOutcomeUnknown(settled);
    expectOutcomeUnknown(await quiescing);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    // The settlement committed: restart must not promote it again or invent
    // outstanding work, and it must not be stuck mid-drain.
    await expectUnknownOutcomeAtRestart(harness, intentId, 3);
  });

  test('an uncommitted settlement mid-quiesce leaves the dispatch to be promoted by restart recovery', async () => {
    const intentId = 'intent-lc-quiesce-unsettled-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'before-store-operation', action: 'markUnknownOutcome' },
    });
    await harness.worker.waitForReady();

    const agent = await connectAgent(harness);
    const operator = await connectOperator(harness);
    const dispatched = await prepareAndDispatch(agent, intentId, 'request-lc-quiesce-0002');

    const quiescing = operator.call(ipcRequest('lc-q2-quiesce', 'quiesce', {}));
    await pollStatus(operator, (status) => status.lifecycle === 'QUIESCING', 'quiescing');

    const settled = await agent.call(
      ipcRequest(
        'lc-q2-settle',
        'markUnknownOutcome',
        unknownArgs(intentId, dispatched.recordVersion),
      ),
    );
    expectOutcomeUnknown(settled);
    expectOutcomeUnknown(await quiescing);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    // The settlement never reached the store: the record was still DISPATCHED,
    // so recovery must promote it - the outstanding work is recovered, not
    // forgotten, and never reported as if the settlement had landed.
    await expectUnknownOutcomeAtRestart(harness, intentId, 3);
  });

  test('a settlement committed mid-shutdown survives; the shutdown caller learns only unknown', async () => {
    const intentId = 'intent-lc-shutdown-settled-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'after-store-operation', action: 'markUnknownOutcome' },
    });
    await harness.worker.waitForReady();

    const agent = await connectAgent(harness);
    const operator = await connectOperator(harness);
    const dispatched = await prepareAndDispatch(agent, intentId, 'request-lc-shutdown-0001');

    const shuttingDown = operator.call(ipcRequest('lc-s1-shutdown', 'shutdown', {}));
    await pollStatus(operator, (status) => status.lifecycle === 'STOPPING', 'stopping');

    const settled = await agent.call(
      ipcRequest(
        'lc-s1-settle',
        'markUnknownOutcome',
        unknownArgs(intentId, dispatched.recordVersion),
      ),
    );
    expectOutcomeUnknown(settled);
    expectOutcomeUnknown(await shuttingDown);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    await expectUnknownOutcomeAtRestart(harness, intentId, 3);
  });

  test('a kill after close-store during a quiet shutdown leaves no half-state behind', async () => {
    const harness = spawnDaemonHost({ killAt: { kind: 'after-effect', effect: 'close-store' } });
    await harness.worker.waitForReady();

    const operator = await connectOperator(harness);
    const shuttingDown = operator.call(ipcRequest('lc-s2-shutdown', 'shutdown', {}));
    expectOutcomeUnknown(await shuttingDown);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    // Nothing was ever dispatched; the store was closed mid-teardown. A fresh
    // coordinator starts cleanly on the same database.
    const restarted = await restartCoordinator(harness);
    expect(restarted.status().lifecycle).toBe('READY');
    expect(restarted.status().outstandingCount).toBe(0);
    await expectIntegrityClean(restarted);
  });
});

describe('crash with the mutation budget saturated', () => {
  test('the 129th mutation is refused before the crash, and a restart starts with a fresh counter', async () => {
    const harness = spawnDaemonHost({
      hold: { kind: 'after-store-operation', action: 'prepareIntent' },
    });
    await harness.worker.waitForReady();

    // The per-connection pending-frame cap is 16, so 128 in-flight mutations
    // need 16 connections at 8 calls each, leaving room for a status frame and
    // the refused call on each connection.
    const connections = await Promise.all(Array.from({ length: 16 }, () => connectAgent(harness)));
    const pending: ReturnType<(typeof connections)[number]['call']>[] = [];
    for (let index = 0; index < 128; index += 1) {
      const connection = connections[Math.floor(index / 8)];
      if (connection === undefined) {
        throw new Error('connection bookkeeping is wrong');
      }
      const intentId = `intent-lc-budget-${String(index).padStart(4, '0')}`;
      pending.push(
        connection.call(
          ipcRequest(`lc-budget-${String(index)}`, 'prepareIntent', {
            candidate: candidate(intentId),
          }),
        ),
      );
    }

    // Each connection handles its frames in order and status does not wait on
    // the FIFO, so once every status answers, all 128 mutations have been
    // admitted (one slot each) and none has settled. Only then is the 129th
    // guaranteed to be refused rather than admitted and parked.
    const statuses = await Promise.all(
      connections.map((connection, index) =>
        callSuccess(connection, ipcRequest(`lc-budget-status-${String(index)}`, 'status', {})),
      ),
    );
    for (const status of statuses) {
      expect(status).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });
    }

    const first = connections[0];
    if (first === undefined) {
      throw new Error('the overload connection is missing');
    }
    const refused = await first.call(
      ipcRequest('lc-budget-refused', 'prepareIntent', {
        candidate: candidate('intent-lc-budget-refused'),
      }),
    );
    expect(refused.ok).toBe(true);
    if (refused.ok) {
      const envelope = refused.value;
      if ('outcome' in envelope) {
        throw new Error('an overload refusal must not arrive as UNKNOWN');
      }
      expect(envelope.result.ok).toBe(false);
      if (!envelope.result.ok) {
        expect(envelope.result.error.code).toBe('E_DAEMON_OVERLOADED');
        expect(envelope.result.error.details['retryable']).toBe('false');
      }
    }

    // The HOLD announcement proves the first prepare committed before the kill;
    // without waiting for it, the crash could land before anything was on disk.
    await waitForAnnouncement(harness.worker, 'HOLD');
    harness.worker.kill();
    for (const call of pending) {
      expectOutcomeUnknown(await call);
    }
    expectAbruptExit(await harness.worker.waitForExit());

    // Exactly one operation ever committed: whichever was admitted first and
    // parked at the hold gate. Admission order across 16 connections is not
    // deterministic, so sweep all 128 ids instead of assuming the first-fired
    // call won. The other 127 never reached the store and must not be replayed
    // as if they had succeeded.
    const restarted = await restartCoordinator(harness);
    const integrity = await restarted.operator.inspectIntegrity();
    expect(integrity.ok).toBe(true);
    if (integrity.ok) {
      expect(integrity.value.intentCount).toBe(1);
    }
    const present: string[] = [];
    for (let index = 0; index < 128; index += 1) {
      const intentId = `intent-lc-budget-${String(index).padStart(4, '0')}`;
      const read = await restarted.agent.getIntent({ intentId });
      if (read.ok) {
        expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
        present.push(intentId);
      } else {
        expect(read.error.code).toBe('E_LEDGER_NOT_FOUND');
      }
    }
    expect(present).toHaveLength(1);
    await expectIntegrityClean(restarted);

    // A fresh counter: 129 mutations in a row succeed through the restarted
    // daemon's real dispatcher; no slot leaked from the crashed process.
    const fresh = await connectAgent(harness);
    for (let index = 0; index < 129; index += 1) {
      await callSuccess(
        fresh,
        ipcRequest(`lc-fresh-${String(index)}`, 'prepareIntent', {
          candidate: candidate(`intent-lc-fresh-${String(index).padStart(4, '0')}`),
        }),
      );
    }
  });
});

describe('crash mid-reacquisition', () => {
  test('a kill after attempt-2 bind never leaks listeners, and restart recovers the dispatch', async () => {
    const intentId = 'intent-lc-reacquire-0001';
    const harness = spawnDaemonHost({
      scheduler: 'real',
      heartbeatIntervalMs: 100,
      killAt: { kind: 'after-effect', effect: 'bind-listeners', attempt: 2 },
    });
    await harness.worker.waitForReady();

    const agent = await connectAgent(harness);
    const operator = await connectOperator(harness);
    await prepareAndDispatch(agent, intentId, 'request-lc-reacquire-0001');

    // A competitor takes over the lease with a clock beyond the crashed
    // owner's TTL; the worker's next heartbeat notices and degrades.
    const competitor = openLedgerStore(
      {
        databasePath: harness.space.databasePath,
        ownership: {
          ownerId: 'competitor-owner',
          ttlMs: 15_000,
          heartbeatIntervalMs: 5_000,
          nowMs: () => Date.now() + 120_000,
        },
      },
      CREATED_AT,
    );
    if (!competitor.ok) {
      throw new Error(`competitor could not open: ${competitor.error.code}`);
    }
    const competitorStore: LedgerStore = competitor.value;
    let competitorClosed = false;

    try {
      await pollStatus(operator, (status) => status.health === 'DEGRADED', 'degraded');

      // Release the competitor before reacquisition, so attempt 2 can take the
      // lease back; the coordinator stays DEGRADED until the explicit reacquire.
      await competitorStore.close();
      competitorClosed = true;

      const reacquiring = operator.call(ipcRequest('lc-reacquire-1', 'reacquire', {}));
      expectOutcomeUnknown(await reacquiring);
      expectAbruptExit(await harness.worker.waitForExit());
      expectReadyOnly(harness);
    } finally {
      if (!competitorClosed) {
        await competitorStore.close();
      }
    }

    // Attempt-2's listeners were live at OS level but the attempt never
    // completed: nothing is left serving once the process is gone.
    const agentEndpoint = endpointFor(harness.instance, harness.space.runtimeDir, 'agent');
    const operatorEndpoint = endpointFor(harness.instance, harness.space.runtimeDir, 'operator');
    if (process.platform === 'win32') {
      expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('absent');
    } else {
      expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('stale');
    }

    const restarted = await restartCoordinator(harness);
    expect(restarted.status().lifecycle).toBe('READY');
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      // The dispatch was never settled; recovery promotes it exactly once.
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(3);
    }
    expect(restarted.status().outstandingCount).toBe(0);
    expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('live');
    expect(await probeUntilConclusive(operatorEndpoint, PROBE_OPTIONS)).toBe('live');
    await expectIntegrityClean(restarted);
  });
});
