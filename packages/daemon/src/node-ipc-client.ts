/**
 * Node IPC client for `@safepulse/daemon/node-ipc`.
 *
 * The client owns exactly one connection: it presents the role credential
 * once, sends framed requests, and correlates responses by request `id`.
 * Correlation is not deduplication — a timed-out or disconnected call
 * resolves as `E_DAEMON_OUTCOME_UNKNOWN`, the server operation is not
 * cancelled by that fact, and the client never retries a mutation on its
 * own. Responses arriving after their call timed out are ignored.
 */

import { createConnection, type Socket } from 'node:net';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import { encodeDaemonIpcCredential } from './node-ipc-credentials.js';
import { DaemonIpcFrameDecoder, encodeDaemonIpcFrame } from './node-ipc-framing.js';
import {
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_PROTOCOL_VERSION,
  isDaemonIpcRequestId,
  parseDaemonIpcResponse,
  type DaemonIpcResponse,
} from './protocol.js';

/** Timer seam so tests can drive response timeouts without wall-clock waits. */
export interface DaemonIpcTimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const globalTimerScheduler: DaemonIpcTimerScheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface DaemonIpcClientOptions {
  /** Endpoint path from `resolveDaemonIpcEndpoint` (pipe name or socket path). */
  readonly path: string;
  /** The one role credential for this connection; exactly 32 bytes. */
  readonly credential: Uint8Array;
  /** Per-call response wait; defaults to the contract's 30 seconds. */
  readonly responseTimeoutMs?: number;
  readonly scheduler?: DaemonIpcTimerScheduler;
  readonly maxFrameBytes?: number;
}

export interface DaemonIpcClient {
  /**
   * Sends one request value and resolves with its response envelope.
   * Transport-level failure (timeout, disconnect, malformed response) is a
   * failed result; a well-formed error or UNKNOWN-outcome response envelope
   * is a successful result carrying that envelope.
   */
  call(message: unknown): Promise<DaemonResult<DaemonIpcResponse>>;
  /** Destroys the connection; pending calls resolve as outcome unknown. */
  close(): Promise<void>;
  readonly closed: boolean;
}

function clientFailure(
  code:
    'E_DAEMON_PROTOCOL' | 'E_DAEMON_OUTCOME_UNKNOWN' | 'E_DAEMON_UNAUTHORIZED' | 'E_DAEMON_CONFIG',
  message: string,
  field: string,
): DaemonResult<never> {
  return daemonFailure(code, message, { field }, ['operator-action']);
}

function outcomeUnknown(): DaemonResult<never> {
  return clientFailure(
    'E_DAEMON_OUTCOME_UNKNOWN',
    'the operation outcome is unknown; establish the actual state with a read before retrying',
    'outcome',
  );
}

