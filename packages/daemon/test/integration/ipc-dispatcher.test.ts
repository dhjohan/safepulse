/**
 * Real-ledger, real-socket acceptance for the E3.4 IPC dispatcher.
 *
 * The listeners bound by the coordinator are wired to its one coordinator-scoped
 * dispatcher, so every frame here crosses the real dispatch path: handshake,
 * parse, budget accounting, mutation admission, and invocation of the real
 * facade against the real ledger. Synchronization is event-based (the manual
 * effect gate, decoded frames, and the manual IPC timer scheduler); no
 * assertion depends on wall-clock time.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  DAEMON_IPC_LIMITS,
  type DaemonIpcErrorEnvelope,
  type DaemonIpcResponse,
  type DaemonResult,
} from '@safepulse/daemon';
import {
  connectDaemonIpcClient,
  DaemonIpcFrameDecoder,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
  resolveDaemonIpcEndpoint,
  type DaemonIpcClient,
  type DaemonIpcEndpoint,
  type DaemonIpcTimerScheduler,
} from '@safepulse/daemon/node-ipc';

import { buildIntent, createDaemonFixture, ISO, type DaemonFixture } from '../support/fixture.js';

const fixtures: DaemonFixture[] = [];
const runDirs: string[] = [];
const clients: DaemonIpcClient[] = [];
const rawSockets: Socket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const socket of rawSockets.splice(0)) {
    socket.destroy();
  }
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup();
  }
  for (const directory of runDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function newRunDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-dispatcher-'));
  runDirs.push(directory);
  return directory;
}

interface FixtureContext {
  readonly fixture: DaemonFixture;
  readonly instance: string;
  readonly runDir: string;
  readonly agentCredential: Uint8Array;
  readonly operatorCredential: Uint8Array;
}

function makeFixture(
  overrides: { readonly scheduler?: DaemonIpcTimerScheduler } = {},
): FixtureContext {
  const runDir = newRunDir();
  const instance = `dispatcher-${randomBytes(4).toString('hex')}`;
  const agentCredential = generateDaemonIpcCredential();
  const operatorCredential = generateDaemonIpcCredential();
  const fixture = createDaemonFixture({
    ipc: {
      instance,
      runtimeDir: runDir,
      credentials: { agent: agentCredential, operator: operatorCredential },
      ...(overrides.scheduler === undefined ? {} : { scheduler: overrides.scheduler }),
    },
  });
  fixtures.push(fixture);
  return { fixture, instance, runDir, agentCredential, operatorCredential };
}

function resolveEndpoint(
  instance: string,
  runDir: string,
  role: 'agent' | 'operator',
): DaemonIpcEndpoint {
  const resolved = resolveDaemonIpcEndpoint({ instance, role, runtimeDir: runDir });
  if (!resolved.ok) {
    throw new Error(`endpoint resolution failed: ${resolved.error.code}`);
  }
  return resolved.value;
}

async function connectClient(
  endpoint: DaemonIpcEndpoint,
  credential: Uint8Array,
  options: { readonly responseTimeoutMs?: number } = {},
): Promise<DaemonIpcClient> {
  const result = await connectDaemonIpcClient({
    path: endpoint.path,
    credential,
    responseTimeoutMs: options.responseTimeoutMs ?? 30_000,
  });
  if (!result.ok) {
    throw new Error(`client connect failed: ${result.error.code}`);
  }
  clients.push(result.value);
  return result.value;
}

function expectSuccess(response: DaemonIpcResponse): unknown {
  if ('outcome' in response) {
    throw new Error('expected a success response, received UNKNOWN');
  }
  if (!response.result.ok) {
    throw new Error(`expected success, received ${response.result.error.code}`);
  }
  return response.result.value;
}

/** Awaits the transport result and unwraps the envelope's success value. */
async function callValue<T>(call: Promise<DaemonResult<DaemonIpcResponse>>): Promise<T> {
  const result = await call;
  if (!result.ok) {
    throw new Error(`transport call failed: ${result.error.code}`);
  }
  return expectSuccess(result.value) as T;
}

/** Awaits the transport result and unwraps the envelope's failure error. */
async function callError(
  call: Promise<DaemonResult<DaemonIpcResponse>>,
): Promise<DaemonIpcErrorEnvelope> {
  const result = await call;
  if (!result.ok) {
    return result.error;
  }
  return expectFailure(result.value);
}

