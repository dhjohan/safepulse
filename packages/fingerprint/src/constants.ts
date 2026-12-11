/**
 * Frozen constants for the fingerprint/redaction contract version 1.
 *
 * This module is pure data. It must not import Node built-ins, read the clock,
 * derive randomness, or perform I/O. Every value here is part of contract
 * version 1; changing any value requires a new version, not silent mutation.
 */

/** Version stamped on every fingerprint result. */
export const FINGERPRINT_SCHEMA_VERSION = 1;

/** Version of the canonical form used before hashing. */
export const CANONICALIZATION_VERSION = 1;

/** Version of the redaction policy used before persistence. */
export const REDACTION_POLICY_VERSION = 1;

/** Supported interception surfaces. */
export const FINGERPRINT_SURFACES = ['cli', 'mcp', 'http'] as const;

export type FingerprintSurface = (typeof FINGERPRINT_SURFACES)[number];

/** Payload storage classes accepted by the intent payload contract. */
export const FINGERPRINT_PAYLOAD_STORAGES = ['none', 'redacted'] as const;

export type FingerprintPayloadStorage = (typeof FINGERPRINT_PAYLOAD_STORAGES)[number];

/** How detected secrets contribute equality without exposing their values. */
export const SECRET_EQUALITY_POLICIES = ['hmac', 'omit'] as const;

export type SecretEqualityPolicy = (typeof SECRET_EQUALITY_POLICIES)[number];

/** Runtime guard used at every hostile-input boundary. */
export function isSecretEqualityPolicy(value: unknown): value is SecretEqualityPolicy {
  return value === 'hmac' || value === 'omit';
}

/** Stable error codes for fingerprint and redaction failures. */
export const FINGERPRINT_ERROR_CODES = [
  'E_SCHEMA_CONSTRAINT',
  'E_UNSUPPORTED_PAYLOAD',
  'E_CANONICALIZATION',
  'E_REDACTION_REQUIRED',
  'E_REDACTION_SALT_REQUIRED',
  'E_PAYLOAD_TOO_LARGE',
] as const;

export type FingerprintErrorCode = (typeof FINGERPRINT_ERROR_CODES)[number];

/** Maximum accepted JSON nesting depth. */
export const MAX_PAYLOAD_DEPTH = 64;

/** Maximum accepted canonical byte length. */
export const MAX_CANONICAL_BYTES = 64 * 1024;

/** Maximum redaction records reported for one request. */
export const MAX_REDACTION_RECORDS = 128;

/** Maximum nodes visited during redaction to prevent unbounded work. */
export const MAX_REDACTION_NODES = 4096;

/** Stable identifier of the generated fingerprint document. */
export const FINGERPRINT_CONTRACT_ID = 'safepulse.fingerprint.v1';
