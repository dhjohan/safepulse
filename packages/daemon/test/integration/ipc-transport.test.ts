/**
 * Real-socket transport acceptance for `@safepulse/daemon/node-ipc` (E3.2).
 *
 * The handler in this suite is an echo/gate seam only: no coordinator or
 * ledger is involved, because binder and dispatcher integration are E3.3 and
 * E3.4. Synchronization is event-based (decoded frames, socket close, gated
 * handler promises) and every timeout under test is driven through an
 * injected manual clock, so no assertion depends on wall-clock scheduling.
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import {
  createConnection,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import type { DaemonResult } from '@safepulse/daemon';
import {
  daemonFailure,
  daemonIpcSuccessResponse,
  type DaemonIpcResponse,
  type DaemonIpcRole,
} from '@safepulse/daemon';
import {
  DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION,
  connectDaemonIpcClient,
  createDaemonIpcListenerSet,
  daemonIpcEndpointIdentity,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
  probeDaemonIpcEndpointDetailed,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
  serveDaemonIpcConnection,
  writeDaemonIpcCredentialFile,
  loadDaemonIpcCredentialFiles,
  type DaemonIpcClient,
  type DaemonIpcConnectionSession,
  type DaemonIpcEndpoint,
  type DaemonIpcListenerSet,
  type DaemonIpcRequestHandler,
  type DaemonIpcTimerScheduler,
} from '@safepulse/daemon/node-ipc';
import { DaemonIpcFrameDecoder } from '@safepulse/daemon/node-ipc';

import { probeUntilConclusive } from '../support/probe-until.js';

const listenerSets: DaemonIpcListenerSet[] = [];
const clients: DaemonIpcClient[] = [];
const rawSockets: Socket[] = [];
const directories: string[] = [];
const rawServers: Server[] = [];

/**
 * Assertions on a probed endpoint must not inherit the production probe's
 * 250 ms connect bound: it exists to fail a pre-bind stale check fast, and on a
 * loaded CI runner it can expire before the kernel completes a perfectly good
 * connect, yielding 'inconclusive' instead of the expected verdict. The budget
 * below keeps the assertions deterministic without weakening what they prove.
 */
const PROBE_OPTIONS = { connectTimeoutMs: 5_000 } as const;

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const socket of rawSockets.splice(0)) {
    socket.destroy();
  }
  for (const set of listenerSets.splice(0)) {
    await set.close();
  }
  for (const server of rawServers.splice(0)) {
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  }
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function unwrap<T>(result: DaemonResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function errorCode<T>(result: DaemonResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

function responseErrorCode(response: DaemonIpcResponse): string {
  if ('outcome' in response) {
    return response.error.code;
  }
  return response.result.ok ? 'OK' : response.result.error.code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idOf(message: unknown): string {
  return isRecord(message) && typeof message['id'] === 'string' ? message['id'] : 'unknown';
}

class Gate {
  readonly promise: Promise<void>;
  #resolve: (() => void) | null = null;

  constructor() {
    this.promise = new Promise<void>((resolveGate) => {
      this.#resolve = resolveGate;
    });
  }

  release(): void {
    this.#resolve?.();
  }
}

async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

interface TestIpcSetup {
  readonly instance: string;
  readonly runtimeDir: string;
  readonly agentCredential: Buffer;
  readonly operatorCredential: Buffer;
  readonly set: DaemonIpcListenerSet;
}

async function createTestListenerSet(
  handler: DaemonIpcRequestHandler,
  options: {
    readonly withOperator?: boolean;
    readonly maxConnectionsPerListener?: number;
  } = {},
): Promise<TestIpcSetup> {
  const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-'));
  directories.push(directory);
  const runtimeDir = join(directory, 'run');
  const instance = `test-${randomBytes(4).toString('hex')}`;
  const agentCredential = generateDaemonIpcCredential();
  const operatorCredential = generateDaemonIpcCredential();
  const set = unwrap(
    createDaemonIpcListenerSet({
      instance,
      runtimeDir,
      credentials:
        options.withOperator === false
          ? { agent: agentCredential }
          : { agent: agentCredential, operator: operatorCredential },
      handler,
      maxConnectionsPerListener: options.maxConnectionsPerListener ?? 16,
    }),
  );
  listenerSets.push(set);
  const listenResult = await set.listen();
  expect(listenResult.ok).toBe(true);
  return { instance, runtimeDir, agentCredential, operatorCredential, set };
}

function echoHandler(
  counter?: { readonly calls: number[] },
  overrides?: (message: unknown) => Promise<DaemonIpcResponse> | null,
): DaemonIpcRequestHandler {
  return async (message: unknown, role: DaemonIpcRole): Promise<DaemonIpcResponse> => {
    counter?.calls.push(1);
    const override = overrides?.(message);
    if (override !== null && override !== undefined) {
      return override;
    }
    return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
  };
}

async function connectClient(
  path: string,
  credential: Uint8Array,
  options: {
    readonly responseTimeoutMs?: number;
    readonly scheduler?: DaemonIpcTimerScheduler;
  } = {},
): Promise<DaemonResult<DaemonIpcClient>> {
  const result = await connectDaemonIpcClient({
    path,
    credential,
    responseTimeoutMs: options.responseTimeoutMs ?? 5_000,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
  });
  if (result.ok) {
    clients.push(result.value);
  }
  return result;
}

/** A manual clock standing in for timers, so timeouts never depend on wall clock. */
class ManualScheduler implements DaemonIpcTimerScheduler {
  readonly #timers: {
    readonly callback: () => void;
    readonly delayMs: number;
    readonly handle: number;
  }[] = [];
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

  get scheduledCount(): number {
    return this.#timers.length;
  }

  fireAll(): void {
    for (const timer of this.#timers.splice(0)) {
      timer.callback();
    }
  }
}

function endpointPath(endpoint: DaemonIpcEndpoint | undefined): string {
  if (endpoint === undefined) {
    throw new Error('expected a bound endpoint');
  }
  return endpoint.path;
}

function requestMessage(id: string): Record<string, unknown> {
  return {
    v: 1,
    id,
    operation: 'getIntent',
    args: { intentId: 'intent-ipc-0001' },
  };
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

describe('IPC transport round-trip', () => {
  test('agent and operator clients reach their own listener with the listener role', async () => {
    const setup = await createTestListenerSet(echoHandler());
    const [agentEndpoint, operatorEndpoint] = setup.set.endpoints;
    expect(agentEndpoint?.role).toBe('agent');
    expect(operatorEndpoint?.role).toBe('operator');

    const agent = unwrap(await connectClient(endpointPath(agentEndpoint), setup.agentCredential));
    const agentResponse = unwrap(await agent.call(requestMessage('request-agent-01')));
    expect(responseErrorCode(agentResponse)).toBe('OK');
    if ('result' in agentResponse && agentResponse.result.ok) {
      const value = agentResponse.result.value as { role: string };
      expect(value.role).toBe('agent');
    }

    const operator = unwrap(
      await connectClient(endpointPath(operatorEndpoint), setup.operatorCredential),
    );
    const operatorResponse = unwrap(await operator.call(requestMessage('request-oper-01')));
    expect(responseErrorCode(operatorResponse)).toBe('OK');
    if ('result' in operatorResponse && operatorResponse.result.ok) {
      const value = operatorResponse.result.value as { role: string };
      expect(value.role).toBe('operator');
    }
  });

  test('a wrong role credential is unauthorized and never reaches the handler', async () => {
    const counter = { calls: [] as number[] };
    const setup = await createTestListenerSet(echoHandler(counter));
    const agentEndpoint = setup.set.endpoints[0];
    const client = unwrap(
      await connectClient(endpointPath(agentEndpoint), setup.operatorCredential),
    );
    const result = await client.call(requestMessage('request-wrong-01'));
    expect(errorCode(result)).toBe('E_DAEMON_UNAUTHORIZED');
    // The handshake rejection latches the terminal state synchronously: the
    // client is already closed when the call settles, without waiting for the
    // socket's close event, and later calls keep the latched failure.
    expect(client.closed).toBe(true);
    const later = await client.call(requestMessage('request-wrong-02'));
    expect(errorCode(later)).toBe('E_DAEMON_UNAUTHORIZED');
    await flush();
    expect(counter.calls).toHaveLength(0);
  });

  test('credentials load from protected files before any listener exists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-files-'));
    directories.push(directory);
    const agentPath = join(directory, 'agent.credential');
    const operatorPath = join(directory, 'operator.credential');
    unwrap(await writeDaemonIpcCredentialFile(agentPath, generateDaemonIpcCredential()));
    unwrap(await writeDaemonIpcCredentialFile(operatorPath, generateDaemonIpcCredential()));
    const loaded = unwrap(await loadDaemonIpcCredentialFiles({ agentPath, operatorPath }));
    expect(loaded.agent).toHaveLength(32);
    expect(loaded.operator).toHaveLength(32);
  });

  test('without an operator credential no operator endpoint exists', async () => {
    const setup = await createTestListenerSet(echoHandler(), { withOperator: false });
    expect(setup.set.endpoints).toHaveLength(1);
    expect(setup.set.endpoints[0]?.role).toBe('agent');
    const operatorEndpoint = unwrap(
      resolveDaemonIpcEndpoint({
        instance: setup.instance,
        role: 'operator',
        runtimeDir: setup.runtimeDir,
      }),
    );
    expect(await probeUntilConclusive(operatorEndpoint, PROBE_OPTIONS)).toBe('absent');
  });
});

