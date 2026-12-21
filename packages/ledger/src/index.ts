/**
 * `@safepulse/ledger` — durable intent storage contract.
 *
 * This package owns the write-ahead intent ledger. It stores intents, claims,
 * evidence, and retry authorizations, and it keeps the durability ordering that
 * makes an ambiguous external mutation recoverable as unknown rather than
 * silently unsent.
 *
 * The root export is pure: no Node built-ins, no filesystem, no process, no
 * clock, no randomness, no network, and no environment access. The SQLite
 * engine is introduced behind a separate `@safepulse/ledger/node` entrypoint,
 * which is the only place allowed to touch a file.
 *
 * The root export is the pure storage contract. The SQLite implementation is
 * available from `@safepulse/ledger/node` and remains outside the root export.
 */

export {
  AGENT_LEDGER_OPERATIONS,
  DISPATCH_PROTOCOL_VERSION,
  isNaturalKeyClaimDisposition,
  LEDGER_LIMITS,
  LEDGER_SCHEMA_VERSION,
  NATURAL_KEY_CLAIM_DISPOSITIONS,
  OPERATOR_LEDGER_OPERATIONS,
  type AgentLedgerOperation,
  type NaturalKeyClaimDisposition,
  type OperatorLedgerOperation,
} from './constants.js';

export {
  createLedgerError,
  fromSchemaError,
  isLedgerErrorCode,
  isLedgerStorageErrorCode,
  LEDGER_STORAGE_ERROR_CODES,
  ok,
  failure,
  type LedgerError,
  type LedgerErrorCode,
  type LedgerErrorDetails,
  type LedgerErrorInput,
  type LedgerResult,
  type LedgerStorageErrorCode,
} from './errors.js';

export {
  DISPATCH_PROTOCOL_STEPS,
  mayInvokeExternalMutation,
  requiresRecovery,
  UNFINISHED_DISPATCH_STATES,
  type DispatchProtocolStep,
  type UnfinishedDispatchState,
} from './dispatch-protocol.js';

export { claimDispositionFor } from './claims.js';

export {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_OWNERSHIP_TTL_MS,
  isValidHeartbeatCadence,
  type OwnershipLease,
  type OwnershipOptions,
} from './ownership-types.js';

export {
  isRecordVersion,
  type CollisionBlocker,
  type CollisionDecision,
  type CollisionQueryRequest,
  type CommitRequest,
  type EvidenceCommandRequest,
  type GetIntentRequest,
  type HumanResolutionCommandRequest,
  type IntegrityProblem,
  type IntegrityReport,
  type LedgerAdapterName,
  type LedgerClaim,
  type LedgerEngineInfo,
  type LedgerIntent,
  type LedgerRetryAuthorization,
  type PrepareIntentRequest,
  type RecordDispatchStartRequest,
  type RecordVersion,
  type RecoveryReport,
  type RecoveryRequest,
  type RetentionPolicy,
  type RetentionReport,
  type RetryAuthorizationCommandRequest,
  type SupersedingIntentCommandRequest,
  type TargetEvidenceCommandRequest,
  type UnknownOutcomeCommandRequest,
} from './types.js';

export {
  unwrap,
  unwrapError,
  type AgentLedgerPort,
  type LedgerEngineDescriptor,
  type LedgerStore,
  type OperatorLedgerPort,
} from './ports.js';
