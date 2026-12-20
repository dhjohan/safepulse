/**
 * Deterministic race matrix through the IPC dispatcher (E4.3).
 *
 * E3.4 proved the individual deadline, latch, and overload paths; E4.1/E4.2
 * proved real-process crash windows. This suite pins the interleavings of
 * those mechanisms against each other: settlement vs the operation deadline,
 * client timeout vs late settlement, the protocol latch vs frames already
 * queued behind it, shutdown vs admitted-unsettled work, overload-boundary
 * exactness, and connection drop vs slot release.
 *
 * Synchronization comes only from the manual IPC timer scheduler, the effect
 * gate's `holdNext`, and event-driven waits; no assertion depends on wall-clock
 * time. Every fired deadline is an explicit decision in the test, never a
 * background timer. Wall-clock-bounded polling, where it appears, polls real
 * state and never asserts on timing.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { DAEMON_IPC_LIMITS } from '@safepulse/daemon';
import type { DaemonIpcClient } from '@safepulse/daemon/node-ipc';

import { buildIntent, ISO } from '../support/fixture.js';
import {
  at,
  callError,
  callValue,
  cleanupIpcTestArtifacts,
  connectClient,
  flush,
  handshake,
  rawConnect,
  request,
  resolveEndpoint,
  sendRaw,
  startedFixture,
} from '../support/ipc-raw.js';
import { ManualIpcTimerScheduler } from '../support/manual-ipc-timers.js';

afterEach(cleanupIpcTestArtifacts);

/** Bounded poll for a lifecycle state; throws if it is not reached in time. */
async function waitForLifecycle(
  getStatus: () => { readonly lifecycle: string },
  expected: string,
  maxTurns = 5_000,
): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (getStatus().lifecycle === expected) {
      return;
    }
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
  throw new Error(`lifecycle did not reach ${expected} within ${String(maxTurns)} turns`);
}

/** Connects `count` agent clients to one endpoint, in order. */
async function connectAgents(
  endpoint: ReturnType<typeof resolveEndpoint>,
  credential: Uint8Array,
  count: number,
): Promise<DaemonIpcClient[]> {
  const clients: DaemonIpcClient[] = [];
  for (let index = 0; index < count; index += 1) {
    clients.push(await connectClient(endpoint, credential));
  }
  return clients;
}

/** A valid INTENT_PREPARED candidate for the given intent id. */
function candidate(intentId: string): ReturnType<typeof buildIntent> {
  return buildIntent({ intentId });
}

describe('settlement vs the operation deadline', () => {
  test('settlement wins and clears the deadline timer; the answer is the success envelope, never UNKNOWN', async () => {
    const scheduler = new ManualIpcTimerScheduler();
    const { fixture, instance, runDir, agentCredential } = await startedFixture({ scheduler });
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const raw = await rawConnect(endpoint.path);
    await handshake(raw, agentCredential);
    // The handshake deadline was cleared by the accepted credential.
    expect(scheduler.activeDelays).toHaveLength(0);

    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    sendRaw(
      raw.socket,
      request('race-settle-prepare-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-settle-0001'),
      }),
    );
    await hold.hit;
    await flush();

    // The admitted operation holds one slot against the manual deadline timer.
    expect(scheduler.activeDelays).toEqual([DAEMON_IPC_LIMITS.maxOperationDurationMs]);

    // Settlement-first ordering: release the gate and let the operation settle.
    // The deadline is never fired, so the dispatcher must clear its timer when
    // the operation settles - the observable that a leaked deadline would fail.
    hold.release();
    await flush(50);
    expect(scheduler.activeDelays).toHaveLength(0);

    const frame = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(frame['id']).toBe('race-settle-prepare-1');
    // A settled operation answers with the success envelope, never UNKNOWN.
    expect(frame['outcome']).toBeUndefined();
    const result = frame['result'] as {
      ok: boolean;
      value?: { record?: { state?: string } };
    };
    expect(result.ok).toBe(true);
    expect(result.value?.record?.state).toBe('INTENT_PREPARED');
    expect(raw.frames).toHaveLength(1);

    const landed = await fixture.operator.getIntent({ intentId: 'intent-ipc-race-settle-0001' });
    expect(landed.ok).toBe(true);
  });
});