describe('IPC handshake and framing enforcement', () => {
  test('a request before handshake is a protocol failure and handler is not called', async () => {
    const counter = { calls: [] as number[] };
    const setup = await createTestListenerSet(echoHandler(counter));
    const raw = await rawConnect(endpointPath(setup.set.endpoints[0]));
    sendRaw(raw.socket, requestMessage('request-early-01'));
    const frame = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(frame.id).toBe('handshake');
    expect(responseErrorCode(frame)).toBe('E_DAEMON_PROTOCOL');
    await raw.closed;
    expect(counter.calls).toHaveLength(0);
  });

  test('a second credential frame mid-connection is rejected and the socket closes', async () => {
    const setup = await createTestListenerSet(echoHandler());
    const raw = await rawConnect(endpointPath(setup.set.endpoints[0]));
    sendRaw(raw.socket, {
      v: 1,
      credential: encodeDaemonIpcCredential(setup.agentCredential),
    });
    sendRaw(raw.socket, requestMessage('request-first-01'));
    const first = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(responseErrorCode(first)).toBe('OK');

    sendRaw(raw.socket, {
      v: 1,
      credential: encodeDaemonIpcCredential(setup.agentCredential),
    });
    const second = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(responseErrorCode(second)).toBe('E_DAEMON_PROTOCOL');
    await raw.closed;
  });

  test('malformed JSON and oversized frames close the connection with a protocol frame', async () => {
    const setup = await createTestListenerSet(echoHandler());
    const path = endpointPath(setup.set.endpoints[0]);

    const malformed = await rawConnect(path);
    sendRaw(malformed.socket, {
      v: 1,
      credential: encodeDaemonIpcCredential(setup.agentCredential),
    });
    malformed.socket.write('{not-json}\n');
    const malformedFrame = (await malformed.waitForFrame()) as DaemonIpcResponse;
    expect(responseErrorCode(malformedFrame)).toBe('E_DAEMON_PROTOCOL');
    await malformed.closed;

    const oversized = await rawConnect(path);
    sendRaw(oversized.socket, {
      v: 1,
      credential: encodeDaemonIpcCredential(setup.agentCredential),
    });
    oversized.socket.write(Buffer.alloc(300_000, 0x61));
    const oversizedFrame = (await oversized.waitForFrame()) as DaemonIpcResponse;
    expect(responseErrorCode(oversizedFrame)).toBe('E_DAEMON_PROTOCOL');
    await oversized.closed;
  });

  test('connections beyond the per-listener limit are destroyed without a frame', async () => {
    const counter = { calls: [] as number[] };
    const setup = await createTestListenerSet(echoHandler(counter), {
      maxConnectionsPerListener: 2,
    });
    const path = endpointPath(setup.set.endpoints[0]);
    const credential = encodeDaemonIpcCredential(setup.agentCredential);

    for (const id of ['request-limit-1', 'request-limit-2']) {
      const raw = await rawConnect(path);
      sendRaw(raw.socket, { v: 1, credential });
      sendRaw(raw.socket, requestMessage(id));
      const frame = (await raw.waitForFrame()) as DaemonIpcResponse;
      expect(responseErrorCode(frame)).toBe('OK');
    }
    expect(setup.set.activeConnectionCount('agent')).toBe(2);

    const third = await rawConnect(path);
    sendRaw(third.socket, { v: 1, credential });
    sendRaw(third.socket, requestMessage('request-limit-3'));
    await third.closed;
    expect(third.frames).toHaveLength(0);
    expect(counter.calls).toHaveLength(2);
  });

  test('a single-chunk frame flood never exceeds the per-connection budget', async () => {
    // Session-level so bufferedFrameCount is observable: the budget must
    // hold at decode time, whatever chunking the wire applies to one write.
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-flood-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const credential = generateDaemonIpcCredential();
    const counter = { calls: 0 };
    const gate = new Gate();
    let signalBudgetReached!: () => void;
    const budgetReached = new Promise<void>((resolve) => {
      signalBudgetReached = resolve;
    });
    let session: DaemonIpcConnectionSession | undefined;
    const server = createServer((socket: Socket) => {
      session = serveDaemonIpcConnection(socket, {
        role: 'agent',
        credential,
        handler: async (message: unknown, role: DaemonIpcRole) => {
          counter.calls += 1;
          if (counter.calls >= DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION) {
            signalBudgetReached();
          }
          await gate.promise;
          return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
        },
      });
    });
    rawServers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', (error: Error) => {
        rejectListen(error);
      });
      server.listen(endpoint.path, () => {
        resolveListen();
      });
    });
    const raw = await rawConnect(endpoint.path);
    sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    // Let the handshake fully settle so the flood arrives as its own chunk.
    await flush();
    expect(session).toBeDefined();
    expect(session?.authenticated).toBe(true);

    const budget = DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION;
    raw.socket.write(
      Buffer.concat(
        Array.from({ length: 40 }, (_, index) =>
          Buffer.from(
            `${JSON.stringify(requestMessage(`request-flood-${String(index).padStart(2, '0')}`))}\n`,
          ),
        ),
      ),
    );
    await budgetReached;
    await flush();
    // Exactly the budget was accepted and is executing; the excess waits in
    // the decoder remainder. An unbounded queue would show 40 here.
    expect(counter.calls).toBe(budget);
    expect(session?.bufferedFrameCount).toBe(budget);
    // No failure frame and no response yet: the gated handlers hold the budget.
    expect(raw.frames).toHaveLength(0);

    gate.release();
    const responses = (await Promise.all(
      Array.from({ length: 40 }, () => raw.waitForFrame()),
    )) as DaemonIpcResponse[];
    expect(responses).toHaveLength(40);
    const ids = responses.map((response) => response.id).sort();
    expect(ids).toEqual(
      Array.from(
        { length: 40 },
        (_, index) => `request-flood-${String(index).padStart(2, '0')}`,
      ).sort(),
    );
    for (const response of responses) {
      expect(responseErrorCode(response)).toBe('OK');
    }
    await flush();
    expect(session?.bufferedFrameCount).toBe(0);
  });

  test('bytes delivered while the budget is full are retained until capacity frees', async () => {
    const counter = { calls: 0 };
    const gate = new Gate();
    let signalBudgetReached: (() => void) | undefined;
    const budgetSignal = new Promise<void>((resolveBudget) => {
      signalBudgetReached = resolveBudget;
    });
    const handler: DaemonIpcRequestHandler = async (message: unknown, role: DaemonIpcRole) => {
      counter.calls += 1;
      if (counter.calls === DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION) {
        signalBudgetReached?.();
      }
      await gate.promise;
      return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
    };
    const setup = await createTestListenerSet(handler);
    const raw = await rawConnect(endpointPath(setup.set.endpoints[0]));
    sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(setup.agentCredential) });
    await flush();

    const firstChunk = Array.from(
      { length: DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION },
      (_, index) =>
        `${JSON.stringify(requestMessage(`request-capacity-${String(index).padStart(2, '0')}`))}\n`,
    ).join('');
    raw.socket.write(firstChunk);
    await budgetSignal;

    const overflow = `${JSON.stringify(requestMessage('request-capacity-16'))}\n`;
    raw.socket.write(overflow);
    await flush();
    // The overflowing frame is retained, not interpreted yet.
    expect(counter.calls).toBe(DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION);

    gate.release();
    const frames = (await Promise.all(
      Array.from({ length: DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION + 1 }, () =>
        raw.waitForFrame(),
      ),
    )) as DaemonIpcResponse[];
    expect(frames.map((frame) => frame.id)).toContain('request-capacity-16');
    expect(frames).toHaveLength(DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION + 1);
    expect(counter.calls).toBe(DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION + 1);
  });

  test('a second socket error does not escape the connection', async () => {
    // The error listener must stay installed for the socket's whole lifetime:
    // a listener registered with `once` would let the second error escape as an
    // uncaught exception. Emitting two synthetic errors reproduces that shape.
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-error-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const credential = generateDaemonIpcCredential();
    let serverSocket: Socket | undefined;
    const server = createServer((socket: Socket) => {
      serverSocket = socket;
      serveDaemonIpcConnection(socket, {
        role: 'agent',
        credential,
        handler: echoHandler(),
      });
    });
    rawServers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', (error: Error) => {
        rejectListen(error);
      });
      server.listen(endpoint.path, () => {
        resolveListen();
      });
    });
    const raw = await rawConnect(endpoint.path);
    sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(serverSocket).toBeDefined();
    expect(() => {
      serverSocket?.emit('error', new Error('injected-1'));
      serverSocket?.emit('error', new Error('injected-2'));
    }).not.toThrow();
  });

  test('a protocol failure latches the session: queued requests never start after it', async () => {
    const counter = { calls: [] as string[] };
    const gate = new Gate();
    const setup = await createTestListenerSet(async (message: unknown, role: DaemonIpcRole) => {
      const id = idOf(message);
      counter.calls.push(id);
      if (id === 'request-latch-01') {
        await gate.promise;
      }
      return daemonIpcSuccessResponse(id, { role, echo: message });
    });
    const raw = await rawConnect(endpointPath(setup.set.endpoints[0]));
    sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(setup.agentCredential) });
    await flush();

    // One chunk: a valid request whose handler is gated, a malformed request
    // that must fail the connection, and another valid request queued behind
    // the failure.
    raw.socket.write(
      Buffer.concat([
        Buffer.from(`${JSON.stringify(requestMessage('request-latch-01'))}\n`),
        Buffer.from(`${JSON.stringify({ v: 1, id: 'request-latch-02', credential: 'nope' })}\n`),
        Buffer.from(`${JSON.stringify(requestMessage('request-latch-03'))}\n`),
      ]),
    );
    const failure = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(failure.id).toBe('request-latch-02');
    expect(responseErrorCode(failure)).toBe('E_DAEMON_PROTOCOL');
    await raw.closed;

    // The request behind the failure was already decoded and queued when the
    // failure latched the session, but it never started.
    expect(counter.calls).toEqual(['request-latch-01']);
    gate.release();
    await flush();
    expect(counter.calls).toEqual(['request-latch-01']);
  });

  test('an idle connection is failed by the handshake timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-hstmo-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const counter = { calls: [] as number[] };
    const scheduler = new ManualScheduler();
    const set = unwrap(
      createDaemonIpcListenerSet({
        instance,
        runtimeDir,
        credentials: { agent: generateDaemonIpcCredential() },
        handler: echoHandler(counter),
        scheduler,
      }),
    );
    listenerSets.push(set);
    expect((await set.listen()).ok).toBe(true);
    const raw = await rawConnect(endpointPath(set.endpoints[0]));
    await flush();
    // The connection scheduled exactly its handshake deadline.
    expect(scheduler.scheduledCount).toBe(1);
    scheduler.fireAll();
    const frame = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(frame.id).toBe('handshake');
    expect(responseErrorCode(frame)).toBe('E_DAEMON_PROTOCOL');
    await raw.closed;
    expect(counter.calls).toHaveLength(0);
  });

  test('a completed handshake clears the timeout timer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-hsclr-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const agentCredential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const set = unwrap(
      createDaemonIpcListenerSet({
        instance,
        runtimeDir,
        credentials: { agent: agentCredential },
        handler: echoHandler(),
        scheduler,
      }),
    );
    listenerSets.push(set);
    expect((await set.listen()).ok).toBe(true);
    const raw = await rawConnect(endpointPath(set.endpoints[0]));
    await flush();
    expect(scheduler.scheduledCount).toBe(1);
    sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(agentCredential) });
    await flush();
    // Authentication cleared the deadline; firing an empty clock changes nothing.
    expect(scheduler.scheduledCount).toBe(0);
    scheduler.fireAll();
    await flush();
    sendRaw(raw.socket, requestMessage('request-hsclr-01'));
    const frame = (await raw.waitForFrame()) as DaemonIpcResponse;
    expect(responseErrorCode(frame)).toBe('OK');
  });

  test('an invalid handshake timeout is rejected at listener-set creation', () => {
    const result = createDaemonIpcListenerSet({
      instance: `test-${randomBytes(4).toString('hex')}`,
      runtimeDir: tmpdir(),
      credentials: { agent: generateDaemonIpcCredential() },
      handler: echoHandler(),
      handshakeTimeoutMs: 0,
    });
    expect(errorCode(result)).toBe('E_DAEMON_CONFIG');
    if (!result.ok) {
      expect(result.error.details['field']).toBe('handshakeTimeoutMs');
    }
  });

  test('non-positive or non-integer numeric options are rejected at creation', () => {
    for (const [field, value] of [
      ['maxConnectionsPerListener', 0],
      ['maxConnectionsPerListener', 2.5],
      ['maxFrameBytes', 0],
      ['maxPendingFramesPerConnection', -1],
      ['probeTimeoutMs', 0],
      ['failureFlushTimeoutMs', 0],
      ['failureFlushTimeoutMs', -1],
      ['responseFlushTimeoutMs', 0],
      ['responseFlushTimeoutMs', -1],
      ['responseFlushTimeoutMs', 2.5],
    ] as const) {
      const rejected = createDaemonIpcListenerSet({
        instance: `test-${randomBytes(4).toString('hex')}`,
        runtimeDir: tmpdir(),
        credentials: { agent: generateDaemonIpcCredential() },
        handler: echoHandler(),
        [field]: value,
      });
      expect(errorCode(rejected), `${field}=${String(value)}`).toBe('E_DAEMON_CONFIG');
      if (!rejected.ok) {
        expect(rejected.error.details['field']).toBe(field);
      }
    }
  });
});

