/**
 * Frozen SafePulse intent-contract constants.
 *
 * This module is pure data. It must not import Node built-ins, read the clock,
 * derive randomness, or perform any I/O. Every value here is part of contract
 * version 1 and changing any of it requires a new matrix test and new contract
 * documents.
 */

/** Contract version stamped on every intent record and transition. */
export const INTENT_SCHEMA_VERSION = 1;

/** Version of the redaction policy referenced by redacted payload metadata. */
export const REDACTION_POLICY_VERSION = 1;

/** Every legal intent lifecycle state, in deterministic declaration order. */
export const INTENT_STATES = [
  'INTENT_PREPARED',
  'DISPATCHED',
  'FAILED_SAFE',
  'COMMITTED',
  'UNKNOWN_OUTCOME',
  'RECONCILED_COMMIT',
  'RECONCILED_ABSENT',
  'NEEDS_HUMAN_RESOLUTION',
  'ABORTED',
] as const;

export type IntentState = (typeof INTENT_STATES)[number];

/**
 * The complete legal transition matrix.
 *
 * Terminal states deliberately map to no successors, so any transition out of a
 * terminal state is rejected. The matrix is the only authority on legality;
 * timestamp and evidence checks are applied on top of it.
 */
export const LEGAL_TRANSITIONS: Readonly<Record<IntentState, readonly IntentState[]>> = {
  INTENT_PREPARED: ['DISPATCHED', 'FAILED_SAFE', 'UNKNOWN_OUTCOME'],
  DISPATCHED: ['COMMITTED', 'UNKNOWN_OUTCOME'],
  FAILED_SAFE: [],
  COMMITTED: [],
  UNKNOWN_OUTCOME: ['RECONCILED_COMMIT', 'RECONCILED_ABSENT', 'NEEDS_HUMAN_RESOLUTION'],
  RECONCILED_COMMIT: [],
  RECONCILED_ABSENT: [],
  NEEDS_HUMAN_RESOLUTION: ['RECONCILED_COMMIT', 'ABORTED'],
  ABORTED: [],
};

/** States from which no further transition is ever legal. */
export const TERMINAL_INTENT_STATES = [
  'FAILED_SAFE',
  'COMMITTED',
  'RECONCILED_COMMIT',
  'RECONCILED_ABSENT',
  'ABORTED',
] as const;

/** Terminal states that assert a mutation did land upstream. */
export const COMMITTED_TERMINAL_STATES = ['COMMITTED', 'RECONCILED_COMMIT'] as const;

/** Terminal states that assert a mutation did not land upstream. */
export const ABSENT_TERMINAL_STATES = ['RECONCILED_ABSENT'] as const;

/** Mutating operations supported by contract version 1. */
export const INTENT_OPERATIONS = [
  'create-pull-request',
  'push-git-refs',
  'apply-kubernetes-manifest',
  'delete-kubernetes-resource',
] as const;

export type IntentOperation = (typeof INTENT_OPERATIONS)[number];

/** Upstream adapters that own probe and dispatch behavior. */
export const INTENT_ADAPTERS = ['github', 'git', 'kubernetes'] as const;

export type IntentAdapter = (typeof INTENT_ADAPTERS)[number];

/** Interception surface through which an agent reached SafePulse. */
export const INTERCEPTION_SURFACES = ['mcp', 'cli', 'http'] as const;

export type InterceptionSurface = (typeof INTERCEPTION_SURFACES)[number];

/** Who produced reconciliation evidence. Automation never proves absence alone. */
export const EVIDENCE_PROVENANCE = ['AUTOMATED_PROBE', 'HUMAN_CONFIRMATION'] as const;

export type EvidenceProvenance = (typeof EVIDENCE_PROVENANCE)[number];

/** Adapter-defined absence classifications. */
export const ABSENCE_CLASSIFICATIONS = [
  'NOT_FOUND',
  'RESOURCE_ABSENT',
  'REF_NOT_FOUND',
  'EMPTY_LIST',
] as const;

export type AbsenceClassification = (typeof ABSENCE_CLASSIFICATIONS)[number];

