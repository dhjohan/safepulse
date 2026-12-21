/**
 * Ledger data types for version 1.
 *
 * These types describe what the store returns and what callers must supply.
 * They are deliberately free of storage details: no SQL, no file paths, no
 * connection handles, and no database-specific error values appear here.
 */

import type {
  AgentIdentity,
  Identifier,
  IntentAdapter,
  IntentOperation,
  IntentPayload,
  IntentRecord,
  IntentState,
  InterceptionSurface,
  NaturalKey,
  ReconciliationEvidence,
  ResolutionRecord,
  RetryAuthorization,
  Target,
  UtcTimestamp,
} from '@safepulse/schema';

/**
 * Monotonic per-intent storage version.
 *
 * This is not the intent contract version. It exists so a concurrent writer
 * cannot silently overwrite a record it did not read, and it is the only
 * optimistic-concurrency token in the ledger.
 */
export type RecordVersion = number;

/** True when `value` is a usable record version. */
export function isRecordVersion(value: unknown): value is RecordVersion {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** A stored intent together with its storage version. */
export interface LedgerIntent {
  readonly record: IntentRecord;
  readonly recordVersion: RecordVersion;
}

/** A stored natural-key claim. */
export interface LedgerClaim {
  readonly naturalKey: NaturalKey;
  readonly intentId: Identifier;
  readonly targetId: Identifier;
  readonly disposition: import('./constants.js').NaturalKeyClaimDisposition;
  readonly updatedAt: UtcTimestamp;
}

/** Where a retry authorization stands. */
export interface LedgerRetryAuthorization {
  readonly authorization: RetryAuthorization;
  readonly consumedByIntentId: Identifier | null;
}

/* ------------------------------------------------------------------ *
 * Agent requests
 * ------------------------------------------------------------------ */

export interface PrepareIntentRequest {
  /** A fully formed `INTENT_PREPARED` candidate. */
  readonly candidate: IntentRecord;
}

export interface GetIntentRequest {
  readonly intentId: Identifier;
}

export interface RecordDispatchStartRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly dispatchedAt: UtcTimestamp;
}

export interface CommitRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly occurredAt: UtcTimestamp;
  readonly detail?: string | null | undefined;
}

export interface UnknownOutcomeCommandRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly occurredAt: UtcTimestamp;
  readonly cause: import('@safepulse/schema').UnknownOutcomeCause;
  readonly detail?: string | null | undefined;
}

export interface EvidenceCommandRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly evidence: ReconciliationEvidence;
  readonly occurredAt: UtcTimestamp;
  readonly detail?: string | null | undefined;
}

export interface TargetEvidenceCommandRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly naturalKey: NaturalKey;
  readonly evidence: ReconciliationEvidence;
  readonly occurredAt: UtcTimestamp;
}

/** Why a candidate natural key is blocked. */
export interface CollisionBlocker {
  readonly naturalKey: NaturalKey;
  readonly intentId: Identifier;
  readonly state: IntentState;
  readonly code: import('./errors.js').LedgerErrorCode;
}

export interface CollisionQueryRequest {
  readonly candidateNaturalKeys: readonly NaturalKey[];
  /** Operator grant being presented for a denied-or-absent target. */
  readonly authorization?: RetryAuthorization | undefined;
}

export interface CollisionDecision {
  readonly allowed: boolean;
  readonly blockers: readonly CollisionBlocker[];
}

/* ------------------------------------------------------------------ *
 * Operator requests
 * ------------------------------------------------------------------ */

export interface HumanResolutionCommandRequest {
  readonly intentId: Identifier;
  readonly expectedRecordVersion: RecordVersion;
  readonly resolution: ResolutionRecord;
  readonly occurredAt: UtcTimestamp;
}

export interface RetryAuthorizationCommandRequest {
  readonly authorization: RetryAuthorization;
}

export interface SupersedingIntentCommandRequest {
  readonly authorization: RetryAuthorization;
  readonly originalIntentId: Identifier;
  readonly intentId: Identifier;
  readonly operation: IntentOperation;
  readonly surface: InterceptionSurface;
  readonly agent: AgentIdentity;
  readonly payload: IntentPayload;
  readonly targets: readonly Target[];
  readonly createdAt: UtcTimestamp;
}

export interface RecoveryRequest {
  readonly recoveredAt: UtcTimestamp;
}

export interface RecoveryReport {
  readonly recoveredIntentIds: readonly Identifier[];
  readonly unchangedIntentCount: number;
}

export interface RetentionPolicy {
  readonly retainedAt: UtcTimestamp;
  /** Maximum age for compactable terminal records (`FAILED_SAFE`, `RECONCILED_ABSENT`, `ABORTED`). */
  readonly maxFailedSafeAgeDays: number;
  readonly batchSize: number;
}

export interface RetentionReport {
  readonly compactedIntentIds: readonly Identifier[];
  readonly remainingEligibleCount: number;
}

export interface IntegrityProblem {
  readonly intentId: Identifier | null;
  readonly problem: string;
}

export interface IntegrityReport {
  readonly ok: boolean;
  readonly intentCount: number;
  readonly claimCount: number;
  /** Compacted `FAILED_SAFE` identities retained as audit tombstones. */
  readonly tombstoneCount: number;
  readonly problems: readonly IntegrityProblem[];
}

/** Engine identity recorded by the storage adapter, for diagnosis only. */
export interface LedgerEngineInfo {
  readonly engine: string;
  readonly engineVersion: string;
  readonly schemaVersion: number;
  readonly dispatchProtocolVersion: number;
}

/** Adapter capability not modelled as an intent field. */
export type LedgerAdapterName = IntentAdapter;
