/**
 * Server-side IPC transport for `@safepulse/daemon/node-ipc`.
 *
 * A connection session owns the handshake gate and framing only: it proves
 * the credential, decodes bounded NDJSON, enforces per-connection
 * backpressure, and hands each decoded message to a handler that answers with
 * a protocol response. Operation parsing, facade dispatch, and the global
 * mutation queue live in the coordinator's dispatcher (E3.4); this module
 * deliberately knows nothing about the coordinator. The role comes from the
 * listener the socket arrived on, never from a frame.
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
import { unrefTimerScheduler, type DaemonIpcTimerScheduler } from './node-ipc-timers.js';
import {
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_RESERVED_REQUEST_ID,
  daemonIpcFailureResponse,
  isDaemonIpcRequestId,
  parseDaemonIpcHandshake,
  type DaemonIpcResponse,
  type DaemonIpcRole,
} from './protocol.js';

/** Default number of decoded-but-unprocessed frames buffered per connection. */
export const DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION = 16;

/** Default maximum wait for a failure frame to flush and close before forcing destroy. */
export const DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS = 5_000;

/** Default maximum wait for a normal response frame to drain before forcing destroy. */
export const DAEMON_IPC_RESPONSE_FLUSH_TIMEOUT_MS = 5_000;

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
 * client will ignore it as late. A handler that proves the frame is malformed
 * may call `context.failSession` instead of returning an ordinary response;
 * that latches the connection, exactly like a transport-level protocol
 * failure. A handler invoked without a context (direct unit use) simply
 * returns the bounded failure.
 */
export interface DaemonIpcHandlerContext {
  /**
   * Writes this one bounded failure frame and closes the session (forcing
   * destroy if the flush/close bound expires). The handler's returned response
   * is then discarded. Resolves once the frame has been handed to the socket,
   * the flush bound destroys the socket, or the session is already closing.
   */
  failSession(response: DaemonIpcResponse): Promise<void>;
}

export type DaemonIpcRequestHandler = (
  message: unknown,
  role: DaemonIpcRole,
  context?: DaemonIpcHandlerContext,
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
  /** Maximum wait for the handshake frame; defaults to the contract limit. */
  readonly handshakeTimeoutMs?: number;
  /** Maximum wait for a failure frame to flush and close before forcing destroy. */
  readonly failureFlushTimeoutMs?: number;
  /** Maximum wait for a normal response frame to drain before forcing destroy. */
  readonly responseFlushTimeoutMs?: number;
  /** Test seam: timer scheduler for the handshake deadline. */
  readonly scheduler?: DaemonIpcTimerScheduler;
}

