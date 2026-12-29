/**
 * `@safepulse/daemon` — the coordinator lifecycle, pure root.
 *
 * Everything here is host-free: no Node built-in, no clock, no randomness, no
 * filesystem, no network, no SQLite. The types, the admission model, the
 * outstanding-dispatch set, and the bounded error envelope are decisions about
 * what is legal, and every one of them is testable without opening a database.
 *
 * The store-backed coordinator lives behind `@safepulse/daemon/node`. That split is
 * enforced by an import-graph walk over this file in `purity.test.ts`, not by a
 * filename allowlist, because an allowlist can be widened quietly.
 */

export type {
  DaemonLifecycle,
  DaemonStartupPhase,
  LeaseHealth,
  LifecycleHealth,
  DaemonStatus,
  CoordinatorContext,
  StorePhase,
} from './lifecycle-types.js';

export {
  admit,
  DAEMON_ACTIONS,
  DAEMON_EVENTS,
  coordinatorContext,
  initialState,
  initialStatus,
  projectStatus,
  transition,
  type AdmissionDecision,
  type AttemptDisposition,
  type AttemptKind,
  type AttemptPhase,
  type AttemptState,
  type CoordinatorEffect,
  type CoordinatorState,
  type HeartbeatState,
  type ListenerState,
  type RecoveryState,
  type StoreState,
  type DaemonAction,
  type DaemonEvent,
} from './lifecycle-model.js';
export {
  AGENT_IPC_OPERATIONS,
  OPERATOR_IPC_OPERATIONS,
  DAEMON_IPC_OPERATIONS,
  DAEMON_IPC_HOST_ONLY_OPERATIONS,
  DAEMON_IPC_PROTOCOL_VERSION,
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_CREDENTIAL_BYTES,
  DAEMON_IPC_CREDENTIAL_TEXT_LENGTH,
  DAEMON_IPC_INSTANCE_MAX_LENGTH,
  DAEMON_IPC_RESERVED_REQUEST_ID,
  daemonIpcEndpointBaseName,
  daemonIpcFailureResponse,
  daemonIpcOperationClass,
  daemonIpcSuccessResponse,
  daemonIpcUnknownOutcomeResponse,
  isDaemonIpcInstanceName,
  isDaemonIpcOperationForRole,
  isDaemonIpcRequestId,
  parseDaemonIpcHandshake,
  parseDaemonIpcRequest,
  parseDaemonIpcResponse,
  type AgentIpcOperation,
  type DaemonIpcArgsByOperation,
  type DaemonIpcErrorEnvelope,
  type DaemonIpcHandshake,
  type DaemonIpcOperation,
  type DaemonIpcOperationClass,
  type DaemonIpcParsedRequest,
  type DaemonIpcRequest,
  type DaemonIpcResponse,
  type DaemonIpcRole,
  type OperatorIpcOperation,
} from './protocol.js';
export { createOutstandingSet, type OutstandingSet, type OutstandingEntry } from './outstanding.js';
export {
  DAEMON_ERROR_CODES,
  daemonFailure,
  daemonOk,
  type AgentAction,
  type CoordinatorError,
  type CoordinatorResult,
  type DaemonError,
  type DaemonErrorCode,
  type DaemonResult,
} from './errors.js';
