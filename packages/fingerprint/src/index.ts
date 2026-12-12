/**
 * `@safepulse/fingerprint` — deterministic canonicalization, secret redaction,
 * salted equality, and payload digest computation.
 *
 * The root export is pure: it does not touch the filesystem, process, clock,
 * randomness, network, or environment. The Node digest adapter is exposed by the
 * separate `@safepulse/fingerprint/node` entrypoint.
 */

export {
  CANONICALIZATION_VERSION,
  FINGERPRINT_CONTRACT_ID,
  FINGERPRINT_ERROR_CODES,
  FINGERPRINT_PAYLOAD_STORAGES,
  FINGERPRINT_SCHEMA_VERSION,
  FINGERPRINT_SURFACES,
  MAX_CANONICAL_BYTES,
  MAX_PAYLOAD_DEPTH,
  MAX_REDACTION_NODES,
  MAX_REDACTION_RECORDS,
  REDACTION_POLICY_VERSION,
  SECRET_EQUALITY_POLICIES,
  type FingerprintErrorCode,
  type FingerprintPayloadStorage,
  type FingerprintSurface,
  type SecretEqualityPolicy,
} from './constants.js';

export {
  byteLengthOfUtf8,
  canonicalizeJson,
  type JsonArray,
  type JsonObject,
  type JsonValue,
} from './canonical.js';
export { isSha256Digest, isUint8Array, type DigestProvider } from './digest.js';
export {
  failure,
  ok,
  type DomainResult,
  type FingerprintError,
  type FingerprintErrorDetails,
} from './errors.js';
export {
  normalizeSurfacePayload,
  type CliPayloadInput,
  type HttpPayloadInput,
  type McpPayloadInput,
} from './surface.js';
export {
  classifyMutation,
  classifyMutationRequest,
  FALLTHROUGH_RULE_ID,
  isClassificationReasonCode,
  isMutationClass,
  CLASSIFICATION_REASON_CODES,
  CLASSIFICATION_VERSION,
  MUTATION_CLASSES,
  type ClassificationRequest,
  type ClassificationReasonCode,
  type McpClassificationManifest,
  type McpToolClassification,
  type MutationClass,
  type MutationClassification,
} from './classification.js';
export {
  redactPayload,
  secretKeyCategory,
  stringSecretCategory,
  REDACTION_CATEGORIES,
  type RedactionCategory,
  type RedactionOptions,
  type RedactionRecord,
  type RedactionSuccess,
} from './redaction.js';
export {
  fingerprintRequest,
  type FingerprintDependencies,
  type FingerprintRequest,
  type FingerprintSuccess,
} from './payload.js';
