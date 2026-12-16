/**
 * Server-side IPC transport for `@safepulse/daemon/node-ipc`.
 *
 * A connection session owns the handshake gate and framing only: it proves
 * the credential, decodes bounded NDJSON, enforces per-connection
 * backpressure, and hands each decoded message to a handler that answers with
 * a protocol response. Operation parsing, facade dispatch, and the global
 * mutation queue belong to later E3 steps; this module deliberately knows
 * nothing about the coordinator. The role comes from the listener the socket
 * arrived on, never from a frame.
 */

import { randomBytes } from 'node:crypto';
import { rename, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';

import { daemonFailure, daemonOk, type DaemonError, type DaemonResult } from './errors.js';
import { daemonIpcCredentialsEqual, type DaemonIpcCredentials } from './node-ipc-credentials.js';
import {
  daemonIpcEndpointIdentity,
  ensureDaemonIpcRuntimeDirectory,
  probeDaemonIpcEndpointDetailed,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
  type DaemonIpcEndpoint,
  type DaemonIpcEndpointIdentity,
} from './node-ipc-endpoints.js';
import { DaemonIpcFrameDecoder, encodeDaemonIpcFrame } from './node-ipc-framing.js';
import {
  daemonIpcFailureResponse,
  isDaemonIpcRequestId,
  parseDaemonIpcHandshake,
  type DaemonIpcResponse,
  type DaemonIpcRole,
} from './protocol.js';

/** Default number of decoded-but-unprocessed frames buffered per connection. */
export const DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION = 16;

function transportFailure(
  code: DaemonError['code'],
  message: string,
  field: string,
): DaemonResult<never> {
  return daemonFailure(code, message, { field }, ['operator-action']);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractRequestId(message: unknown): string {
  if (isRecord(message) && isDaemonIpcRequestId(message['id'])) {
    return message['id'];
  }
  return 'unknown';
}

/**
 * Answers one decoded message. Implementations must echo the request `id` in
 * the response; returning another id makes the frame uncorrelatable and the
 * client will ignore it as late.
 */
export type DaemonIpcRequestHandler = (
  message: unknown,
  role: DaemonIpcRole,
) => Promise<DaemonIpcResponse> | DaemonIpcResponse;

export interface DaemonIpcConnectionSession {
  readonly socket: Socket;
  readonly role: DaemonIpcRole;
  /** True once the connection's single handshake has been accepted. */
  readonly authenticated: boolean;
  /** Frames accepted but not yet answered, including ones executing. */
  readonly bufferedFrameCount: number;
  /** Resolves once the underlying socket has closed, for any reason. */
  readonly whenClosed: Promise<void>;
  /** Destroys the socket and resolves once its close has been observed. */
  close(): Promise<void>;
}

export interface DaemonIpcConnectionOptions {
  readonly role: DaemonIpcRole;
  readonly credential: Uint8Array;
  readonly handler: DaemonIpcRequestHandler;
  readonly maxFrameBytes?: number;
  readonly maxPendingFramesPerConnection?: number;
}

/**
 * Serves one connected socket: handshake gate, bounded decoding, concurrent
 * per-connection handling with socket pausing beyond the pending-frame
 * budget, and drain-aware writes. Frames may complete out of order, as the
 * contract permits; pausing at the budget is what bounds a flooded
 * connection's accumulated handler work.
 */
export function serveDaemonIpcConnection(
  socket: Socket,
  options: DaemonIpcConnectionOptions,
): DaemonIpcConnectionSession {
  const decoder = new DaemonIpcFrameDecoder(
    options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes },
  );
  const maxPending =
    options.maxPendingFramesPerConnection ?? DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION;
  const queue: unknown[] = [];
  let authenticated = false;
  let closed = false;
  let pumping = false;
  let inFlight = 0;
  let drainWaiter: (() => void) | null = null;

  const closedPromise = new Promise<void>((resolveClosed) => {
    socket.once('close', () => {
      closed = true;
      drainWaiter?.();
      drainWaiter = null;
      resolveClosed();
    });
  });
  socket.once('error', () => {
    // Socket errors are terminal for this connection only. The 'close'
    // listener above performs cleanup; nothing here may throw into the
    // listener process.
  });

  const writeFrame = async (value: unknown): Promise<boolean> => {
    if (closed || socket.destroyed) {
      return false;
    }
    const encoded = encodeDaemonIpcFrame(value);
    if (!encoded.ok) {
      return false;
    }
    const flushed = socket.write(encoded.value);
    if (flushed) {
      return true;
    }
    await new Promise<void>((resolveDrain) => {
      drainWaiter = resolveDrain;
      socket.once('drain', () => {
        if (drainWaiter === resolveDrain) {
          drainWaiter = null;
        }
        resolveDrain();
      });
    });
    return !socket.destroyed;
  };

  const failConnection = async (response: DaemonIpcResponse): Promise<void> => {
    await writeFrame(response);
    socket.end();
  };

  const maybeResume = (): void => {
    if (!closed && authenticated && inFlight + queue.length < maxPending) {
      socket.resume();
    }
  };

  const pump = async (): Promise<void> => {
    if (pumping) {
      return;
    }
    pumping = true;
    try {
      for (;;) {
        if (queue.length === 0 || closed) {
          break;
        }
        if (!authenticated) {
          const message = queue.shift();
          if (message === undefined) {
            break;
          }
          const handshake = parseDaemonIpcHandshake(message);
          if (!handshake.ok) {
            await failConnection(daemonIpcFailureResponse('handshake', handshake.error));
            return;
          }
          if (!daemonIpcCredentialsEqual(options.credential, handshake.value.credential)) {
            await failConnection(
              daemonIpcFailureResponse('handshake', {
                code: 'E_DAEMON_UNAUTHORIZED',
                message: 'the IPC credential was rejected',
                details: {},
                agentActions: ['none'],
              }),
            );
            return;
          }
          authenticated = true;
          continue;
        }
        if (inFlight >= maxPending) {
          socket.pause();
          break;
        }
        const message = queue.shift();
        if (message === undefined) {
          break;
        }
        void handleMessage(message);
      }
    } finally {
      pumping = false;
    }
  };

  const handleMessage = async (message: unknown): Promise<void> => {
    inFlight += 1;
    try {
      if (isRecord(message) && Object.prototype.hasOwnProperty.call(message, 'credential')) {
        await failConnection(
          daemonIpcFailureResponse(extractRequestId(message), {
            code: 'E_DAEMON_PROTOCOL',
            message: 'the IPC message is malformed',
            details: { field: 'credential' },
            agentActions: ['operator-action'],
          }),
        );
        return;
      }
      let response: DaemonIpcResponse;
      try {
        response = await options.handler(message, options.role);
      } catch {
        response = daemonIpcFailureResponse(extractRequestId(message), {
          code: 'E_DAEMON_INVARIANT',
          message: 'an internal invariant was violated',
          details: {},
          agentActions: ['operator-action'],
        });
      }
      await writeFrame(response);
    } finally {
      inFlight -= 1;
      void pump();
      maybeResume();
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed) {
      return;
    }
    const decoded = decoder.push(chunk);
    if (!decoded.ok) {
      void failConnection(
        daemonIpcFailureResponse(authenticated ? 'unknown' : 'handshake', decoded.error),
      );
      return;
    }
    queue.push(...decoded.value);
    if (queue.length + inFlight > maxPending) {
      socket.pause();
    }
    void pump();
  });
  socket.on('end', () => {
    const finished = decoder.finish();
    if (!finished.ok) {
      void failConnection(
        daemonIpcFailureResponse(authenticated ? 'unknown' : 'handshake', finished.error),
      );
    }
  });

  return {
    socket,
    role: options.role,
    get authenticated(): boolean {
      return authenticated;
    },
    get bufferedFrameCount(): number {
      return queue.length + inFlight;
    },
    whenClosed: closedPromise,
    close(): Promise<void> {
      socket.destroy();
      return closedPromise;
    },
  };
}

