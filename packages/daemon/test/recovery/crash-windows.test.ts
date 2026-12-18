/**
 * Daemon crash windows, observed through real IPC.
 *
 * These are the unacknowledged windows: a real `prepareIntent` /
 * `recordDispatchStart` / settlement that commits to the ledger while the
 * daemon dies before the response frame is written. The client - a real IPC
 * client in this process - can only observe the connection closing, so it
 * must never learn a success it did not receive. After the crash, a fresh
 * coordinator opened on the same database is the only witness that counts.
 *
 * The kill itself is delivered inside the coordinator, at the gate point that
 * sits between the ledger commit and the response write
 * (`after-store-operation`). Before-store-operation kills cover the
 * crash-before-commit window, and an `after-effect: bind-listeners` kill covers
 * "the endpoint was live but the daemon never reached READY".
 *
 * Assertion discipline, mirroring the ledger crash suite:
 *
 * 1. The client call must resolve without a success envelope; it is expected
 *    to resolve with the transport-level `E_DAEMON_OUTCOME_UNKNOWN`.
 * 2. The worker must have died abruptly (signal, or non-zero exit on Windows).
 * 3. The database, not the client, decides what happened: recovery through a
 *    fresh coordinator must promote exactly the records that were committed
 *    but never acknowledged, and nothing else.
 * 4. Settlement of a recovered intent is refused through the restarted daemon;
 *    a crash never manufactures a path to closing out work nobody observed.
 */

import { afterEach, describe, expect, test } from 'vitest';

import {
  callSuccess,
  candidate,
  cleanupDaemonHosts,
  connectAgent,
  DISPATCHED_AT,
  endpointFor,
  expectAbruptExit,
  expectIntegrityClean,
  expectOutcomeUnknown,
  expectReadyOnly,
  ipcRequest,
  type LedgerIntentValue,
  PROBE_OPTIONS,
  restartCoordinator,
  spawnDaemonHost,
  UNKNOWN_AT,
} from './support/daemon-host-fixture.js';
import { probeDaemonIpcEndpoint } from '@safepulse/daemon/node-ipc';

afterEach(cleanupDaemonHosts);

describe('daemon crash windows (unacknowledged)', () => {
  test('a committed prepare whose acknowledgement never reached the client is promoted by restart recovery', async () => {
    const intentId = 'intent-crash-prepare-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'after-store-operation', action: 'prepareIntent' },
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const result = await client.call(
      ipcRequest('crash-prepare-1', 'prepareIntent', { candidate: candidate(intentId) }),
    );
    expectOutcomeUnknown(result);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      // Recovery promotes the never-acknowledged prepare; nothing the crashed
      // daemon wrote is lost, and nothing it never confirmed is hidden.
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(2);
    }
    await expectIntegrityClean(restarted);
  });

  test('a committed dispatch whose acknowledgement never reached the client is promoted by restart recovery', async () => {
    const intentId = 'intent-crash-dispatch-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'after-store-operation', action: 'recordDispatchStart' },
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const prepared = (await callSuccess(
      client,
      ipcRequest('crash-dispatch-prepare-1', 'prepareIntent', { candidate: candidate(intentId) }),
    )) as LedgerIntentValue;

    const dispatched = await client.call(
      ipcRequest('crash-dispatch-1', 'recordDispatchStart', {
        intentId,
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt: DISPATCHED_AT,
        requestId: 'request-crash-dispatch-0001',
      }),
    );
    expectOutcomeUnknown(dispatched);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(3);
    }
    // Recovery already settled the promoted record; the restarted daemon holds
    // no outstanding dispatch for it, so a settlement is refused at admission
    // rather than applied against a stale expectation. The pre-crash version
    // can never be silently accepted.
    const staleSettlement = await restarted.agent.markUnknownOutcome({
      intentId,
      expectedRecordVersion: prepared.recordVersion + 1,
      occurredAt: UNKNOWN_AT,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(staleSettlement.ok).toBe(false);
    if (!staleSettlement.ok) {
      expect(staleSettlement.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    await expectIntegrityClean(restarted);
  });

  test('a committed settlement whose acknowledgement never reached the client is not re-promoted or double-settled', async () => {
    const intentId = 'intent-crash-settle-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'after-store-operation', action: 'markUnknownOutcome' },
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const prepared = (await callSuccess(
      client,
      ipcRequest('crash-settle-prepare-1', 'prepareIntent', { candidate: candidate(intentId) }),
    )) as LedgerIntentValue;

    const dispatched = (await callSuccess(
      client,
      ipcRequest('crash-settle-dispatch-1', 'recordDispatchStart', {
        intentId,
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt: DISPATCHED_AT,
        requestId: 'request-crash-settle-0001',
      }),
    )) as LedgerIntentValue;

    const settled = await client.call(
      ipcRequest('crash-settle-1', 'markUnknownOutcome', {
        intentId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: UNKNOWN_AT,
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    expectOutcomeUnknown(settled);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      // The settlement committed before the crash: recovery must not promote
      // the record again or bump its version.
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(3);
    }
    expect(restarted.status().outstandingCount).toBe(0);
    const refused = await restarted.agent.markUnknownOutcome({
      intentId,
      expectedRecordVersion: 3,
      occurredAt: UNKNOWN_AT,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    await expectIntegrityClean(restarted);
  });

  test('a crash before the store call leaves nothing behind and recovery finds nothing', async () => {
    const intentId = 'intent-crash-before-0001';
    const harness = spawnDaemonHost({
      killAt: { kind: 'before-store-operation', action: 'prepareIntent' },
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const result = await client.call(
      ipcRequest('crash-before-1', 'prepareIntent', { candidate: candidate(intentId) }),
    );
    expectOutcomeUnknown(result);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.code).toBe('E_LEDGER_NOT_FOUND');
    }
    await expectIntegrityClean(restarted);
  });

  test('a crash after the bind but before READY leaves a stale endpoint the restart must replace', async () => {
    const harness = spawnDaemonHost({ killAt: { kind: 'after-effect', effect: 'bind-listeners' } });
    const exit = await harness.worker.waitForExit();

    expectAbruptExit(exit);
    // The worker must not have announced anything: READY comes only after the
    // bind completes, and an ERROR announcement would mean the worker died of
    // a configuration fault instead of the injected kill.
    expect(harness.worker.events, 'a killed-during-bind worker announces nothing').toEqual([]);

    const endpoint = endpointFor(harness.instance, harness.space.runtimeDir, 'agent');
    const probe = await probeDaemonIpcEndpoint(endpoint, PROBE_OPTIONS);
    if (process.platform === 'win32') {
      // A dead process takes its pipe with it, so Windows offers no on-disk
      // proof that the bind happened before the kill - the gate point
      // (after-effect: bind-listeners) guarantees it by construction, and
      // `events` must be empty, but the observable here is only "restart can
      // bind and serve". The POSIX branch below asserts the bind itself.
      expect(probe).toBe('absent');
    } else {
      // The socket file outlives the process; only a conclusive ECONNREFUSED
      // may license the restart's removal of it.
      expect(probe).toBe('stale');
    }

    // The restart must not mistake the endpoint for a live daemon, and must
    // bind and serve on the same runtime directory.
    const restarted = await restartCoordinator(harness);
    expect(await probeDaemonIpcEndpoint(endpoint, PROBE_OPTIONS)).toBe('live');
    const status = restarted.status();
    expect(status.lifecycle).toBe('READY');
    await expectIntegrityClean(restarted);
  });
});
