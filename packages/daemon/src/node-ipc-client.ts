/**
 * Node IPC client for `@safepulse/daemon/node-ipc`.
 *
 * The client owns exactly one connection: it presents the role credential
 * once, sends framed requests, and correlates responses by request `id`.
 * Correlation is not deduplication — a timed-out or disconnected call
 * resolves as `E_DAEMON_OUTCOME_UNKNOWN`, the server operation is not
 * cancelled by that fact, and the client never retries a mutation on its
 * own. Correlation IDs are single-use for the lifetime of the connection:
 * once an ID has settled (answered, timed out, or failed to write) it can
 * never be reused, so a late response for a timed-out call can only ever
 * be ignored, never resolve a newer call that happens to carry the same ID.
 */

import { createConnection, type Socket } from 'node:net';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import { encodeDaemonIpcCredential } from './node-ipc-credentials.js';
import { DaemonIpcFrameDecoder, encodeDaemonIpcFrame } from './node-ipc-framing.js';
import { globalTimerScheduler, type DaemonIpcTimerScheduler } from './node-ipc-timers.js';
import {
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_PROTOCOL_VERSION,
  DAEMON_IPC_RESERVED_REQUEST_ID,
  isDaemonIpcRequestId,
  parseDaemonIpcResponse,
  type DaemonIpcResponse,
} from './protocol.js';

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
   *
   * Correlation IDs are retained in memory for the connection lifetime to
   * guarantee single-use safety; very high-volume long-lived callers should
   * periodically reconnect.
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

/**
 * Bounds the retired-id ledger so a long-lived connection cannot accumulate unbounded
 * memory. At most the 4096 most recently settled ids are remembered; ids still in
 * flight are tracked separately and are never evicted. Reusing an id that has aged
 * out of the window is not rejected, so callers that rely on anti-replay across more
 * than 4096 settlements must mint monotonically increasing ids (a counter or a UUID
 * per call) rather than recycling a fixed set.
 */
const MAX_USED_REQUEST_IDS = 4096;

function rememberUsedId(usedIds: Set<string>, id: string): void {
  if (usedIds.has(id)) {
    return;
  }
  if (usedIds.size >= MAX_USED_REQUEST_IDS) {
    const oldest = usedIds.values().next().value;
    if (oldest !== undefined) {
      usedIds.delete(oldest);
    }
  }
  usedIds.add(id);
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
  // Matches the decoder's own default so the pre-send check below agrees with
  // what the peer will accept.
  const maxFrameBytes = options.maxFrameBytes ?? DAEMON_IPC_LIMITS.requestBytes;
  const decoder = new DaemonIpcFrameDecoder({ maxFrameBytes });
  const socket: Socket = createConnection(options.path);
  const pending = new Map<string, PendingCall>();
  // The most recent settled ids on this connection. Reuse of one of these is
  // refused, which is what makes a late response for a timed-out call harmless:
  // it can never land on a newer call that recycled the same ID. The set is
  // bounded; ids older than the bound may be reused (see MAX_USED_REQUEST_IDS).
  const usedIds = new Set<string>();
  let closed = false;
  let authFailure: DaemonResult<never> | null = null;

  /** Resolves and tombstones one pending call; false when no call is pending. */
  const settlePending = (id: string, result: DaemonResult<DaemonIpcResponse>): boolean => {
    const call = pending.get(id);
    if (call === undefined) {
      return false;
    }
    pending.delete(id);
    scheduler.clearTimeout(call.timer);
    rememberUsedId(usedIds, id);
    call.resolve(result);
    return true;
  };

  const settleAll = (failure: DaemonResult<never>): void => {
    for (const id of [...pending.keys()]) {
      settlePending(id, failure);
    }
  };

  const markClosed = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    settleAll(authFailure ?? outcomeUnknown());
  };

  /**
   * Terminates the connection at a fatal data-handler failure: the closed
   * state latches synchronously, before the socket's close event can arrive,
   * and pending calls settle with that specific failure. The close event that
   * follows is then a no-op through markClosed.
   */
  const terminateConnection = (failure: DaemonResult<never>): void => {
    if (closed) {
      return;
    }
    closed = true;
    settleAll(failure);
    socket.destroy();
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed) {
      return;
    }
    const decoded = decoder.push(chunk);
    if (!decoded.ok) {
      terminateConnection(decoded);
      return;
    }
    for (const value of decoded.value) {
      const parsed = parseDaemonIpcResponse(value);
      if (!parsed.ok) {
        terminateConnection(parsed);
        return;
      }
      const response = parsed.value;
      if (response.id === DAEMON_IPC_RESERVED_REQUEST_ID) {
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
          terminateConnection(authFailure);
          return;
        }
        continue;
      }
      const settled = settlePending(response.id, daemonOk(response));
      if (!settled) {
        // Late response for a timed-out call, or a response this client never
        // asked for. Correlation IDs are single-use, so an unsettled ID here
        // can never belong to a newer call; there is nothing safe to resolve.
        continue;
      }
    }
  });
  socket.on('error', () => {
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
      if (usedIds.has(id)) {
        return Promise.resolve(
          clientFailure(
            'E_DAEMON_PROTOCOL',
            'this correlation id was already used on this connection',
            'id',
          ),
        );
      }
      const encoded = encodeDaemonIpcFrame(message);
      if (!encoded.ok) {
        return Promise.resolve(encoded);
      }
      // Refuse an oversized request before it consumes its correlation id or the
      // socket's buffer; the id stays reusable and nothing is written.
      if (Buffer.byteLength(encoded.value, 'utf8') - 1 > maxFrameBytes) {
        return Promise.resolve(
          clientFailure(
            'E_DAEMON_PROTOCOL',
            'the IPC request exceeds the frame byte limit',
            'size',
          ),
        );
      }
      return new Promise<DaemonResult<DaemonIpcResponse>>((resolveCall) => {
        const timer = scheduler.setTimeout(() => {
          settlePending(id, outcomeUnknown());
        }, timeoutMs);
        pending.set(id, { resolve: resolveCall, timer });
        socket.write(encoded.value, (error) => {
          if (error) {
            settlePending(id, outcomeUnknown());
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