/**
 * Reasons a read-only reconciliation probe was inconclusive. None of these may
 * ever be treated as proof that a mutation did not land.
 */
export const INCONCLUSIVE_REASONS = [
  'RATE_LIMITED_429',
  'TIMEOUT',
  'SOCKET_RESET',
  'UNAUTHORIZED_OR_FORBIDDEN',
  'PERMISSION_DENIED',
  'STALE_RESPONSE',
  'MISSING_REQUIRED_ANCHOR',
  'RECONCILER_FAILURE',
] as const;

export type InconclusiveReason = (typeof INCONCLUSIVE_REASONS)[number];

/**
 * Inconclusive reasons that can never carry an upstream HTTP status code, so a
 * recorded status for these reasons is rejected as unverifiable metadata.
 */
export const INCONCLUSIVE_REASONS_WITHOUT_UPSTREAM_STATUS = [
  'TIMEOUT',
  'SOCKET_RESET',
  'STALE_RESPONSE',
  'MISSING_REQUIRED_ANCHOR',
  'RECONCILER_FAILURE',
] as const;

/** Machine-readable state reasons. Bounded detail text is a separate field. */
export const STATE_REASON_CODES = [
  'DISPATCH_REQUESTED',
  'PRE_DISPATCH_POLICY_DENIED',
  'CRASH_INTERRUPTED',
  'CANCELLED_IN_FLIGHT',
  'COMMAND_FAILED_NONZERO',
  'DISPATCH_SUCCEEDED',
  'RECONCILED_COMMIT_OBSERVED',
  'RECONCILED_ABSENT_OBSERVED',
  'RECONCILIATION_INCONCLUSIVE',
  'HUMAN_RESOLUTION_REQUIRED',
  'PARTIAL_TARGET_OUTCOME',
  'HUMAN_RESOLVED',
  'RETRY_AUTHORIZED_BY_OPERATOR',
  'ABORTED_BY_OPERATOR',
] as const;

export type StateReasonCode = (typeof STATE_REASON_CODES)[number];

/** Outcomes an operator may record when resolving an unknown intent. */
export const RESOLUTION_OUTCOMES = ['RECONCILED_COMMIT', 'ABORTED'] as const;

export type ResolutionOutcome = (typeof RESOLUTION_OUTCOMES)[number];

/** Conservative next actions SafePulse hands back to the calling agent. */
export const AGENT_ACTIONS = [
  'none',
  'amend-intent',
  'reconcile-read-only',
  'await-human-resolution',
  'request-retry-authorization',
  'create-superseding-intent',
  'abandon-intent',
] as const;

export type AgentAction = (typeof AGENT_ACTIONS)[number];

/** Bounds that keep every persisted record small and cheap to scan. */
export const SCHEMA_LIMITS = {
  identifierMinLength: 8,
  identifierMaxLength: 64,
  naturalKeyMinLength: 3,
  naturalKeyMaxLength: 128,
  evidenceReferenceMaxLength: 96,
  safeMessageMaxLength: 200,
  justificationMaxLength: 500,
  maxTargetsPerIntent: 32,
  maxTargetEvidenceRefs: 8,
  maxEvidenceEntries: 8,
  maxResolutionEntries: 8,
  maxErrorDetailEntries: 8,
  maxErrorDetailKeyLength: 64,
  maxErrorDetailValueLength: 120,
  maxAgentActionsPerError: 4,
} as const;

/** Stable identifiers of the generated contract documents. */
export const CONTRACT_IDS = {
  intent: 'safepulse.intent.v1',
  transition: 'safepulse.transition.v1',
} as const;

/** Base URI used by generated contract documents. */
export const CONTRACT_BASE_URI = 'https://safepulse.dev/contracts/';

/**
 * Bounds shared by the JSON Schema draft selection in the generator. The
 * generator emits Draft 2020-12 so that `propertyNames` and `oneOf` are
 * representable without vendor substitutions.
 */
export const CONTRACT_JSON_SCHEMA_DRAFT = '2020-12' as const;