function expectFailure(response: DaemonIpcResponse): DaemonIpcErrorEnvelope {
  if ('outcome' in response) {
    throw new Error('expected a failure response, received UNKNOWN');
  }
  if (response.result.ok) {
    throw new Error('expected a failure response, received success');
  }
  return response.result.error;
}

interface RawConnection {
  readonly socket: Socket;
  readonly frames: unknown[];
  readonly closed: Promise<void>;
  waitForFrame(): Promise<unknown>;
}

async function rawConnect(path: string): Promise<RawConnection> {
  const socket = createConnection(path);
  rawSockets.push(socket);
  const decoder = new DaemonIpcFrameDecoder();
  const frames: unknown[] = [];
  const waiters: ((frame: unknown) => void)[] = [];
  let consumed = 0;
  const closed = new Promise<void>((resolveClosed) => {
    socket.once('close', () => {
      resolveClosed();
    });
  });
  socket.on('data', (chunk: Buffer) => {
    const decoded = decoder.push(chunk);
    if (!decoded.ok) {
      return;
    }
    for (const frame of decoded.value) {
      frames.push(frame);
      const waiter = waiters.shift();
      waiter?.(frame);
    }
  });
  socket.on('error', () => undefined);
  await new Promise<void>((resolveConnect, rejectConnect) => {
    socket.once('connect', () => {
      resolveConnect();
    });
    socket.once('error', (error: Error) => {
      rejectConnect(error);
    });
  });
  return {
    socket,
    frames,
    closed,
    waitForFrame(): Promise<unknown> {
      const ready = frames[consumed];
      if (ready !== undefined) {
        consumed += 1;
        return Promise.resolve(ready);
      }
      return new Promise<unknown>((resolveFrame) => {
        waiters.push((frame) => {
          consumed += 1;
          resolveFrame(frame);
        });
      });
    },
  };
}

function sendRaw(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

async function handshake(raw: RawConnection, credential: Uint8Array): Promise<void> {
  sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
  await flush();
}

async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

/** A manual clock standing in for the IPC deadline scheduler. */
class ManualIpcTimerScheduler implements DaemonIpcTimerScheduler {
  readonly #timers: { callback: () => void; delayMs: number; handle: number }[] = [];
  #nextHandle = 1;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#timers.push({ callback, delayMs, handle });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    const index = this.#timers.findIndex((timer) => timer.handle === handle);
    if (index >= 0) {
      this.#timers.splice(index, 1);
    }
  }

  get activeDelays(): number[] {
    return this.#timers.map((timer) => timer.delayMs);
  }

  fireAll(): void {
    for (const timer of this.#timers.splice(0)) {
      timer.callback();
    }
  }
}
async function startedFixture(
  overrides: { readonly scheduler?: DaemonIpcTimerScheduler } = {},
): Promise<FixtureContext> {
  const context = makeFixture(overrides);
  const started = await context.fixture.coordinator.start();
  if (!started.ok) {
    throw new Error(`fixture could not start: ${started.error.code}`);
  }
  if (started.value.lifecycle !== 'READY') {
    throw new Error('fixture did not reach READY');
  }
  return context;
}

function request(id: string, operation: string, args: unknown): Record<string, unknown> {
  return { v: 1, id, operation, args };
}

describe('IPC dispatcher end-to-end mutation flow', () => {
  test('agent prepares and dispatches, operator reads the result back', async () => {
    const { fixture, instance, runDir, agentCredential, operatorCredential } =
      await startedFixture();
    const agent = await connectClient(resolveEndpoint(instance, runDir, 'agent'), agentCredential);
    const operator = await connectClient(
      resolveEndpoint(instance, runDir, 'operator'),
      operatorCredential,
    );

    interface IntentView {
      readonly recordVersion: number;
      readonly record: { readonly state: string };
    }

    const prepared = await callValue<IntentView>(
      agent.call(
        request('e2e-prepare-1', 'prepareIntent', {
          candidate: buildIntent({ intentId: 'intent-ipc-e2e-0001' }),
        }),
      ),
    );
    expect(prepared.record.state).toBe('INTENT_PREPARED');

    const dispatched = await callValue<IntentView>(
      agent.call(
        request('e2e-dispatch-1', 'recordDispatchStart', {
          intentId: 'intent-ipc-e2e-0001',
          expectedRecordVersion: prepared.recordVersion,
          dispatchedAt: ISO.dispatched,
          requestId: 'request-dispatch-ipc-e2e-0001',
        }),
      ),
    );
    expect(dispatched.record.state).toBe('DISPATCHED');

    const read = await callValue<IntentView>(
      operator.call(request('e2e-read-1', 'getIntent', { intentId: 'intent-ipc-e2e-0001' })),
    );
    expect(read.record.state).toBe('DISPATCHED');

    const claims = await callValue<unknown[]>(
      operator.call(request('e2e-claims-1', 'listClaims', { intentId: 'intent-ipc-e2e-0001' })),
    );
    expect(claims).toHaveLength(1);

    const status = await callValue<{ lifecycle: string; health: string }>(
      agent.call(request('e2e-status-1', 'status', {})),
    );
    expect(status).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });

    expect(fixture.coordinator.status().outstandingCount).toBe(1);
  });
});