interface PendingCall {
  readonly resolve: (result: DaemonResult<DaemonIpcResponse>) => void;
  readonly timer: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Connects and authenticates one IPC connection. Connection failure is a
 * bounded result without the endpoint path. Authentication itself completes
 * asynchronously: success is silent, while a rejection frame fails pending
 * and future calls with `E_DAEMON_UNAUTHORIZED`.
 */
export async function connectDaemonIpcClient(
  options: DaemonIpcClientOptions,
): Promise<DaemonResult<DaemonIpcClient>> {
  const credentialText = encodeDaemonIpcCredential(options.credential);
  if (credentialText === null || options.path === '') {
    return clientFailure(
      'E_DAEMON_CONFIG',
      'the IPC client configuration was rejected',
      credentialText === null ? 'credential' : 'path',
    );
  }
  const timeoutMs = options.responseTimeoutMs ?? DAEMON_IPC_LIMITS.defaultResponseTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return clientFailure(
      'E_DAEMON_CONFIG',
      'the IPC client configuration was rejected',
      'responseTimeoutMs',
    );
  }
  const scheduler = options.scheduler ?? globalTimerScheduler;
  const decoder = new DaemonIpcFrameDecoder(
    options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes },
  );
  const socket: Socket = createConnection(options.path);
  const pending = new Map<string, PendingCall>();
  let closed = false;
  let authFailure: DaemonResult<never> | null = null;

  const settleAll = (failure: DaemonResult<never>): void => {
    for (const [id, call] of pending) {
      scheduler.clearTimeout(call.timer);
      call.resolve(failure);
      pending.delete(id);
    }
  };

  const markClosed = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    settleAll(authFailure ?? outcomeUnknown());
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed) {
      return;
    }
    const decoded = decoder.push(chunk);
    if (!decoded.ok) {
      settleAll(decoded);
      socket.destroy();
      return;
    }
    for (const value of decoded.value) {
      const parsed = parseDaemonIpcResponse(value);
      if (!parsed.ok) {
        settleAll(parsed);
        socket.destroy();
        return;
      }
      const response = parsed.value;
      if (response.id === 'handshake') {
        if ('result' in response && !response.result.ok) {
          const code = response.result.error.code;
          authFailure =
            code === 'E_DAEMON_UNAUTHORIZED'
              ? clientFailure(
                  'E_DAEMON_UNAUTHORIZED',
                  'the IPC credential was rejected',
                  'credential',
                )
              : clientFailure('E_DAEMON_PROTOCOL', 'the IPC handshake was rejected', 'handshake');
          settleAll(authFailure);
          socket.destroy();
          return;
        }
        continue;
      }
      const call = pending.get(response.id);
      if (call === undefined) {
        // Late response for a timed-out call, or a response this client never
        // asked for. Correlation IDs are not deduplication, so there is
        // nothing safe to resolve here.
        continue;
      }
      scheduler.clearTimeout(call.timer);
      pending.delete(response.id);
      call.resolve(daemonOk(response));
    }
  });
  socket.once('error', () => {
    markClosed();
  });
  socket.once('close', () => {
    markClosed();
  });

  const connected = await new Promise<boolean>((resolveConnected) => {
    const onError = (): void => {
      socket.off('connect', onConnect);
      resolveConnected(false);
    };
    const onConnect = (): void => {
      socket.off('error', onError);
      resolveConnected(true);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
  if (!connected) {
    socket.destroy();
    return clientFailure('E_DAEMON_PROTOCOL', 'connecting to the IPC endpoint failed', 'connect');
  }
  const handshake = encodeDaemonIpcFrame({
    v: DAEMON_IPC_PROTOCOL_VERSION,
    credential: credentialText,
  });
  if (!handshake.ok) {
    socket.destroy();
    return handshake;
  }
  await new Promise<void>((resolveWrite) => {
    socket.write(handshake.value, () => {
      resolveWrite();
    });
  });
  if (socket.destroyed) {
    return clientFailure('E_DAEMON_PROTOCOL', 'connecting to the IPC endpoint failed', 'connect');
  }

  const client: DaemonIpcClient = {
    get closed(): boolean {
      return closed;
    },
    call(message: unknown): Promise<DaemonResult<DaemonIpcResponse>> {
      if (authFailure !== null) {
        return Promise.resolve(authFailure);
      }
      if (closed) {
        return Promise.resolve(outcomeUnknown());
      }
      if (!isRecord(message) || !isDaemonIpcRequestId(message['id'])) {
        return Promise.resolve(
          clientFailure('E_DAEMON_PROTOCOL', 'the IPC request has no valid correlation id', 'id'),
        );
      }
      const id = message['id'];
      if (pending.has(id)) {
        return Promise.resolve(
          clientFailure(
            'E_DAEMON_PROTOCOL',
            'a call with this correlation id is already pending',
            'id',
          ),
        );
      }
      const encoded = encodeDaemonIpcFrame(message);
      if (!encoded.ok) {
        return Promise.resolve(encoded);
      }
      return new Promise<DaemonResult<DaemonIpcResponse>>((resolveCall) => {
        const timer = scheduler.setTimeout(() => {
          if (pending.delete(id)) {
            resolveCall(outcomeUnknown());
          }
        }, timeoutMs);
        pending.set(id, { resolve: resolveCall, timer });
        socket.write(encoded.value, (error) => {
          if (error && pending.delete(id)) {
            scheduler.clearTimeout(timer);
            resolveCall(outcomeUnknown());
          }
        });
      });
    },
    close(): Promise<void> {
      if (!closed) {
        socket.destroy();
        markClosed();
      }
      return Promise.resolve();
    },
  };
  return daemonOk(client);
}
