/**
 * Public fingerprint orchestration for version 1.
 *
 * The request is normalized to a canonicalizable representation, redacted,
 * canonicalized, hashed, and returned with bounded metadata. No canonical
 * payload containing redaction markers is persisted from this package.
 */

import { canonicalizeJson, byteLengthOfUtf8 } from './canonical.js';
import {
  CANONICALIZATION_VERSION,
  FINGERPRINT_SCHEMA_VERSION,
  FINGERPRINT_SURFACES,
  isSecretEqualityPolicy,
  MAX_CANONICAL_BYTES,
  MAX_REDACTION_RECORDS,
  REDACTION_POLICY_VERSION,
  type FingerprintPayloadStorage,
  type FingerprintSurface,
  type SecretEqualityPolicy,
} from './constants.js';
import { type DigestProvider, isSha256Digest } from './digest.js';
import { failure, ok, type DomainResult } from './errors.js';
import { redactPayload, type RedactionRecord } from './redaction.js';
import { normalizeSurfacePayload } from './surface.js';

export interface FingerprintRequest {
  readonly surface: FingerprintSurface;
  readonly payload: unknown;
  readonly adapter?: string | null;
  readonly operation?: string | null;
}

export interface FingerprintDependencies {
  readonly digestProvider: DigestProvider;
  readonly machineSalt?: Uint8Array;
  readonly secretEqualityPolicy?: SecretEqualityPolicy;
}

export interface FingerprintSuccess {
  readonly schemaVersion: number;
  readonly canonicalizationVersion: number;
  readonly redactionPolicyVersion: number;
  readonly surface: FingerprintSurface;
  readonly adapter: string | null;
  readonly operation: string | null;
  readonly payloadStorage: FingerprintPayloadStorage;
  readonly payloadSha256: string;
  readonly byteLength: number;
  readonly redactions: readonly RedactionRecord[];
}

function boundedText(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null;
}

export async function fingerprintRequest(
  request: FingerprintRequest,
  dependencies: FingerprintDependencies,
): Promise<DomainResult<FingerprintSuccess>> {
  if (!FINGERPRINT_SURFACES.includes(request.surface)) {
    return failure('E_SCHEMA_CONSTRAINT', 'unsupported fingerprint surface');
  }

  const normalized = normalizeSurfacePayload(request.surface, request.payload);
  if (!normalized.ok) {
    return normalized;
  }

  const adapter = boundedText(request.adapter ?? null);
  const operation = boundedText(request.operation ?? null);
  if (request.adapter !== undefined && request.adapter !== null && adapter === null) {
    return failure('E_SCHEMA_CONSTRAINT', 'adapter is too long or invalid');
  }
  if (request.operation !== undefined && request.operation !== null && operation === null) {
    return failure('E_SCHEMA_CONSTRAINT', 'operation is too long or invalid');
  }

  const policyInput: unknown = dependencies.secretEqualityPolicy ?? 'hmac';
  if (!isSecretEqualityPolicy(policyInput)) {
    return failure('E_SCHEMA_CONSTRAINT', 'unsupported secret equality policy');
  }
  const policy: SecretEqualityPolicy = policyInput;

  const redacted = await redactPayload(normalized.value, {
    digestProvider: dependencies.digestProvider,
    ...(dependencies.machineSalt === undefined ? {} : { machineSalt: dependencies.machineSalt }),
    secretEqualityPolicy: policy,
    // The HTTP surface's normalized `query` object carries query-parameter
    // names (e.g. `sig`); redact them as query material, not field names.
    ...(request.surface === 'http' ? { redactHttpQueryKeys: true } : {}),
  });
  if (!redacted.ok) {
    return redacted;
  }

  const canonical = canonicalizeJson(redacted.value.value);
  if (!canonical.ok) {
    return canonical;
  }
  if (byteLengthOfUtf8(canonical.value) > MAX_CANONICAL_BYTES) {
    return failure('E_PAYLOAD_TOO_LARGE', 'canonical payload exceeds byte limit', {
      limit: MAX_CANONICAL_BYTES,
    });
  }

  let payloadSha256: string;
  try {
    payloadSha256 = await dependencies.digestProvider.sha256(
      new TextEncoder().encode(canonical.value),
    );
  } catch {
    return failure('E_SCHEMA_CONSTRAINT', 'digest provider failed while hashing the payload');
  }
  if (!isSha256Digest(payloadSha256)) {
    return failure('E_SCHEMA_CONSTRAINT', 'digest provider returned an invalid SHA-256 digest');
  }
  if (redacted.value.redactions.length > MAX_REDACTION_RECORDS) {
    return failure('E_REDACTION_REQUIRED', 'payload has too many redactions', {
      count: redacted.value.redactions.length,
      limit: MAX_REDACTION_RECORDS,
    });
  }

  return ok({
    schemaVersion: FINGERPRINT_SCHEMA_VERSION,
    canonicalizationVersion: CANONICALIZATION_VERSION,
    redactionPolicyVersion: REDACTION_POLICY_VERSION,
    surface: request.surface,
    adapter,
    operation,
    payloadStorage:
      redacted.value.redactions.length > 0 ? ('redacted' as const) : ('none' as const),
    payloadSha256,
    byteLength: byteLengthOfUtf8(canonical.value),
    redactions: redacted.value.redactions,
  });
}