export interface DaemonIpcListenerSetOptions {
  readonly instance: string;
  readonly credentials: DaemonIpcCredentials;
  readonly handler: DaemonIpcRequestHandler;
  /** Owner-only runtime directory; required on POSIX, ignored on Windows. */
  readonly runtimeDir?: string;
  readonly platform?: string;
  readonly maxConnectionsPerListener?: number;
  readonly maxFrameBytes?: number;
  readonly maxPendingFramesPerConnection?: number;
  readonly probeTimeoutMs?: number;
  /** Test seam: replaces the socket factory used while probing endpoints. */
  readonly probeConnect?: (path: string) => Socket;
}

export interface DaemonIpcListenerSet {
  /** Resolved endpoints, agent first; operator only when provisioned. */
  readonly endpoints: readonly DaemonIpcEndpoint[];
  listen(): Promise<DaemonResult<void>>;
  close(): Promise<DaemonResult<void>>;
  activeConnectionCount(role: DaemonIpcRole): number;
}

interface BoundListener {
  readonly endpoint: DaemonIpcEndpoint;
  readonly server: Server;
  readonly sessions: Set<DaemonIpcConnectionSession>;
  identity: DaemonIpcEndpointIdentity | null;
}

/**
 * Creates the role listener set without binding anything. Construction
 * validates the instance, credential lengths (via the credential module's
 * entrypoints the caller used), and endpoint resolution; `listen()` performs
 * runtime-directory creation, conservative stale-endpoint handling, and
 * binding, rolling back every partial bind on failure so a failed listen
 * never leaves one role accepting connections.
 */