describe('IPC dispatcher authority boundaries', () => {
  test('cross-role and host-only operations are refused and the session stays usable', async () => {
    const { fixture, instance, runDir, agentCredential, operatorCredential } =
      await startedFixture();
    const agent = await connectClient(resolveEndpoint(instance, runDir, 'agent'), agentCredential);
    const operator = await connectClient(
      resolveEndpoint(instance, runDir, 'operator'),
      operatorCredential,
    );

    const refused: {
      readonly role: DaemonIpcClient;
      readonly id: string;
      readonly operation: string;
      readonly args: unknown;
    }[] = [
      { role: agent, id: 'xrole-agent-quiesce-1', operation: 'quiesce', args: {} },
      { role: agent, id: 'xrole-agent-shutdown-1', operation: 'shutdown', args: {} },
      { role: agent, id: 'xrole-agent-start-1', operation: 'start', args: {} },
      { role: agent, id: 'xrole-agent-close-1', operation: 'close', args: {} },
      {
        role: operator,
        id: 'xrole-operator-prepare-1',
        operation: 'prepareIntent',
        args: { candidate: buildIntent({ intentId: 'intent-ipc-xrole-0001' }) },
      },
      { role: operator, id: 'xrole-operator-mark-1', operation: 'markUnknownOutcome', args: {} },
      { role: operator, id: 'xrole-operator-start-1', operation: 'start', args: {} },
      { role: operator, id: 'xrole-operator-close-1', operation: 'close', args: {} },
    ];
    for (const { role, id, operation, args } of refused) {
      const error = await callError(role.call(request(id, operation, args)));
      expect(error.code).toBe('E_DAEMON_OPERATION_NOT_FOUND');
    }

    // Nothing was admitted: the refused prepareIntent created no intent.
    const read = await fixture.operator.getIntent({ intentId: 'intent-ipc-xrole-0001' });
    expect(read.ok).toBe(false);
    expect(fixture.coordinator.status().lifecycle).toBe('READY');

    // Both sessions still answer afterwards: a refusal is a per-request result,
    // never a session failure.
    expect(
      await callValue(agent.call(request('xrole-agent-status-1', 'status', {}))),
    ).toMatchObject({
      lifecycle: 'READY',
    });
    expect(
      await callValue(operator.call(request('xrole-operator-status-1', 'status', {}))),
    ).toMatchObject({ lifecycle: 'READY' });
  });
});

describe('IPC dispatcher protocol session failures', () => {
  test('a malformed frame yields one bounded protocol frame and closes the session', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const raw = await rawConnect(endpoint.path);
    await handshake(raw, agentCredential);

    sendRaw(
      raw.socket,
      request('proto-bad-1', 'prepareIntent', {
        candidate: { intentId: 'intent-ipc-proto-0001' },
      }),
    );

    const frame = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(frame['id']).toBe('proto-bad-1');
    const failure = frame['result'] as { ok: boolean; error: { code: string } };
    expect(failure.ok).toBe(false);
    expect(failure.error.code).toBe('E_DAEMON_PROTOCOL');

    await raw.closed;
    await flush();
    // Exactly one frame was written before the close.
    expect(raw.frames).toHaveLength(1);

    // The refused candidate was never admitted to the ledger.
    const read = await fixture.operator.getIntent({ intentId: 'intent-ipc-proto-0001' });
    expect(read.ok).toBe(false);
  });

  test('an ordinary refusal does not close the session', async () => {
    const { instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');
    const raw = await rawConnect(endpoint.path);
    await handshake(raw, agentCredential);

    sendRaw(raw.socket, request('proto-ok-1', 'quiesce', {}));
    const refusal = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(refusal['id']).toBe('proto-ok-1');
    const refusalResult = refusal['result'] as { ok: boolean; error: { code: string } };
    expect(refusalResult.ok).toBe(false);
    expect(refusalResult.error.code).toBe('E_DAEMON_OPERATION_NOT_FOUND');

    sendRaw(raw.socket, request('proto-ok-2', 'status', {}));
    const statusFrame = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(statusFrame['id']).toBe('proto-ok-2');
    const statusResult = statusFrame['result'] as {
      ok: boolean;
      value: { lifecycle: string; health: string };
    };
    expect(statusResult.ok).toBe(true);
    expect(statusResult.value).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });
  });
});