/**
 * Serves one connected socket: handshake gate, bounded decoding, concurrent
 * per-connection handling with a hard pending-frame budget, and drain-aware
 * writes. The budget is enforced at decode time: a chunk is accepted only up
 * to the remaining capacity and any excess complete frames stay in the
 * decoder's bounded remainder, draining as in-flight work completes. Frames
 * may complete out of order, as the contract permits; the budget is what
 * bounds a flooded connection's accumulated handler work, and no frame is
 * dropped or failed merely for arriving in a burst.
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
  // Latched the moment a failure starts writing its bounded frame: no new
  // frame is decoded and no new handler invocation starts after it, while
  // already-running operations are left to finish on their own.
  let closing = false;
  let pumping = false;
  let inFlight = 0;
  // A single connection can have many buffered frames (a burst of responses);
  // each blocked writer registers a waiter and `drain` releases all of them.
  const drainWaiters = new Set<() => void>();
  const flushDrainWaiters = (): void => {
    for (const waiter of [...drainWaiters]) {
      drainWaiters.delete(waiter);
      waiter();
    }
  };
  // True while the decoder holds complete-but-unaccepted frames (a chunk
  // exceeded the per-connection budget). The socket stays paused until the
  // remainder drains, so no frame is dropped and the budget is hard.
  let remainderPending = false;
  // Set once the peer has finished sending; end-of-stream bookkeeping for
  // the remainder depends on it.
  let ended = false;

  // An unauthenticated idle connection must not occupy a slot forever: the
  // handshake deadline fails it with the bounded handshake frame. An invalid
  // direct-use value falls back to the contract limit; the listener set
  // rejects invalid configuration at creation.
  const scheduler = options.scheduler ?? unrefTimerScheduler;
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs !== undefined &&
    Number.isSafeInteger(options.handshakeTimeoutMs) &&
    options.handshakeTimeoutMs > 0
      ? options.handshakeTimeoutMs
      : DAEMON_IPC_LIMITS.handshakeTimeoutMs;
  let handshakeTimer: unknown = null;
  const clearHandshakeTimer = (): void => {
    if (handshakeTimer !== null) {
      scheduler.clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };
  const failureFlushTimeoutMs =
    options.failureFlushTimeoutMs !== undefined &&
    Number.isSafeInteger(options.failureFlushTimeoutMs) &&
    options.failureFlushTimeoutMs > 0
      ? options.failureFlushTimeoutMs
      : DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS;
  // An invalid direct-use value falls back to the contract limit, exactly as
  // the failure flush bound does; the listener set rejects invalid values.
  const responseFlushTimeoutMs =
    options.responseFlushTimeoutMs !== undefined &&
    Number.isSafeInteger(options.responseFlushTimeoutMs) &&
    options.responseFlushTimeoutMs > 0
      ? options.responseFlushTimeoutMs
      : DAEMON_IPC_RESPONSE_FLUSH_TIMEOUT_MS;
  let failFlushTimer: unknown = null;
  const clearFailFlushTimer = (): void => {
    if (failFlushTimer !== null) {
      scheduler.clearTimeout(failFlushTimer);
      failFlushTimer = null;
    }
  };

  const closedPromise = new Promise<void>((resolveClosed) => {
    socket.once('close', () => {
      closed = true;
      clearHandshakeTimer();
      clearFailFlushTimer();
      flushDrainWaiters();
      resolveClosed();
    });
  });
  // Socket errors are terminal for this connection only. The 'close' listener
  // above performs cleanup; keep this handler installed for the socket's whole
  // lifetime so a second error cannot escape as an unhandled event.
  socket.on('error', () => {
    // No-op: the 'close' listener performs cleanup and resolves waiters.
  });
  // One persistent drain listener serves every pending writer; a per-write
  // `once('drain')` pair per frame would stack listeners under backpressure.
  socket.on('drain', flushDrainWaiters);

  const writeFrame = async (value: unknown): Promise<boolean> => {
    if (closed || socket.destroyed) {
      return false;
    }
    const encoded = encodeDaemonIpcFrame(value);
    if (!encoded.ok) {
      return false;
    }
    let flushed: boolean;
    try {
      flushed = socket.write(encoded.value);
    } catch {
      return false;
    }
    if (flushed) {
      return true;
    }
    await new Promise<void>((resolveDrain) => {
      if (closing) {
        // A session failure owns the bounded teardown: its flush timer
        // already unparks every waiter, so arming a second bound here would
        // double-count the same stall.
        drainWaiters.add(resolveDrain);
        return;
      }
      // A backpressured normal write must not park forever: a half-open peer
      // that never reads and never closes would pin this in-flight frame
      // slot. On expiry, unpin every waiter and destroy the socket, exactly
      // as the failure flush bound does.
      const timer = scheduler.setTimeout(() => {
        flushDrainWaiters();
        socket.destroy();
      }, responseFlushTimeoutMs);
      drainWaiters.add(() => {
        scheduler.clearTimeout(timer);
        resolveDrain();
      });
    });
    return !socket.destroyed;
  };

  const failConnection = async (response: DaemonIpcResponse): Promise<void> => {
    if (closing) {
      // The first failure already owns the teardown; a second one must not
      // emit another frame or race the end of the socket.
      return;
    }
    closing = true;
    clearHandshakeTimer();
    if (!closed && !socket.destroyed && failFlushTimer === null) {
      failFlushTimer = scheduler.setTimeout(() => {
        failFlushTimer = null;
        // Unpark writers waiting on drain before destroy so handleMessage's
        // finally decrements inFlight even if 'close' is delayed.
        flushDrainWaiters();
        socket.destroy();
      }, failureFlushTimeoutMs);
    }
    const flushed = await writeFrame(response);
    if (closed || socket.destroyed) {
      clearFailFlushTimer();
      return;
    }
    if (flushed) {
      // Keep failFlushTimer armed across end() so a half-open peer that
      // ignores FIN is still destroyed when the bound expires. A normal
      // close clears the timer in the 'close' listener above.
      socket.end();
    } else {
      clearFailFlushTimer();
      socket.destroy();
    }
  };

  const maybeResume = (): void => {
    // A remainder holding complete frames drains on its own; resuming now
    // would only invite more flood bytes into it. A remainder that is only a
    // partial line, by contrast, must keep receiving its bytes.
    const remainderBlocksResume = remainderPending && decoder.retainedHasCompleteFrame;
    if (
      !closed &&
      !closing &&
      authenticated &&
      !remainderBlocksResume &&
      inFlight + queue.length < maxPending
    ) {
      socket.resume();
    }
  };

  /**
   * Moves accepted frames out of the decoder remainder as capacity frees.
   * When the remainder empties after the peer finished sending, the decoder
   * finish check rejects a stranded partial line instead of stalling on it.
   */
  const drainRetained = (): void => {
    if (!remainderPending || closed || closing) {
      return;
    }
    const capacity = maxPending - (queue.length + inFlight);
    if (capacity <= 0) {
      return;
    }
    const flushed = decoder.flushBounded(capacity);
    if (!flushed.ok) {
      remainderPending = false;
      void failConnection(
        daemonIpcFailureResponse(
          authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
          flushed.error,
        ),
      );
      return;
    }
    queue.push(...flushed.value.frames);
    if (!flushed.value.hasRemainder) {
      remainderPending = false;
      if (ended) {
        const finished = decoder.finish();
        if (!finished.ok) {
          void failConnection(
            daemonIpcFailureResponse(
              authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
              finished.error,
            ),
          );
        }
      }
    } else if (ended && !decoder.retainedHasCompleteFrame) {
      // Only a partial line remains and the peer is done sending: it can
      // never complete, so the finish check rejects it now.
      const finished = decoder.finish();
      if (!finished.ok) {
        void failConnection(
          daemonIpcFailureResponse(
            authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
            finished.error,
          ),
        );
      }
    }
    void pump();
  };

  const pump = async (): Promise<void> => {
    if (pumping) {
      return;
    }
    pumping = true;
    try {
      for (;;) {
        if (queue.length === 0 || closed || closing) {
          break;
        }
        if (!authenticated) {
          const message = queue.shift();
          if (message === undefined) {
            break;
          }
          const handshake = parseDaemonIpcHandshake(message);
          if (!handshake.ok) {
            await failConnection(
              daemonIpcFailureResponse(DAEMON_IPC_RESERVED_REQUEST_ID, handshake.error),
            );
            return;
          }
          if (!daemonIpcCredentialsEqual(options.credential, handshake.value.credential)) {
            await failConnection(
              daemonIpcFailureResponse(DAEMON_IPC_RESERVED_REQUEST_ID, {
                code: 'E_DAEMON_UNAUTHORIZED',
                message: 'the IPC credential was rejected',
                details: {},
                agentActions: ['none'],
              }),
            );
            return;
          }
          authenticated = true;
          clearHandshakeTimer();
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
      // A handler may prove the frame malformed and ask for the latched
      // session-failure path. The flag is set synchronously by failSession, so
      // an ordinary response can never follow the failure frame.
      let sessionFailed = false;
      const didFailSession = (): boolean => sessionFailed;
      const context: DaemonIpcHandlerContext = {
        failSession: async (failure) => {
          sessionFailed = true;
          await failConnection(failure);
        },
      };
      let response: DaemonIpcResponse | null = null;
      try {
        response = await options.handler(message, options.role, context);
      } catch {
        if (!didFailSession()) {
          response = daemonIpcFailureResponse(extractRequestId(message), {
            code: 'E_DAEMON_INVARIANT',
            message: 'an internal invariant was violated',
            details: {},
            agentActions: ['operator-action'],
          });
        }
      }
      if (!closing && !didFailSession() && response !== null) {
        await writeFrame(response);
      }
    } finally {
      inFlight -= 1;
      // Capacity just freed: move retained frames into the queue before
      // pumping, so the decoder remainder drains as work completes.
      drainRetained();
      void pump();
      maybeResume();
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed || closing) {
      return;
    }
    // The per-connection budget is hard: a chunk is decoded only up to the
    // remaining capacity, and anything beyond it stays in the decoder's
    // bounded remainder instead of joining the queue.
    const capacity = maxPending - (queue.length + inFlight);
    if (capacity <= 0) {
      // Bytes already delivered by the socket must not be dropped: retain them
      // in the bounded remainder so they can be drained once capacity frees.
      const retained = decoder.pushBounded(chunk, 0);
      if (!retained.ok) {
        void failConnection(
          daemonIpcFailureResponse(
            authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
            retained.error,
          ),
        );
        return;
      }
      remainderPending = retained.value.hasRemainder;
      socket.pause();
      return;
    }
    const decoded = decoder.pushBounded(chunk, capacity);
    if (!decoded.ok) {
      void failConnection(
        daemonIpcFailureResponse(
          authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
          decoded.error,
        ),
      );
      return;
    }
    queue.push(...decoded.value.frames);
    if (decoded.value.hasRemainder) {
      remainderPending = true;
      // Pause only for a remainder that holds complete frames: that is the
      // flood case where reading more grows the backlog. A partial line with
      // no complete frames behind it must keep growing so it can complete or
      // prove itself oversized, exactly as the unbounded path does.
      if (decoder.retainedHasCompleteFrame) {
        socket.pause();
      }
    }
    void pump();
  });
  socket.on('end', () => {
    if (closed || closing) {
      return;
    }
    ended = true;
    if (!remainderPending) {
      const finished = decoder.finish();
      if (!finished.ok) {
        void failConnection(
          daemonIpcFailureResponse(
            authenticated ? 'unknown' : DAEMON_IPC_RESERVED_REQUEST_ID,
            finished.error,
          ),
        );
      }
      return;
    }
    // Complete frames the peer already sent are drained as capacity frees;
    // a stranded partial line in the remainder is rejected there.
    drainRetained();
  });

  handshakeTimer = scheduler.setTimeout(() => {
    handshakeTimer = null;
    if (closed || closing || authenticated) {
      return;
    }
    void failConnection(
      daemonIpcFailureResponse(DAEMON_IPC_RESERVED_REQUEST_ID, {
        code: 'E_DAEMON_PROTOCOL',
        message: 'the IPC handshake timed out',
        details: { field: 'handshakeTimeout' },
        agentActions: ['operator-action'],
      }),
    );
  }, handshakeTimeoutMs);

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
  /** Maximum wait for a connection's handshake frame; defaults to the contract limit. */
  readonly handshakeTimeoutMs?: number;
  /** Maximum wait for a failure frame to flush and close before forcing destroy. */
  readonly failureFlushTimeoutMs?: number;
  /** Maximum wait for a normal response frame to drain before forcing destroy. */
  readonly responseFlushTimeoutMs?: number;
  /** Test seam: replaces the socket factory used while probing endpoints. */
  readonly probeConnect?: (path: string) => Socket;
  /** Test seam: replaces the filesystem operations used during teardown. */
  readonly cleanupOps?: DaemonIpcCleanupOps;
  /** Test seam: timer scheduler for handshake deadlines. */
  readonly scheduler?: DaemonIpcTimerScheduler;
}