export function createDaemonIpcListenerSet(
  options: DaemonIpcListenerSetOptions,
): DaemonResult<DaemonIpcListenerSet> {
  const endpointOptions: {
    readonly instance: string;
    readonly platform?: string;
    readonly runtimeDir?: string;
  } = {
    instance: options.instance,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.runtimeDir === undefined ? {} : { runtimeDir: options.runtimeDir }),
  };
  const agentEndpoint = resolveDaemonIpcEndpoint({ ...endpointOptions, role: 'agent' });
  if (!agentEndpoint.ok) {
    return agentEndpoint;
  }
  const endpoints: DaemonIpcEndpoint[] = [agentEndpoint.value];
  if (options.credentials.operator !== undefined) {
    const resolved = resolveDaemonIpcEndpoint({ ...endpointOptions, role: 'operator' });
    if (!resolved.ok) {
      return resolved;
    }
    endpoints.push(resolved.value);
  }
  if (options.credentials.agent.length !== 32) {
    return transportFailure(
      'E_DAEMON_CONFIG',
      'the IPC credential configuration was rejected',
      'credential',
    );
  }
  if (options.credentials.operator !== undefined && options.credentials.operator.length !== 32) {
    return transportFailure(
      'E_DAEMON_CONFIG',
      'the IPC credential configuration was rejected',
      'credential',
    );
  }

  const maxConnections = options.maxConnectionsPerListener ?? 16;
  const bound: BoundListener[] = [];
  let state: 'created' | 'listening' | 'closed' = 'created';

  const credentialFor = (role: DaemonIpcRole): Uint8Array =>
    role === 'agent' ? options.credentials.agent : (options.credentials.operator as Uint8Array);

  const closeBound = async (listeners: readonly BoundListener[]): Promise<void> => {
    for (const listener of listeners) {
      for (const session of listener.sessions) {
        await session.close();
      }
      // Node's server close unlinks the socket path unconditionally, which
      // would delete a replacement file that is not ours. Stash whatever
      // currently sits at the path first: our own socket file is deleted
      // afterwards, a replacement is renamed back untouched in content.
      let stashPath: string | null = null;
      let restoreReplacement = false;
      if (listener.endpoint.platform === 'posix' && listener.identity !== null) {
        const current = await daemonIpcEndpointIdentity(listener.endpoint);
        if (current !== null) {
          const candidate = `${listener.endpoint.path}.closing-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
          try {
            await rename(listener.endpoint.path, candidate);
            stashPath = candidate;
            restoreReplacement =
              current.dev !== listener.identity.dev || current.ino !== listener.identity.ino;
          } catch {
            stashPath = null;
          }
        }
      }
      await new Promise<void>((resolveClose) => {
        listener.server.close(() => {
          resolveClose();
        });
      });
      if (stashPath !== null) {
        if (restoreReplacement) {
          await rename(stashPath, listener.endpoint.path).catch(() => undefined);
        } else {
          await unlink(stashPath).catch(() => undefined);
        }
      } else {
        await removeDaemonIpcEndpointFile(listener.endpoint, listener.identity);
      }
    }
  };

  const listen = async (): Promise<DaemonResult<void>> => {
    if (state === 'listening') {
      return transportFailure(
        'E_DAEMON_ALREADY_RUNNING',
        'the IPC listeners are already bound',
        'endpoint',
      );
    }
    if (state === 'closed') {
      return transportFailure('E_DAEMON_CONFIG', 'the IPC listener set is closed', 'endpoint');
    }
    const kind = agentEndpoint.value.platform;
    if (kind === 'posix') {
      if (options.runtimeDir === undefined) {
        return transportFailure(
          'E_DAEMON_CONFIG',
          'the IPC endpoint configuration was rejected',
          'runtimeDir',
        );
      }
      const ensured = await ensureDaemonIpcRuntimeDirectory(
        options.runtimeDir,
        options.platform === undefined ? {} : { platform: options.platform },
      );
      if (!ensured.ok) {
        return ensured;
      }
    }

    const newlyBound: BoundListener[] = [];
    for (const endpoint of endpoints) {
      const probe = await probeDaemonIpcEndpointDetailed(endpoint, {
        connectTimeoutMs: options.probeTimeoutMs ?? 250,
        ...(options.probeConnect === undefined ? {} : { connect: options.probeConnect }),
      });
      if (probe.status === 'live') {
        await closeBound(newlyBound);
        return transportFailure(
          'E_DAEMON_ALREADY_RUNNING',
          'the IPC endpoint is already bound',
          'endpoint',
        );
      }
      if (probe.status === 'inconclusive') {
        await closeBound(newlyBound);
        return transportFailure(
          'E_DAEMON_CONFIG',
          'the IPC endpoint state is inconclusive',
          'endpoint',
        );
      }
      if (probe.status === 'stale') {
        // The identity was captured before the probe connect; a replacement
        // that appeared since then fails this check and is left as found.
        const removed = await removeDaemonIpcEndpointFile(endpoint, probe.identity);
        if (!removed.ok) {
          await closeBound(newlyBound);
          return removed;
        }
      }
      const sessions = new Set<DaemonIpcConnectionSession>();
      const server = createServer((socket: Socket) => {
        if (sessions.size >= maxConnections) {
          socket.destroy();
          return;
        }
        const session = serveDaemonIpcConnection(socket, {
          role: endpoint.role,
          credential: credentialFor(endpoint.role),
          handler: options.handler,
          ...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
          ...(options.maxPendingFramesPerConnection === undefined
            ? {}
            : { maxPendingFramesPerConnection: options.maxPendingFramesPerConnection }),
        });
        sessions.add(session);
        void session.whenClosed.then(() => {
          sessions.delete(session);
        });
      });
      const listener: BoundListener = { endpoint, server, sessions, identity: null };
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          const onError = (error: Error): void => {
            server.off('listening', onListening);
            rejectListen(error);
          };
          const onListening = (): void => {
            server.off('error', onError);
            resolveListen();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(endpoint.path);
        });
      } catch {
        await closeBound(newlyBound);
        return transportFailure('E_DAEMON_CONFIG', 'binding the IPC endpoint failed', 'endpoint');
      }
      server.on('error', () => {
        // Post-bind server errors must not crash the host process; existing
        // sessions report their own socket failures and an explicit close
        // remains the teardown path.
      });
      listener.identity = await daemonIpcEndpointIdentity(endpoint);
      newlyBound.push(listener);
    }
    bound.push(...newlyBound);
    state = 'listening';
    return daemonOk(undefined);
  };

  const close = async (): Promise<DaemonResult<void>> => {
    if (state === 'closed') {
      return daemonOk(undefined);
    }
    state = 'closed';
    await closeBound(bound.splice(0));
    return daemonOk(undefined);
  };

  return daemonOk({
    endpoints,
    listen,
    close,
    activeConnectionCount(role: DaemonIpcRole): number {
      const listener = bound.find((candidate) => candidate.endpoint.role === role);
      return listener?.sessions.size ?? 0;
    },
  });
}