describe('deadline expiry and slot conservation', () => {
  test('a deadline expiry does not release the slot even at full occupancy', async () => {
    const scheduler = new ManualIpcTimerScheduler();
    const { fixture, instance, runDir, agentCredential } = await startedFixture({ scheduler });
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const connections = await connectAgents(endpoint, agentCredential, 16);

    // Hold the first mutation at its store boundary so the coordinator FIFO
    // stalls and every dispatched mutation below stays unresolved.
    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const held = at(connections, 0).call(
      request('race-deadline-hold-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-deadline-0000'),
      }),
    );
    await hold.hit;
    await flush();
    expect(scheduler.activeDelays).toEqual([DAEMON_IPC_LIMITS.maxOperationDurationMs]);

    // Fire the held operation's deadline: it answers UNKNOWN, but UNKNOWN is not
    // permission - the operation is not cancelled and its slot is not released.
    scheduler.fireAll();
    const unknownResult = await held;
    expect(unknownResult.ok).toBe(true);
    if (unknownResult.ok) {
      expect(unknownResult.value).toMatchObject({ outcome: 'UNKNOWN' });
    }

    // Fill the remaining 127 slots with heartbeats queued behind the held op.
    const pending: ReturnType<(typeof connections)[number]['call']>[] = [];
    let heartbeat = 0;
    for (let connection = 0; connection < connections.length; connection += 1) {
      const perConnection = connection === 0 ? 7 : 8;
      for (let n = 0; n < perConnection; n += 1) {
        pending.push(
          at(connections, connection).call(
            request(`race-deadline-hb-${String(heartbeat)}`, 'heartbeat', {}),
          ),
        );
        heartbeat += 1;
      }
    }
    expect(pending).toHaveLength(127);

    // Each connection handles its frames in order and status does not wait on the
    // FIFO, so once every status answers, all 128 mutations have been admitted and
    // none has settled.
    const statuses = await Promise.all(
      connections.map((client, index) =>
        callValue<{ lifecycle: string; health: string }>(
          client.call(request(`race-deadline-status-${String(index)}`, 'status', {})),
        ),
      ),
    );
    for (const status of statuses) {
      expect(status).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });
    }

    // The 129th mutation is still refused: the deadline released nothing.
    const refused = await callError(
      at(connections, 0).call(request('race-deadline-refused-1', 'heartbeat', {})),
    );
    expect(refused.code).toBe('E_DAEMON_OVERLOADED');
    expect(refused.details).toEqual({ retryable: 'false' });
    expect(refused.agentActions).toEqual([]);

    // Release the held operation; everything settles and admission resumes.
    hold.release();
    const settled = await Promise.all(pending);
    for (const result of settled) {
      expect(result.ok).toBe(true);
    }
    const afterRelease = await callValue<{ lifecycle: string }>(
      at(connections, 0).call(request('race-deadline-after-1', 'heartbeat', {})),
    );
    expect(afterRelease.lifecycle).toBe('READY');
  });
});

describe('client timeout vs late settlement', () => {
  test('a client timeout resolves UNKNOWN without cancelling the write; the connection stays usable', async () => {
    const dispatcherScheduler = new ManualIpcTimerScheduler();
    const clientScheduler = new ManualIpcTimerScheduler();
    const { fixture, instance, runDir, agentCredential } = await startedFixture({
      scheduler: dispatcherScheduler,
    });
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const agent = await connectClient(endpoint, agentCredential, { scheduler: clientScheduler });

    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const call = agent.call(
      request('race-client-timeout-prepare-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-client-timeout-0001'),
      }),
    );
    await hold.hit;
    await flush();

    // Fire the CLIENT's response timeout, not the server's operation deadline.
    clientScheduler.fireAll();
    const timedOut = await call;
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    }

    // The timeout did not cancel the write: release the gate and let it land.
    hold.release();
    await flush(50);
    const landed = await fixture.operator.getIntent({
      intentId: 'intent-ipc-race-client-timeout-0001',
    });
    expect(landed.ok).toBe(true);
    if (landed.ok) {
      expect(landed.value.record.state).toBe('INTENT_PREPARED');
    }

    // The late settlement frame reaches a client that already gave up; the single
    // correlation id is honored, so the connection stays usable.
    const status = await callValue<{ lifecycle: string }>(
      agent.call(request('race-client-timeout-status-1', 'status', {})),
    );
    expect(status.lifecycle).toBe('READY');
  });
});