/**
 * The filesystem operations listener teardown performs on endpoint files.
 * Production always uses the real `node:fs/promises` primitives and the
 * identity-checked endpoint removal; the seam exists so tests can inject
 * cleanup failures and observe that close reports them instead of success.
 */
export interface DaemonIpcCleanupOps {
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly removeEndpointFile: (
    endpoint: DaemonIpcEndpoint,
    identity: DaemonIpcEndpointIdentity | null,
  ) => Promise<DaemonResult<void>>;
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
  /** Set once server.close has been issued; a retry must not close again. */
  serverClosed: boolean;
  /** Set only when the endpoint file is confirmed cleaned or proven foreign. */
  endpointCleaned: boolean;
  /** A stashed endpoint file awaiting restore-back or deletion, if any. */
  strandedStash: string | null;
  /** True when the stash holds a replacement file, not our own socket file. */
  restoreReplacement: boolean;
}

/**
 * Creates the role listener set without binding anything. Construction
 * validates the instance, credential lengths (via the credential module's
 * entrypoints the caller used), and endpoint resolution; `listen()` performs
 * runtime-directory creation, conservative stale-endpoint handling, and
 * binding, rolling back every partial bind on failure so a failed listen
 * never leaves one role accepting connections. `close()` reports bounded
 * cleanup failures instead of success and stays retryable until every
 * endpoint file is confirmed cleaned or proven foreign.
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
  if (
    options.handshakeTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.handshakeTimeoutMs) || options.handshakeTimeoutMs <= 0)
  ) {
    return transportFailure(
      'E_DAEMON_CONFIG',
      'the IPC handshake timeout configuration was rejected',
      'handshakeTimeoutMs',
    );
  }
  const numericOptions: readonly (readonly [string, number | undefined])[] = [
    ['maxConnectionsPerListener', options.maxConnectionsPerListener],
    ['maxFrameBytes', options.maxFrameBytes],
    ['maxPendingFramesPerConnection', options.maxPendingFramesPerConnection],
    ['probeTimeoutMs', options.probeTimeoutMs],
    ['failureFlushTimeoutMs', options.failureFlushTimeoutMs],
    ['responseFlushTimeoutMs', options.responseFlushTimeoutMs],
  ];
  for (const [field, value] of numericOptions) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      return transportFailure(
        'E_DAEMON_CONFIG',
        'the IPC listener configuration was rejected',
        field,
      );
    }
  }

  const maxConnections = options.maxConnectionsPerListener ?? 16;
  const bound: BoundListener[] = [];
  let state: 'created' | 'listening' | 'closing' | 'closed' = 'created';
  // Single-flight guard for close(): concurrent callers share one cleanup
  // attempt instead of racing server.close and endpoint removal.
  let closingPromise: Promise<DaemonResult<void>> | null = null;

  const cleanupOps: DaemonIpcCleanupOps = options.cleanupOps ?? {
    rename,
    unlink,
    removeEndpointFile: removeDaemonIpcEndpointFile,
  };

  const credentialFor = (role: DaemonIpcRole): Uint8Array =>
    role === 'agent' ? options.credentials.agent : (options.credentials.operator as Uint8Array);

  const endpointCleanupFailure = (): DaemonError => ({
    code: 'E_DAEMON_CONFIG',
    message: 'the IPC endpoint cleanup could not be completed',
    details: { field: 'endpointCleanup' },
    agentActions: ['operator-action'],
  });

  /**
   * Stashes whatever sits at a listener's endpoint path aside, BEFORE the
   * server close: Node's server close unlinks the socket path unconditionally,
   * which would delete a replacement file that is not ours. Our own socket
   * file is deleted afterwards, a replacement is renamed back untouched in
   * content. A stash that cannot happen (no file, no identity, or a failed
   * rename) leaves the close to unlink the path; the removal step afterwards
   * can then no longer distinguish replacement from ours, which is the
   * documented best-effort limit of this protection.
   */
  const stashListenerEndpoint = async (listener: BoundListener): Promise<void> => {
    if (listener.strandedStash !== null) {
      return;
    }
    if (listener.endpoint.platform !== 'posix' || listener.identity === null) {
      return;
    }
    const current = await daemonIpcEndpointIdentity(listener.endpoint);
    if (current === null) {
      return;
    }
    const candidate = `${listener.endpoint.path}.closing-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
    try {
      await cleanupOps.rename(listener.endpoint.path, candidate);
      listener.strandedStash = candidate;
      listener.restoreReplacement =
        current.dev !== listener.identity.dev || current.ino !== listener.identity.ino;
    } catch {
      // The stash could not happen; the server close will unlink the path.
    }
  };

  /**
   * Completes one listener's endpoint cleanup after the server close,
   * returning null when the file is confirmed gone or proven foreign, or the
   * bounded failure that blocked confirmation. A stashed replacement is
   * renamed back to its path; a stashed copy of our own socket file is
   * deleted. A stashed file that fails to complete is remembered so a retry
   * restores or deletes it instead of losing track of it.
   */
  const finishListenerEndpoint = async (listener: BoundListener): Promise<DaemonError | null> => {
    if (listener.strandedStash !== null) {
      try {
        if (listener.restoreReplacement) {
          await cleanupOps.rename(listener.strandedStash, listener.endpoint.path);
        } else {
          await cleanupOps.unlink(listener.strandedStash);
        }
        listener.strandedStash = null;
        return null;
      } catch {
        return endpointCleanupFailure();
      }
    }
    const removed = await cleanupOps.removeEndpointFile(listener.endpoint, listener.identity);
    return removed.ok ? null : removed.error;
  };

  /**
   * Closes the given listeners, reporting every cleanup failure that blocked
   * confirmation instead of swallowing it. The endpoint stash happens before
   * the server close, because the close unlinks the path unconditionally.
   * Listeners whose endpoint file is already confirmed cleaned are skipped,
   * so a retry redoes only the failed steps. Returns one error per
   * unconfirmed listener endpoint.
   */
  const closeBound = async (listeners: readonly BoundListener[]): Promise<DaemonError[]> => {
    const failures: DaemonError[] = [];
    for (const listener of listeners) {
      for (const session of listener.sessions) {
        await session.close();
      }
      if (!listener.serverClosed) {
        await stashListenerEndpoint(listener);
        listener.serverClosed = true;
        await new Promise<void>((resolveClose) => {
          listener.server.close(() => {
            resolveClose();
          });
        });
      }
      if (!listener.endpointCleaned) {
        const failure = await finishListenerEndpoint(listener);
        if (failure === null) {
          listener.endpointCleaned = true;
        } else {
          failures.push(failure);
        }
      }
    }
    return failures;
  };

  /**
   * Keeps the original bind failure but records that rollback cleanup could
   * not confirm endpoint removal. The message, code, and actions stay those
   * of the original failure; no path or credential appears in the note.
   */
  const withRollbackNote = (
    failure: DaemonResult<never>,
    rollbackFailures: readonly DaemonError[],
  ): DaemonResult<never> => {
    if (rollbackFailures.length === 0 || failure.ok) {
      return failure;
    }
    return daemonFailure(
      failure.error.code,
      failure.error.message,
      { ...failure.error.details, rollbackCleanup: 'incomplete' },
      failure.error.agentActions,
    );
  };

  const listen = async (): Promise<DaemonResult<void>> => {
    if (state === 'listening') {
      return transportFailure(
        'E_DAEMON_ALREADY_RUNNING',
        'the IPC listeners are already bound',
        'endpoint',
      );
    }
    if (state === 'closing') {
      return transportFailure('E_DAEMON_CONFIG', 'the IPC listener set is closing', 'endpoint');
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
        const rollback = await closeBound(newlyBound);
        return withRollbackNote(
          transportFailure(
            'E_DAEMON_ALREADY_RUNNING',
            'the IPC endpoint is already bound',
            'endpoint',
          ),
          rollback,
        );
      }
      if (probe.status === 'inconclusive') {
        const rollback = await closeBound(newlyBound);
        return withRollbackNote(
          transportFailure('E_DAEMON_CONFIG', 'the IPC endpoint state is inconclusive', 'endpoint'),
          rollback,
        );
      }
      if (probe.status === 'stale') {
        // The identity was captured before the probe connect; a replacement
        // that appeared since then fails this check and is left as found.
        const removed = await cleanupOps.removeEndpointFile(endpoint, probe.identity);
        if (!removed.ok) {
          const rollback = await closeBound(newlyBound);
          return withRollbackNote(removed, rollback);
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
          ...(options.handshakeTimeoutMs === undefined
            ? {}
            : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
          ...(options.failureFlushTimeoutMs === undefined
            ? {}
            : { failureFlushTimeoutMs: options.failureFlushTimeoutMs }),
          ...(options.responseFlushTimeoutMs === undefined
            ? {}
            : { responseFlushTimeoutMs: options.responseFlushTimeoutMs }),
          ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
        });
        sessions.add(session);
        void session.whenClosed.then(() => {
          sessions.delete(session);
        });
      });
      const listener: BoundListener = {
        endpoint,
        server,
        sessions,
        identity: null,
        serverClosed: false,
        endpointCleaned: false,
        strandedStash: null,
        restoreReplacement: false,
      };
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
        const rollback = await closeBound(newlyBound);
        return withRollbackNote(
          transportFailure('E_DAEMON_CONFIG', 'binding the IPC endpoint failed', 'endpoint'),
          rollback,
        );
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

  /**
   * Tears the listener set down. A cleanup failure never reports success:
   * the set stays in `closing` and a later close retries only the endpoints
   * whose files are not yet confirmed cleaned. Concurrent calls share one
   * attempt; the set reaches `closed` only when every endpoint file is
   * confirmed gone or proven to belong to someone else.
   */
  const close = async (): Promise<DaemonResult<void>> => {
    if (state === 'closed') {
      return daemonOk(undefined);
    }
    if (closingPromise !== null) {
      return closingPromise;
    }
    state = 'closing';
    const attempt = (async (): Promise<DaemonResult<void>> => {
      const failures = await closeBound(bound);
      if (failures.length > 0) {
        return { ok: false, error: failures[0] ?? endpointCleanupFailure() };
      }
      state = 'closed';
      bound.length = 0;
      return daemonOk(undefined);
    })();
    closingPromise = attempt;
    try {
      return await attempt;
    } finally {
      closingPromise = null;
    }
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