describe('IPC client timeout and disconnect semantics', () => {
  test('pipelined calls complete out of order by correlation id', async () => {
    const gate = new Gate();
    const setup = await createTestListenerSet(async (message: unknown, role: DaemonIpcRole) => {
      if (idOf(message) === 'request-slow-01') {
        await gate.promise;
      }
      return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
    });
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );

    let slowSettled = false;
    const slow = client.call(requestMessage('request-slow-01')).then((result) => {
      slowSettled = true;
      return result;
    });
    const fast = unwrap(await client.call(requestMessage('request-fast-01')));
    expect(responseErrorCode(fast)).toBe('OK');
    await flush();
    expect(slowSettled).toBe(false);

    gate.release();
    const slowResult = unwrap(await slow);
    expect(responseErrorCode(slowResult)).toBe('OK');
  });

  test('a response timeout is outcome unknown, does not cancel the handler, and late frames are ignored', async () => {
    const gate = new Gate();
    let handlerCompleted = false;
    const setup = await createTestListenerSet(async (message: unknown, role: DaemonIpcRole) => {
      if (idOf(message) === 'request-gated-01') {
        await gate.promise;
        handlerCompleted = true;
      }
      return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
    });
    const scheduler = new ManualScheduler();
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential, {
        responseTimeoutMs: 30_000,
        scheduler,
      }),
    );

    const timedOut = client.call(requestMessage('request-gated-01'));
    await flush();
    // Drive the deadline through the injected clock; no wall-clock wait and
    // no dependence on scheduler granularity.
    expect(scheduler.scheduledCount).toBe(1);
    scheduler.fireAll();
    expect(errorCode(await timedOut)).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    expect(handlerCompleted).toBe(false);

    gate.release();
    await flush();
    expect(handlerCompleted).toBe(true);

    const after = unwrap(await client.call(requestMessage('request-after-01')));
    expect(responseErrorCode(after)).toBe('OK');
    // The settled call left no timer behind.
    expect(scheduler.scheduledCount).toBe(0);
  });

  test('a timed-out correlation id can never be reused and its late response resolves nothing', async () => {
    const gate = new Gate();
    let handlerCompleted = false;
    const setup = await createTestListenerSet(async (message: unknown, role: DaemonIpcRole) => {
      if (idOf(message) === 'request-reuse-01') {
        await gate.promise;
        handlerCompleted = true;
      }
      return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
    });
    const scheduler = new ManualScheduler();
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential, {
        scheduler,
      }),
    );

    const first = client.call(requestMessage('request-reuse-01'));
    await flush();
    expect(scheduler.scheduledCount).toBe(1);
    scheduler.fireAll();
    expect(errorCode(await first)).toBe('E_DAEMON_OUTCOME_UNKNOWN');

    // The ID is now single-use: recycling it must be refused outright, so a
    // late response for the first call can never resolve a second call.
    const reuse = await client.call(requestMessage('request-reuse-01'));
    expect(errorCode(reuse)).toBe('E_DAEMON_PROTOCOL');

    gate.release();
    await flush();
    expect(handlerCompleted).toBe(true);

    // A fresh ID on the same connection is unaffected.
    const after = unwrap(await client.call(requestMessage('request-after-reuse-01')));
    expect(responseErrorCode(after)).toBe('OK');
  });

  test('retired correlation IDs are bounded without evicting live calls', async () => {
    const setup = await createTestListenerSet(echoHandler());
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );

    for (let index = 0; index <= 4096; index += 1) {
      const response = unwrap(
        await client.call(requestMessage(`request-bounded-${String(index)}`)),
      );
      expect(responseErrorCode(response)).toBe('OK');
    }

    // The oldest settled ID has fallen out of the 4096-entry bound, so it can
    // be used again. IDs still in flight are unaffected by this eviction path.
    const reused = unwrap(await client.call(requestMessage('request-bounded-0')));
    expect(responseErrorCode(reused)).toBe('OK');
  }, 10_000);

  test('a live call survives eviction of every settled id', async () => {
    const gate = new Gate();
    let gated = false;
    const setup = await createTestListenerSet(
      async (message: unknown, role: DaemonIpcRole): Promise<DaemonIpcResponse> => {
        if (!gated) {
          gated = true;
          await gate.promise;
        }
        return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
      },
    );
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );

    const live = client.call(requestMessage('request-live'));
    for (let index = 0; index <= 4096; index += 1) {
      const response = unwrap(
        await client.call(requestMessage(`request-bounded-${String(index)}`)),
      );
      expect(responseErrorCode(response)).toBe('OK');
    }
    gate.release();
    const response = unwrap(await live);
    expect(responseErrorCode(response)).toBe('OK');
  }, 10_000);

  test('disconnecting with a pending call resolves as outcome unknown', async () => {
    const gate = new Gate();
    const setup = await createTestListenerSet(async (message: unknown, role: DaemonIpcRole) => {
      await gate.promise;
      return daemonIpcSuccessResponse(idOf(message), { role, echo: message });
    });
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );
    const pending = client.call(requestMessage('request-pending-01'));
    await flush();
    await setup.set.close();
    const result = await pending;
    expect(errorCode(result)).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    gate.release();
    await flush();
  });

  test('a request with the reserved handshake id is refused before any write', async () => {
    const counter = { calls: [] as number[] };
    const setup = await createTestListenerSet(echoHandler(counter));
    const client = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );
    const refused = await client.call(requestMessage('handshake'));
    expect(errorCode(refused)).toBe('E_DAEMON_PROTOCOL');
    if (!refused.ok) {
      expect(refused.error.details['field']).toBe('id');
    }
    await flush();
    expect(counter.calls).toHaveLength(0);
    // The connection is still usable with an ordinary correlation id.
    const after = unwrap(await client.call(requestMessage('request-after-reserved-01')));
    expect(responseErrorCode(after)).toBe('OK');
  });

  test('fatal data errors mark the client closed synchronously with the specific failure', async () => {
    const cases: readonly (readonly [string, string, string])[] = [
      // Framing failure: the server desynchronizes the stream.
      ['framing', 'not-json\n', 'json'],
      // Response parsing failure: valid JSON, malformed envelope.
      ['response', '{"v":1,"id":"request-fatal-01","result":{"ok":true}}\n', 'result'],
    ];
    for (const [label, payload, field] of cases) {
      const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-fatal-'));
      directories.push(directory);
      const runtimeDir = join(directory, 'run');
      const instance = `test-${randomBytes(4).toString('hex')}`;
      const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      const server = createServer((socket: Socket) => {
        let newlines = 0;
        let sent = false;
        socket.on('data', (chunk: Buffer) => {
          if (sent) {
            return;
          }
          for (const byte of chunk) {
            if (byte === 0x0a) {
              newlines += 1;
            }
          }
          // Two completed frames arrive — the handshake and the request — so
          // the pending call is in flight when the fatal payload is sent.
          if (newlines >= 2) {
            sent = true;
            socket.write(payload);
          }
        });
      });
      rawServers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', (error: Error) => {
          rejectListen(error);
        });
        server.listen(endpoint.path, () => {
          resolveListen();
        });
      });
      const client = unwrap(await connectClient(endpoint.path, generateDaemonIpcCredential()));
      const pending = client.call(requestMessage('request-fatal-01'));
      const result = await pending;
      expect(errorCode(result), label).toBe('E_DAEMON_PROTOCOL');
      if (!result.ok) {
        expect(result.error.details['field'], label).toBe(field);
      }
      // The terminal state latches before the socket's close event: it is
      // already true when the pending call settles, and later calls observe it.
      expect(client.closed, label).toBe(true);
      const later = await client.call(requestMessage('request-after-fatal-01'));
      expect(errorCode(later), label).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    }
  });

  test('connecting to a nonexistent endpoint fails without leaking the path', async () => {
    const instance = `absent-${randomBytes(4).toString('hex')}`;
    const endpoint = unwrap(
      resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir: tmpdir() }),
    );
    const result = await connectDaemonIpcClient({
      path: endpoint.path,
      credential: generateDaemonIpcCredential(),
    });
    expect(errorCode(result)).toBe('E_DAEMON_PROTOCOL');
    if (!result.ok) {
      expect(JSON.stringify(result.error)).not.toContain(instance);
    }
  });
});