describe('IPC dispatcher operation deadline', () => {
  test('a deadline expiry answers UNKNOWN without cancelling or releasing the slot', async () => {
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
      request('deadline-prepare-1', 'prepareIntent', {
        candidate: buildIntent({ intentId: 'intent-ipc-deadline-0001' }),
      }),
    );
    await hold.hit;
    await flush();

    // The operation holds one slot against the manual deadline timer.
    expect(scheduler.activeDelays).toEqual([DAEMON_IPC_LIMITS.maxOperationDurationMs]);

    scheduler.fireAll();
    const frame = (await raw.waitForFrame()) as Record<string, unknown>;
    expect(frame['id']).toBe('deadline-prepare-1');
    expect(frame['outcome']).toBe('UNKNOWN');
    const unknownError = frame['error'] as { code: string; agentActions: string[] };
    expect(unknownError.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    expect(unknownError.agentActions).toEqual([]);

    // The operation was not cancelled: releasing the gate lets it land.
    hold.release();
    await flush(50);
    const landed = await fixture.operator.getIntent({ intentId: 'intent-ipc-deadline-0001' });
    expect(landed.ok).toBe(true);
    if (landed.ok) {
      expect(landed.value.record.state).toBe('INTENT_PREPARED');
    }

    // No second frame was written for the timed-out request.
    expect(raw.frames).toHaveLength(1);

    // The slot was released when the operation settled: the next mutation is admitted.
    const agent = await connectClient(endpoint, agentCredential);
    const heartbeat = await callValue<{ lifecycle: string }>(
      agent.call(request('deadline-heartbeat-1', 'heartbeat', {})),
    );
    expect(heartbeat.lifecycle).toBe('READY');
  });
});

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`expected an item at index ${String(index)}`);
  }
  return item;
}