describe('a held mutation vs the coordinator linearization queue', () => {
  test('a mutation held at a store gate serializes ahead of lease-loss detection', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const agent = await connectClient(endpoint, agentCredential);

    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const mutation = agent.call(
      request('race-rebind-mutation-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-rebind-0001'),
      }),
    );
    await hold.hit;

    // A competitor takes the lease. The heartbeat that would notice is enqueued
    // behind the held mutation in the coordinator's single linearization queue, so
    // the loss is NOT detected while the mutation is held. (This is why a rebind
    // cannot be initiated around a live in-flight IPC mutation: the rebind's own
    // teardown effects queue behind it too.)
    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('HEALTHY');

    // Releasing the mutation lets the queued heartbeat run; it then notices the loss.
    hold.release();
    const mutationResult = await mutation;
    expect(mutationResult.ok).toBe(true);
    await flush(50);
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
  });
});

describe('the protocol latch vs already-queued frames', () => {
  test('a malformed frame latches the session; a valid frame queued behind it is never dispatched', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const raw = await rawConnect(endpoint.path);
    await handshake(raw, agentCredential);

    // Write a malformed frame and a valid mutation frame in a single burst.
    const malformed = request('race-latch-bad-1', 'prepareIntent', {
      candidate: { intentId: 'intent-ipc-race-latch-bad' },
    });
    const valid = request('race-latch-valid-1', 'prepareIntent', {
      candidate: candidate('intent-ipc-race-latch-valid'),
    });
    raw.socket.write(`${JSON.stringify(malformed)}\n${JSON.stringify(valid)}\n`);

    // Exactly one bounded protocol frame, then the session closes.
    const frame = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(frame['id']).toBe('race-latch-bad-1');
    const failure = frame['result'] as { ok: boolean; error: { code: string } };
    expect(failure.ok).toBe(false);
    expect(failure.error.code).toBe('E_DAEMON_PROTOCOL');

    await raw.closed;
    await flush();
    // Exactly one frame was written before the close.
    expect(raw.frames).toHaveLength(1);

    // The valid frame queued behind the latch was never dispatched: no gate hit and
    // no record. A latched session never reaches the dispatcher again.
    const prepareHits = fixture.gate.hits.filter(
      (hit) => hit.kind === 'before-store-operation' && hit.action === 'prepareIntent',
    );
    expect(prepareHits).toHaveLength(0);
    const read = await fixture.operator.getIntent({ intentId: 'intent-ipc-race-latch-valid' });
    expect(read.ok).toBe(false);
  });
});

