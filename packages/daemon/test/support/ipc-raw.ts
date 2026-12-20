/**
 * Shared raw-socket and fixture helpers for the IPC integration suites.
 *
 * The suites bind real listeners on real endpoints and speak the wire protocol
 * by hand where the framing itself is under test. This module owns the pieces
 * every such suite needs: raw socket access with frame decoding, the manual
 * connection handshake, a raw `flush` helper, and the fixture lifecycle
 * (directory creation, coordinator startup, client/socket bookkeeping and
 * teardown). Nothing here asserts; assertions stay in the test files.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DaemonIpcErrorEnvelope, DaemonIpcResponse, DaemonResult } from '@safepulse/daemon';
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

import { createDaemonFixture, type DaemonFixture } from './fixture.js';

export interface RawConnection {
  readonly socket: Socket;
  readonly frames: unknown[];
  readonly closed: Promise<void>;
  waitForFrame(): Promise<unknown>;
}

const fixtures: DaemonFixture[] = [];
const runDirs: string[] = [];
const clients: DaemonIpcClient[] = [];
const rawSockets: Socket[] = [];

/** Tears down every fixture, client, raw socket and directory this module handed out. */
export async function cleanupIpcTestArtifacts(): Promise<void> {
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
}

function newRunDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-ipc-'));
  runDirs.push(directory);
  return directory;
}

export interface IpcFixtureContext {
  readonly fixture: DaemonFixture;
  readonly instance: string;
  readonly runDir: string;
  readonly agentCredential: Uint8Array;
  readonly operatorCredential: Uint8Array;
}

function makeFixture(
  overrides: { readonly scheduler?: DaemonIpcTimerScheduler } = {},
): IpcFixtureContext {
  const runDir = newRunDir();
  const instance = `ipc-${randomBytes(4).toString('hex')}`;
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

export async function startedFixture(
  overrides: { readonly scheduler?: DaemonIpcTimerScheduler } = {},
): Promise<IpcFixtureContext> {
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

export function resolveEndpoint(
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

export async function connectClient(
  endpoint: DaemonIpcEndpoint,
  credential: Uint8Array,
  options: {
    readonly responseTimeoutMs?: number;
    readonly scheduler?: DaemonIpcTimerScheduler;
  } = {},
): Promise<DaemonIpcClient> {
  const result = await connectDaemonIpcClient({
    path: endpoint.path,
    credential,
    responseTimeoutMs: options.responseTimeoutMs ?? 30_000,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
  });
  if (!result.ok) {
    throw new Error(`client connect failed: ${result.error.code}`);
  }
  clients.push(result.value);
  return result.value;
}

export function expectSuccess(response: DaemonIpcResponse): unknown {
  if ('outcome' in response) {
    throw new Error('expected a success response, received UNKNOWN');
  }
  if (!response.result.ok) {
    throw new Error(`expected success, received ${response.result.error.code}`);
  }
  return response.result.value;
}

/** Awaits the transport result and unwraps the envelope's success value. */
export async function callValue<T>(call: Promise<DaemonResult<DaemonIpcResponse>>): Promise<T> {
  const result = await call;
  if (!result.ok) {
    throw new Error(`transport call failed: ${result.error.code}`);
  }
  return expectSuccess(result.value) as T;
}

/** Awaits the transport result and unwraps the envelope's failure error. */
export async function callError(
  call: Promise<DaemonResult<DaemonIpcResponse>>,
): Promise<DaemonIpcErrorEnvelope> {
  const result = await call;
  if (!result.ok) {
    return result.error;
  }
  return expectFailure(result.value);
}

export function expectFailure(response: DaemonIpcResponse): DaemonIpcErrorEnvelope {
  if ('outcome' in response) {
    throw new Error('expected a failure response, received UNKNOWN');
  }
  if (response.result.ok) {
    throw new Error('expected a failure response, received success');
  }
  return response.result.error;
}

export async function rawConnect(path: string): Promise<RawConnection> {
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

export function sendRaw(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

export async function handshake(raw: RawConnection, credential: Uint8Array): Promise<void> {
  sendRaw(raw.socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
  await flush();
}

export async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

/** Builds a protocol request envelope with the given id, operation and args. */
export function request(id: string, operation: string, args: unknown): Record<string, unknown> {
  return { v: 1, id, operation, args };
}

/** Bounds-checked element access for dense test arrays. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`expected an item at index ${String(index)}`);
  }
  return item;
}
