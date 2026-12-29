/**
 * `@safepulse/daemon/node-ipc` — Node IPC transport primitives (E3.2+).
 *
 * This entrypoint owns sockets, credential files, endpoint binding, framing,
 * and the client connection. Dispatching validated operations onto the
 * coordinator and binding listeners into its lifecycle live in the Node store
 * adapter, which reaches these primitives through this module's internal
 * exports; neither is re-exported here. Nothing here is reachable from the
 * pure root export.
 */

export {
  DAEMON_IPC_MAX_FRAME_BYTES,
  DAEMON_IPC_MAX_RETAINED_BYTES,
  DaemonIpcFrameDecoder,
  encodeDaemonIpcFrame,
  type DaemonIpcBoundedPushResult,
  type DaemonIpcFrameDecoderOptions,
} from './node-ipc-framing.js';
export {
  daemonIpcCredentialsEqual,
  decodeDaemonIpcCredentialText,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
  loadDaemonIpcCredentialFile,
  loadDaemonIpcCredentialFiles,
  writeDaemonIpcCredentialFile,
  type DaemonIpcCredentialFileOptions,
  type DaemonIpcCredentialFiles,
  type DaemonIpcCredentials,
} from './node-ipc-credentials.js';
export {
  DAEMON_IPC_POSIX_SOCKET_PATH_MAX_BYTES,
  daemonIpcEndpointIdentity,
  ensureDaemonIpcRuntimeDirectory,
  probeDaemonIpcEndpoint,
  probeDaemonIpcEndpointDetailed,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
  type DaemonIpcEndpoint,
  type DaemonIpcEndpointIdentity,
  type DaemonIpcEndpointOptions,
  type DaemonIpcEndpointProbe,
  type DaemonIpcEndpointStatus,
  type DaemonIpcPlatformKind,
  type DaemonIpcProbeOptions,
} from './node-ipc-endpoints.js';
export {
  DAEMON_IPC_MAX_PENDING_FRAMES_PER_CONNECTION,
  DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS,
  DAEMON_IPC_RESPONSE_FLUSH_TIMEOUT_MS,
  createDaemonIpcListenerSet,
  serveDaemonIpcConnection,
  type DaemonIpcCleanupOps,
  type DaemonIpcConnectionOptions,
  type DaemonIpcConnectionSession,
  type DaemonIpcHandlerContext,
  type DaemonIpcListenerSet,
  type DaemonIpcListenerSetOptions,
  type DaemonIpcRequestHandler,
} from './node-ipc-server.js';
export {
  connectDaemonIpcClient,
  type DaemonIpcClient,
  type DaemonIpcClientOptions,
} from './node-ipc-client.js';
export { type DaemonIpcTimerScheduler } from './node-ipc-timers.js';