describe('IPC dispatcher mutation budget', () => {
  test('128 unresolved mutations saturate the pair of listeners; the 129th is refused', async () => {
    const { fixture, instance, runDir, agentCredential, operatorCredential } =
      await startedFixture();
    const agentEndpoint = resolveEndpoint(instance, runDir, 'agent');
    const operatorEndpoint = resolveEndpoint(instance, runDir, 'operator');

    const agentClients: DaemonIpcClient[] = [];
    const operatorClients: DaemonIpcClient[] = [];
    for (let index = 0; index < 8; index += 1) {
      agentClients.push(await connectClient(agentEndpoint, agentCredential));
      operatorClients.push(await connectClient(operatorEndpoint, operatorCredential));
    }
    const everyClient = [...agentClients, ...operatorClients];

    // Hold the first prepareIntent at its store boundary so the coordinator
    // FIFO stalls and every dispatched mutation below stays unresolved.
    const hold = fixture.gate.holdNext(
      (point) => point.kind === 'before-store-operation' && point.action === 'prepareIntent',
    );
    const pending: Promise<DaemonResult<DaemonIpcResponse>>[] = [];
    pending.push(
      at(agentClients, 0).call(
        request('ov-hold-1', 'prepareIntent', {
          candidate: buildIntent({ intentId: 'intent-ipc-ov-0001' }),
        }),
      ),
    );
    await hold.hit;

    // Fill the remaining 127 slots: client 0 gets 7 more (8 total), the other
    // seven agent clients 8 each, and the eight operator clients 8 each.
    for (let n = 2; n <= 8; n += 1) {
      pending.push(at(agentClients, 0).call(request(`ov-a0-${String(n)}`, 'heartbeat', {})));
    }
    for (let c = 1; c < agentClients.length; c += 1) {
      for (let n = 1; n <= 8; n += 1) {
        pending.push(
          at(agentClients, c).call(request(`ov-a${String(c)}-${String(n)}`, 'heartbeat', {})),
        );
      }
    }
    for (let c = 0; c < operatorClients.length; c += 1) {
      for (let n = 1; n <= 8; n += 1) {
        pending.push(
          at(operatorClients, c).call(request(`ov-o${String(c)}-${String(n)}`, 'heartbeat', {})),
        );
      }
    }
    expect(pending).toHaveLength(DAEMON_IPC_LIMITS.queuedMutations);

    // Each connection handles its frames in order, and status does not wait on
    // the FIFO, so once every status answers, all 128 mutations have been
    // admitted by the dispatcher (one slot each) and none has settled.
    const statuses = await Promise.all(
      everyClient.map((client, index) =>
        callValue<{ lifecycle: string; health: string }>(
          client.call(request(`ov-status-${String(index)}`, 'status', {})),
        ),
      ),
    );
    for (const status of statuses) {
      expect(status).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });
    }

    // The 129th mutation is refused before invocation, on both roles, and it
    // never authorizes a retry.
    const refusedAgent = await callError(
      at(agentClients, 0).call(request('ov-extra-agent-1', 'heartbeat', {})),
    );
    expect(refusedAgent.code).toBe('E_DAEMON_OVERLOADED');
    expect(refusedAgent.details).toEqual({ retryable: 'false' });
    expect(refusedAgent.agentActions).toEqual([]);
    const refusedOperator = await callError(
      at(operatorClients, 0).call(request('ov-extra-operator-1', 'heartbeat', {})),
    );
    expect(refusedOperator.code).toBe('E_DAEMON_OVERLOADED');
    expect(refusedOperator.details).toEqual({ retryable: 'false' });
    expect(refusedOperator.agentActions).toEqual([]);

    // Safe reads are not slot-limited even at saturation.
    const duringSaturation = await callValue<{ lifecycle: string }>(
      at(agentClients, 1).call(request('ov-status-during-1', 'status', {})),
    );
    expect(duringSaturation.lifecycle).toBe('READY');

    hold.release();

    const settled = await Promise.all(pending);
    for (const result of settled) {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expectSuccess(result.value);
      }
    }
    const landed = await fixture.operator.getIntent({ intentId: 'intent-ipc-ov-0001' });
    expect(landed.ok).toBe(true);

    // Every slot released when its operation settled; the next mutation is admitted.
    const afterRelease = await callValue<{ lifecycle: string }>(
      at(agentClients, 0).call(request('ov-final-heartbeat-1', 'heartbeat', {})),
    );
    expect(afterRelease.lifecycle).toBe('READY');
  });
});

describe('IPC dispatcher across reacquisition', () => {
  test('the reacquired listener set serves a fresh client on the same endpoint', async () => {
    const { fixture, instance, runDir, agentCredential } = await startedFixture();
    const endpoint = resolveEndpoint(instance, runDir, 'agent');

    const first = await connectClient(endpoint, agentCredential);
    const before = await callValue<{ lifecycle: string; health: string }>(
      first.call(request('rebind-status-1', 'status', {})),
    );
    expect(before).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });

    // Force ownership loss, then reacquire in-process.
    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
    await fixture.releaseCompetitors();
    const reacquired = await fixture.operator.reacquire();
    expect(reacquired.ok).toBe(true);

    // The old listener set is gone with its connections.
    for (let turn = 0; turn < 50 && !first.closed; turn += 1) {
      await new Promise<void>((resolveTurn) => {
        setImmediate(resolveTurn);
      });
    }
    expect(first.closed).toBe(true);

    // The replacement set is bound at the same endpoint and dispatches through
    // the same coordinator-scoped dispatcher.
    const fresh = await connectClient(endpoint, agentCredential);
    const status = await callValue<{ lifecycle: string; health: string }>(
      fresh.call(request('rebind-status-2', 'status', {})),
    );
    expect(status).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });

    const prepared = await callValue<{ record: { state: string } }>(
      fresh.call(
        request('rebind-prepare-1', 'prepareIntent', {
          candidate: buildIntent({ intentId: 'intent-ipc-rebind-0001' }),
        }),
      ),
    );
    expect(prepared.record.state).toBe('INTENT_PREPARED');
  });
});