describe('IPC listener lifecycle', () => {
  test('a live operator endpoint refuses the bind and rolls back the agent listener', async () => {
    // Build a set on a fresh instance whose operator endpoint is pre-bound.
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-bind-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const operatorEndpoint = unwrap(
      resolveDaemonIpcEndpoint({ instance, role: 'operator', runtimeDir }),
    );
    const agentEndpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const prebound = createServer();
    rawServers.push(prebound);
    await new Promise<void>((resolveListen, rejectListen) => {
      prebound.once('error', (error: Error) => {
        rejectListen(error);
      });
      prebound.listen(operatorEndpoint.path, () => {
        resolveListen();
      });
    });

    const set = unwrap(
      createDaemonIpcListenerSet({
        instance,
        runtimeDir,
        credentials: {
          agent: generateDaemonIpcCredential(),
          operator: generateDaemonIpcCredential(),
        },
        handler: echoHandler(),
      }),
    );
    listenerSets.push(set);
    const listenResult = await set.listen();
    expect(errorCode(listenResult)).toBe('E_DAEMON_ALREADY_RUNNING');
    expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test.skipIf(process.platform === 'win32')(
    'a stale POSIX socket file is replaced on bind',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-stale-'));
      directories.push(directory);
      const runtimeDir = join(directory, 'run');
      const instance = `test-${randomBytes(4).toString('hex')}`;
      const agentEndpoint = unwrap(
        resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }),
      );
      const { mkdir } = await import('node:fs/promises');
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      // A graceful server close (and even worker termination) unlinks its
      // socket file, so manufacture the stale state the way a killed daemon
      // leaves it: bind in a forked child and SIGKILL it before any cleanup
      // code can run.
      const { fork } = await import('node:child_process');
      const scriptPath = join(directory, 'bind-socket.mjs');
      await writeFile(
        scriptPath,
        `import net from 'node:net';
         const server = net.createServer();
         server.listen(${JSON.stringify(agentEndpoint.path)}, () => {
           process.send?.('listening');
         });`,
        'utf8',
      );
      const child = fork(scriptPath, [], { silent: true });
      await new Promise<void>((resolveListen, rejectListen) => {
        child.once('message', () => {
          resolveListen();
        });
        child.once('error', (error: Error) => {
          rejectListen(error);
        });
      });
      const exited = new Promise<void>((resolveExit) => {
        child.once('exit', () => {
          resolveExit();
        });
      });
      child.kill('SIGKILL');
      await exited;
      expect(existsSync(agentEndpoint.path)).toBe(true);
      expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('stale');

      const agentCredential = generateDaemonIpcCredential();
      const set = unwrap(
        createDaemonIpcListenerSet({
          instance,
          runtimeDir,
          credentials: { agent: agentCredential },
          handler: echoHandler(),
        }),
      );
      listenerSets.push(set);
      const listenResult = await set.listen();
      expect(listenResult.ok).toBe(true);
      const client = unwrap(await connectClient(agentEndpoint.path, agentCredential));
      const response = unwrap(await client.call(requestMessage('request-stale-01')));
      expect(responseErrorCode(response)).toBe('OK');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'the stale probe captures the identity of the socket file it classified',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-probeid-'));
      directories.push(directory);
      const runtimeDir = join(directory, 'run');
      const instance = `test-${randomBytes(4).toString('hex')}`;
      const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      const server = createServer();
      rawServers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', (error: Error) => {
          rejectListen(error);
        });
        server.listen(endpoint.path, () => {
          resolveListen();
        });
      });
      // A connect that refuses classifies the file stale even though a
      // server is bound; the captured identity must still describe the
      // socket file the probe observed before connecting.
      const dead = createServer();
      await new Promise<void>((resolveListen) => {
        dead.listen(0, '127.0.0.1', () => {
          resolveListen();
        });
      });
      const deadAddress = dead.address() as AddressInfo;
      await new Promise<void>((resolveClose) => {
        dead.close(() => {
          resolveClose();
        });
      });
      const probe = await probeDaemonIpcEndpointDetailed(endpoint, {
        connect: () => createConnection(deadAddress.port, '127.0.0.1'),
      });
      expect(probe.status).toBe('stale');
      expect(probe.identity).not.toBeNull();
      expect(probe.identity).toEqual(await daemonIpcEndpointIdentity(endpoint));
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a replacement appearing during the stale probe survives removal',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-interleave-'));
      directories.push(directory);
      const runtimeDir = join(directory, 'run');
      const instance = `test-${randomBytes(4).toString('hex')}`;
      const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      // A live socket file sits at the endpoint path.
      const server = createServer();
      rawServers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', (error: Error) => {
          rejectListen(error);
        });
        server.listen(endpoint.path, () => {
          resolveListen();
        });
      });
      // A dead TCP port gives the injected connect a conclusive refusal.
      const dead = createServer();
      await new Promise<void>((resolveListen) => {
        dead.listen(0, '127.0.0.1', () => {
          resolveListen();
        });
      });
      const deadAddress = dead.address() as AddressInfo;
      await new Promise<void>((resolveClose) => {
        dead.close(() => {
          resolveClose();
        });
      });

      const set = unwrap(
        createDaemonIpcListenerSet({
          instance,
          runtimeDir,
          credentials: { agent: generateDaemonIpcCredential() },
          handler: echoHandler(),
          probeConnect: (): Socket => {
            // Interleaving: after the probe's lstat captured the socket's
            // identity but before removal, another process replaces the path
            // with a plain file and takes the directory's write access away
            // so the follow-up bind must fail instead of taking the path.
            // The replacement is created while the socket file still exists
            // (distinct inodes are guaranteed) and renamed over the path;
            // unlink-then-create could reuse the inode and identity-match by
            // accident, which would let the removal delete the replacement.
            const replacementPath = join(directory, 'replacement');
            writeFileSync(replacementPath, 'replacement\n', 'utf8');
            renameSync(replacementPath, endpoint.path);
            chmodSync(runtimeDir, 0o500);
            return createConnection(deadAddress.port, '127.0.0.1');
          },
        }),
      );
      listenerSets.push(set);
      const listenResult = await set.listen();
      expect(errorCode(listenResult)).toBe('E_DAEMON_CONFIG');
      // The identity-checked removal refused the replacement; it survives.
      expect(await readFile(endpoint.path, 'utf8')).toBe('replacement\n');
      chmodSync(runtimeDir, 0o700);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'close removes only the socket file this process bound',
    async () => {
      const setup = await createTestListenerSet(echoHandler());
      const endpoint = setup.set.endpoints[0];
      if (endpoint === undefined) {
        throw new Error('expected an agent endpoint');
      }
      const identity = await daemonIpcEndpointIdentity(endpoint);
      expect(identity).not.toBeNull();
      // The replacement is created while the socket file still exists, so
      // the two provably have distinct inodes; an unlink-then-create
      // sequence could reuse the inode and identity-match by accident.
      const replacementPath = join(setup.runtimeDir, 'replacement');
      await writeFile(replacementPath, 'not-ours\n', 'utf8');
      await rename(replacementPath, endpoint.path);
      await setup.set.close();
      expect(await readFile(endpoint.path, 'utf8')).toBe('not-ours\n');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'close removes a normally bound socket file',
    async () => {
      const setup = await createTestListenerSet(echoHandler());
      const endpoint = setup.set.endpoints[0];
      if (endpoint === undefined) {
        throw new Error('expected an agent endpoint');
      }
      expect(existsSync(endpoint.path)).toBe(true);
      await setup.set.close();
      expect(existsSync(endpoint.path)).toBe(false);
    },
  );

  test('close reports a cleanup failure instead of success and stays retryable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-closefail-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    // The stash rename always fails and the first endpoint removal fails
    // once; on both platforms that forces the first close to report a
    // cleanup failure and the retry to confirm it.
    let removalAttempts = 0;
    const set = unwrap(
      createDaemonIpcListenerSet({
        instance,
        runtimeDir,
        credentials: { agent: generateDaemonIpcCredential() },
        handler: echoHandler(),
        cleanupOps: {
          rename: (): Promise<void> => Promise.reject(new Error('injected rename failure')),
          unlink: (path: string): Promise<void> => unlink(path),
          removeEndpointFile: (endpoint, identity) => {
            removalAttempts += 1;
            if (removalAttempts === 1) {
              return Promise.resolve(
                daemonFailure(
                  'E_DAEMON_CONFIG',
                  'injected cleanup failure',
                  { field: 'endpointCleanup' },
                  ['operator-action'],
                ),
              );
            }
            return removeDaemonIpcEndpointFile(endpoint, identity);
          },
        },
      }),
    );
    listenerSets.push(set);
    expect((await set.listen()).ok).toBe(true);

    const failed = await set.close();
    expect(errorCode(failed)).toBe('E_DAEMON_CONFIG');
    if (!failed.ok) {
      expect(failed.error.details['field']).toBe('endpointCleanup');
      expect(JSON.stringify(failed.error)).not.toContain(instance);
    }
    // While cleanup is unconfirmed the set is closing, not closed.
    expect(errorCode(await set.listen())).toBe('E_DAEMON_CONFIG');

    // The retry redoes only the failed steps and confirms the cleanup.
    expect((await set.close()).ok).toBe(true);
    expect(errorCode(await set.close())).toBe('OK');
  });

  test.skipIf(process.platform === 'win32')(
    'a failed replacement restore is reported and retried, never lost',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-restore-'));
      directories.push(directory);
      const runtimeDir = join(directory, 'run');
      const instance = `test-${randomBytes(4).toString('hex')}`;
      const endpoint = unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir }));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      let restoreFails = 1;
      const set = unwrap(
        createDaemonIpcListenerSet({
          instance,
          runtimeDir,
          credentials: { agent: generateDaemonIpcCredential() },
          handler: echoHandler(),
          cleanupOps: {
            rename: async (from: string, to: string): Promise<void> => {
              // The stash direction (endpoint path to candidate) works; the
              // restore direction fails exactly once.
              if (to === endpoint.path && restoreFails > 0) {
                restoreFails -= 1;
                throw new Error('injected restore failure');
              }
              await rename(from, to);
            },
            unlink: (path: string): Promise<void> => unlink(path),
            removeEndpointFile: (target, identity) => removeDaemonIpcEndpointFile(target, identity),
          },
        }),
      );
      listenerSets.push(set);
      expect((await set.listen()).ok).toBe(true);
      // Replace the socket file with a foreign file before closing. The
      // replacement is created while the socket file still exists, so the
      // two provably have distinct inodes; an unlink-then-create sequence
      // could reuse the inode and make the replacement identity-match by
      // accident, which would skip the stash and the injected failure.
      const replacementPath = join(runtimeDir, 'replacement');
      await writeFile(replacementPath, 'not-ours\n', 'utf8');
      await rename(replacementPath, endpoint.path);

      const failed = await set.close();
      expect(errorCode(failed)).toBe('E_DAEMON_CONFIG');

      // The replacement was stashed aside and its restore failed once; the
      // retry restores it instead of losing track of the file.
      expect((await set.close()).ok).toBe(true);
      expect(await readFile(endpoint.path, 'utf8')).toBe('not-ours\n');
    },
  );

  test('concurrent closes share one cleanup attempt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-singleflight-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    let cleanupCalls = 0;
    const set = unwrap(
      createDaemonIpcListenerSet({
        instance: `test-${randomBytes(4).toString('hex')}`,
        runtimeDir,
        credentials: { agent: generateDaemonIpcCredential() },
        handler: echoHandler(),
        cleanupOps: {
          // Counted: POSIX cleans via the stash rename, Windows via the
          // endpoint removal, so either way one attempt means one counted
          // call and a double cleanup would mean two.
          rename: async (from: string, to: string): Promise<void> => {
            cleanupCalls += 1;
            await rename(from, to);
          },
          unlink: (path: string): Promise<void> => unlink(path),
          removeEndpointFile: (endpoint, identity) => {
            cleanupCalls += 1;
            return removeDaemonIpcEndpointFile(endpoint, identity);
          },
        },
      }),
    );
    listenerSets.push(set);
    expect((await set.listen()).ok).toBe(true);
    const [first, second] = await Promise.all([set.close(), set.close()]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(cleanupCalls).toBe(1);
  });

  test('a bind rollback that cannot confirm cleanup keeps the original failure and notes it', async () => {
    // Agent binds, then a pre-bound operator endpoint forces rollback while
    // the injected cleanup fails; the caller must still see the original
    // ALREADY_RUNNING failure, now marked as having incomplete rollback.
    const directory = await mkdtemp(join(tmpdir(), 'safepulse-ipc-rollback-'));
    directories.push(directory);
    const runtimeDir = join(directory, 'run');
    const instance = `test-${randomBytes(4).toString('hex')}`;
    const operatorEndpoint = unwrap(
      resolveDaemonIpcEndpoint({ instance, role: 'operator', runtimeDir }),
    );
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const prebound = createServer();
    rawServers.push(prebound);
    await new Promise<void>((resolveListen, rejectListen) => {
      prebound.once('error', (error: Error) => {
        rejectListen(error);
      });
      prebound.listen(operatorEndpoint.path, () => {
        resolveListen();
      });
    });
    const set = unwrap(
      createDaemonIpcListenerSet({
        instance,
        runtimeDir,
        credentials: {
          agent: generateDaemonIpcCredential(),
          operator: generateDaemonIpcCredential(),
        },
        handler: echoHandler(),
        cleanupOps: {
          rename: (): Promise<void> => Promise.reject(new Error('injected rename failure')),
          unlink: (path: string): Promise<void> => unlink(path),
          removeEndpointFile: () =>
            Promise.resolve(
              daemonFailure(
                'E_DAEMON_CONFIG',
                'injected cleanup failure',
                { field: 'endpointCleanup' },
                ['operator-action'],
              ),
            ),
        },
      }),
    );
    listenerSets.push(set);
    const listenResult = await set.listen();
    expect(errorCode(listenResult)).toBe('E_DAEMON_ALREADY_RUNNING');
    if (!listenResult.ok) {
      expect(listenResult.error.details['rollbackCleanup']).toBe('incomplete');
      expect(JSON.stringify(listenResult.error)).not.toContain(instance);
    }
  });
});

describe('IPC client request size limit', () => {
  test('an oversized request is refused before it consumes its id', async () => {
    const counter = { calls: [] as number[] };
    const setup = await createTestListenerSet(echoHandler(counter));
    const agent = unwrap(
      await connectClient(endpointPath(setup.set.endpoints[0]), setup.agentCredential),
    );

    const oversized = {
      v: 1,
      id: 'request-oversize-01',
      operation: 'getIntent',
      args: { intentId: 'intent-ipc-0001' },
      padding: 'x'.repeat(300_000),
    };
    const refused = await agent.call(oversized);
    expect(errorCode(refused)).toBe('E_DAEMON_PROTOCOL');

    // The id was never consumed, so it can be reused immediately.
    const retried = unwrap(await agent.call({ ...requestMessage('request-oversize-01') }));
    expect(responseErrorCode(retried)).toBe('OK');
    expect(counter.calls).toHaveLength(1);
  });
});
