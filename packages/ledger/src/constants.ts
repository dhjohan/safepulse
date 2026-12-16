/**
 * Frozen constants for the SafePulse durable intent ledger, version 1.
 *
 * This module is pure data. It must not import Node built-ins, read the clock,
 * derive randomness, or perform I/O.
 *
 * The ledger stores intents; it does not decide policy. Every state change it
 * accepts has already been validated by `@safepulse/schema`, and every stored
 * invariant is the intent contract's invariant.
 */

/** Version stamped on the ledger storage contract and its schema. */
export const LEDGER_SCHEMA_VERSION = 5;

/** Version of the write-ahead dispatch protocol documented in ledger-v1.md. */
export const DISPATCH_PROTOCOL_VERSION = 1;

/**
 * Operations an agent may invoke.
 *
 * These may create work, record observations, and request dispatch. They can
 * never settle an operator decision, consume a retry authorization, or run
 * maintenance.
 */
export const AGENT_LEDGER_OPERATIONS = [
  'prepareIntent',
  'getIntent',
  'recordDispatchStart',
  'commitDispatchedIntent',
  'markFailedSafe',
  'markUnknownOutcome',
  'recordInconclusiveProbe',
  'reconcileCommit',
  'reconcileAbsent',
  'applyTargetEvidence',
  'evaluateIntentCollision',
  'listClaims',
] as const;

export type AgentLedgerOperation = (typeof AGENT_LEDGER_OPERATIONS)[number];

/**
 * Operations only an operator may invoke.
 *
 * Resolution, retry authorization, recovery, and retention are separated here
 * in the type system so that a future authenticated daemon boundary has a
 * definition to enforce rather than a convention to rediscover.
 */
export const OPERATOR_LEDGER_OPERATIONS = [
  'requestHumanResolution',
  'resolveHuman',
  'registerRetryAuthorization',
  'createSupersedingIntent',
  'runRecovery',
  'runRetention',
  'inspectIntegrity',
] as const;

export type OperatorLedgerOperation = (typeof OPERATOR_LEDGER_OPERATIONS)[number];

/** How a stored natural-key claim constrains a future candidate intent. */
export const NATURAL_KEY_CLAIM_DISPOSITIONS = [
  'UNRESOLVED',
  'COMMITTED',
  'REQUIRES_AUTHORIZATION',
] as const;

export type NaturalKeyClaimDisposition = (typeof NATURAL_KEY_CLAIM_DISPOSITIONS)[number];

/** Bounds that keep stored and reported metadata small. */
export const LEDGER_LIMITS = {
  maxErrorDetailEntries: 8,
  maxErrorDetailKeyLength: 64,
  maxErrorDetailValueLength: 120,
  maxErrorMessageLength: 200,
  maxReportProblems: 32,
  maxRetentionBatchSize: 500,
} as const;

/** True when `value` is a supported claim disposition. */
export function isNaturalKeyClaimDisposition(value: unknown): value is NaturalKeyClaimDisposition {
  return NATURAL_KEY_CLAIM_DISPOSITIONS.some((candidate) => candidate === value);
}