describe('shutdown vs admitted-unsettled work', () => {
  test('shutdown waits for an admitted mutation instead of dropping it, then reaches STOPPED', async () => {
    const { fixture, instance, runDir, agentCredential, operatorCredential } =
      await startedFixture();
    const agent = await connectClient(resolveEndpoint(instance, runDir, 'agent'), agentCredential);
    const operator = await connectClient(
      resolveEndpoint(instance, runDir, 'operator'),
      operatorCredential,
    );

    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const mutation = agent.call(
      request('race-shutdown-mutation-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-shutdown-0001'),
      }),
    );
    await hold.hit;

    // Issue the shutdown while the mutation is admitted but unsettled. The
    // shutdown's drain is queued behind the mutation in the coordinator FIFO, so
    // it cannot even transition yet: the lifecycle must still read READY.
    let shutdownSettled = false;
    const shutdown = operator.call(request('race-shutdown-1', 'shutdown', {})).then((result) => {
      shutdownSettled = true;
      return result;
    });
    await flush(50);
    expect(fixture.coordinator.status().lifecycle).toBe('READY');
    expect(shutdownSettled).toBe(false);

    // Release the mutation: it lands, then the drain completes and STOPPED follows.
    // Over IPC the shutdown's own response can never be delivered: the teardown
    // that STOPPED requires destroys this very session before the frame can be
    // written. The client observes disconnect, and the lifecycle is the witness.
    hold.release();
    const mutationResult = await mutation;
    expect(mutationResult.ok).toBe(true);
    const shutdownResult = await shutdown;
    expect(shutdownSettled).toBe(true);
    expect(shutdownResult.ok).toBe(false);
    if (!shutdownResult.ok) {
      expect(shutdownResult.error.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    }
    await waitForLifecycle(() => fixture.coordinator.status(), 'STOPPED');
  });

  test('shutdown with a bounded timeout fails while a dispatch is outstanding, then reaches STOPPED', async () => {
    const { fixture, instance, runDir, agentCredential, operatorCredential } =
      await startedFixture();
    const agent = await connectClient(resolveEndpoint(instance, runDir, 'agent'), agentCredential);
    const operator = await connectClient(
      resolveEndpoint(instance, runDir, 'operator'),
      operatorCredential,
    );

    // Prepare and dispatch an intent, creating an outstanding entry the drain must
    // resolve. The dispatch is never settled, so the drain cannot complete.
    const prepared = await callValue<{ recordVersion: number }>(
      agent.call(
        request('race-drain-prepare-1', 'prepareIntent', {
          candidate: candidate('intent-ipc-race-drain-0001'),
        }),
      ),
    );
    const dispatched = await callValue<{ recordVersion: number }>(
      agent.call(
        request('race-drain-dispatch-1', 'recordDispatchStart', {
          intentId: 'intent-ipc-race-drain-0001',
          expectedRecordVersion: prepared.recordVersion,
          dispatchedAt: ISO.dispatched,
          requestId: 'request-race-drain-0001',
        }),
      ),
    );

    // A bounded shutdown cannot complete while the dispatch is outstanding.
    const bounded = await callError(
      operator.call(request('race-drain-shutdown-1', 'shutdown', { timeoutMs: 50 })),
    );
    expect(bounded.code).toBe('E_DAEMON_DISPATCHES_OUTSTANDING');
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    // Settling the dispatch drains the outstanding work; the drain completion carries
    // the model to STOPPED on its own (a second shutdown call would be refused:
    // shutdown in STOPPING is not admitted). Per the contract, the settlement that
    // drains the final entry waits for the already-initiated teardown, which destroys
    // this session before the response frame can be written — so the caller observes
    // a disconnect, never a result envelope. The settlement itself still lands; STOPPED
    // would be unreachable while the dispatch were outstanding.
    const settled = await agent.call(
      request('race-drain-settle-1', 'markUnknownOutcome', {
        intentId: 'intent-ipc-race-drain-0001',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.unknown,
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    }

    await waitForLifecycle(() => fixture.coordinator.status(), 'STOPPED');
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });
});

describe('overload-boundary exactness', () => {
  test('an overload refusal never reaches the facade', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const connections = await connectAgents(endpoint, agentCredential, 16);

    // Hold the first heartbeat at its store boundary and fill the budget with
    // heartbeats, so no prepareIntent ever reaches the gate.
    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'heartbeat',
    );
    const held = at(connections, 0).call(request('race-overload-hold-1', 'heartbeat', {}));
    await hold.hit;

    const pending: ReturnType<(typeof connections)[number]['call']>[] = [held];
    let heartbeat = 0;
    for (let connection = 0; connection < connections.length; connection += 1) {
      const perConnection = connection === 0 ? 7 : 8;
      for (let n = 0; n < perConnection; n += 1) {
        pending.push(
          at(connections, connection).call(
            request(`race-overload-hb-${String(heartbeat)}`, 'heartbeat', {}),
          ),
        );
        heartbeat += 1;
      }
    }
    expect(pending).toHaveLength(128);

    const statuses = await Promise.all(
      connections.map((client, index) =>
        callValue<{ lifecycle: string }>(
          client.call(request(`race-overload-status-${String(index)}`, 'status', {})),
        ),
      ),
    );
    for (const status of statuses) {
      expect(status).toMatchObject({ lifecycle: 'READY' });
    }

    // The 129th mutation is a prepareIntent; it is refused before invocation.
    const refusedIntent = 'intent-ipc-race-overload-refused';
    const refused = await callError(
      at(connections, 0).call(
        request('race-overload-refused-1', 'prepareIntent', {
          candidate: candidate(refusedIntent),
        }),
      ),
    );
    expect(refused.code).toBe('E_DAEMON_OVERLOADED');
    expect(refused.details).toEqual({ retryable: 'false' });
    expect(refused.agentActions).toEqual([]);

    // Release the held slot; every admitted mutation settles in FIFO order.
    hold.release();
    const settled = await Promise.all(pending);
    for (const result of settled) {
      expect(result.ok).toBe(true);
    }

    // The refused intent never reached the facade: not in the ledger, no gate hit.
    // (Checked after the drain: an in-process read would queue behind the 128-slot
    // backlog and starve the very assertion this test exists to make.)
    const read = await fixture.operator.getIntent({ intentId: refusedIntent });
    expect(read.ok).toBe(false);
    const prepareHits = fixture.gate.hits.filter(
      (hit) => hit.kind === 'before-store-operation' && hit.action === 'prepareIntent',
    );
    expect(prepareHits).toHaveLength(0);
  });
});

describe('connection drop vs slot release', () => {
  test('a dropped connection does not release the mutation slot', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const connections = await connectAgents(endpoint, agentCredential, 16);

    // Hold a mutation on connection 0, then drop that connection.
    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const dropped = at(connections, 0).call(
      request('race-drop-hold-1', 'prepareIntent', {
        candidate: candidate('intent-ipc-race-drop-0000'),
      }),
    );
    await hold.hit;
    await flush();
    await at(connections, 0).close();
    const droppedResult = await dropped;
    // The dropped caller learns nothing; the slot it holds is server-side.
    expect(droppedResult.ok).toBe(false);
    if (!droppedResult.ok) {
      expect(droppedResult.error.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    }
    await flush(50);

    // The dropped connection's mutation still holds its slot. Fill the remaining 127.
    const pending: ReturnType<(typeof connections)[number]['call']>[] = [];
    for (let index = 0; index < 127; index += 1) {
      const connection = 1 + Math.floor(index / 9);
      pending.push(
        at(connections, connection).call(request(`race-drop-hb-${String(index)}`, 'heartbeat', {})),
      );
    }
    expect(pending).toHaveLength(127);

    const liveConnections = connections.slice(1);
    const statuses = await Promise.all(
      liveConnections.map((client, index) =>
        callValue<{ lifecycle: string }>(
          client.call(request(`race-drop-status-${String(index)}`, 'status', {})),
        ),
      ),
    );
    for (const status of statuses) {
      expect(status).toMatchObject({ lifecycle: 'READY' });
    }

    // The dropped connection's mutation still holds a slot: the next new mutation is
    // refused. A drop is not a settlement.
    const refused = await callError(
      at(connections, 1).call(request('race-drop-refused-1', 'heartbeat', {})),
    );
    expect(refused.code).toBe('E_DAEMON_OVERLOADED');

    // Release the dropped operation; it still settles and releases its slot.
    hold.release();
    await flush(50);
    const settled = await Promise.all(pending);
    for (const result of settled) {
      expect(result.ok).toBe(true);
    }
    const landed = await fixture.operator.getIntent({ intentId: 'intent-ipc-race-drop-0000' });
    expect(landed.ok).toBe(true);

    const afterRelease = await callValue<{ lifecycle: string }>(
      at(connections, 1).call(request('race-drop-after-1', 'heartbeat', {})),
    );
    expect(afterRelease.lifecycle).toBe('READY');
  });
});
