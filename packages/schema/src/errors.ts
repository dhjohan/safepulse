/**
 * Stable SafePulse error codes and the serializable error envelope.
 *
 * Errors are values, not thrown exceptions. Expected domain failures return a
 * discriminated result so an agent can act on a code without parsing prose.
 * Serialization is deliberately lossy: no stack traces, no raw payloads, no
 * upstream response bodies, and no arbitrary exception values.
 */

import type { ZodError } from 'zod';
import { z } from 'zod';

import { AGENT_ACTIONS, SCHEMA_LIMITS, type AgentAction } from './constants.js';

/** Every stable error code SafePulse can report. */
export const SCHEMA_ERROR_CODES = [
  'E_SCHEMA_VALIDATION',
  'E_INVALID_STATE_TRANSITION',
  'E_UNKNOWN_OUTCOME',
  'E_INFLIGHT_MUTATION',
  'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
  'E_ALREADY_COMMITTED',
  'E_RECONCILIATION_REQUIRED',
  'E_HUMAN_RESOLUTION_REQUIRED',
  'E_RETRY_NOT_AUTHORIZED',
  'E_PARTIAL_TARGET_OUTCOME',
] as const;

export type SchemaErrorCode = (typeof SCHEMA_ERROR_CODES)[number];

/** Printable ASCII, no control characters, bounded length. */
export const SAFE_TEXT_REGEX = /^[\x20-\x7E]*$/;

/** Agent action vocabulary. */
export const AgentActionSchema = z.enum(AGENT_ACTIONS);

/**
 * Detail keys are either plain identifiers or validation paths produced by
 * `describeIssuePath` (`$`, `$.state`, `$.evidence.0`), so both shapes are
 * accepted; both are printable ASCII and stay safe to log verbatim.
 */
export const DETAIL_KEY_REGEX = /^(?:\$|\$\.[a-zA-Z0-9._-]+|[a-zA-Z][a-zA-Z0-9._-]*)$/;

export const DetailKeySchema = z
  .string()
  .min(1)
  .max(SCHEMA_LIMITS.maxErrorDetailKeyLength)
  .regex(DETAIL_KEY_REGEX);

export const DetailValueSchema = z
  .string()
  .min(1)
  .max(SCHEMA_LIMITS.maxErrorDetailValueLength)
  .regex(SAFE_TEXT_REGEX);

/** Detail bucket. Bounded on key, value, and entry count. */
export const ErrorDetailsSchema = z
  .record(DetailKeySchema, DetailValueSchema)
  .refine(
    (details) => Object.keys(details).length <= SCHEMA_LIMITS.maxErrorDetailEntries,
    'error detail buckets are bounded',
  );

/**
 * The serialized error envelope. Strict so that no extra field (a stack, a raw
 * header, a connection string) can ever be attached to a reported failure.
 */
export const SchemaErrorSchema = z.strictObject({
  code: z.enum(SCHEMA_ERROR_CODES),
  message: z.string().min(1).max(SCHEMA_LIMITS.safeMessageMaxLength).regex(SAFE_TEXT_REGEX),
  details: ErrorDetailsSchema,
  agentActions: z.array(AgentActionSchema).max(SCHEMA_LIMITS.maxAgentActionsPerError),
});

export type SchemaError = z.infer<typeof SchemaErrorSchema>;

/** Discriminated result used for every expected domain outcome. */
export type DomainResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: SchemaError };

/** Successful result carrying a value. */
export function ok<T>(value: T): DomainResult<T> {
  return { ok: true, value };
}

/** Failed result carrying a stable error envelope. */
export function failure(error: SchemaError): DomainResult<never> {
  return { ok: false, error };
}

/** Successful result for operations whose only value is the decision itself. */
export function okVoid(): DomainResult<void> {
  return ok(undefined);
}

/** Input for building an error envelope. */
export interface SchemaErrorInput {
  readonly code: SchemaErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, string>> | undefined;
  readonly agentActions?: readonly AgentAction[] | undefined;
}

function normalizeDetails(
  details: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (details === undefined) {
    return {};
  }
  const normalized: Record<string, string> = {};
  const entries = Object.entries(details);
  for (const [key, value] of entries.slice(0, SCHEMA_LIMITS.maxErrorDetailEntries)) {
    normalized[key.slice(0, SCHEMA_LIMITS.maxErrorDetailKeyLength)] = value.slice(
      0,
      SCHEMA_LIMITS.maxErrorDetailValueLength,
    );
  }
  return normalized;
}

/** Builds a bounded, serialization-safe error envelope. */
export function createSchemaError(input: SchemaErrorInput): SchemaError {
  return {
    code: input.code,
    message: input.message.slice(0, SCHEMA_LIMITS.safeMessageMaxLength),
    details: normalizeDetails(input.details),
    agentActions: [...(input.agentActions ?? [])].slice(0, SCHEMA_LIMITS.maxAgentActionsPerError),
  };
}

function describePathSegment(segment: string | number | symbol): string {
  if (typeof segment === 'number') {
    return String(segment);
  }
  if (typeof segment === 'symbol') {
    return 'symbol';
  }
  return segment;
}

function describeIssuePath(path: readonly (string | number | symbol)[]): string {
  const parts = path.map(describePathSegment);
  return parts.length === 0 ? '$' : `$.${parts.join('.')}`;
}

/**
 * Maps a validation failure onto the envelope. Only issue codes and bounded
 * paths are copied; no raw input value is ever transferred.
 */
export function createValidationError(error: ZodError): SchemaError {
  const details: Record<string, string> = {};
  const issues = error.issues.slice(0, SCHEMA_LIMITS.maxErrorDetailEntries);
  for (const issue of issues) {
    const key = describeIssuePath(issue.path);
    details[key.slice(0, SCHEMA_LIMITS.maxErrorDetailKeyLength)] = issue.code;
  }
  return createSchemaError({
    code: 'E_SCHEMA_VALIDATION',
    message: 'value does not satisfy the intent contract',
    details,
    agentActions: ['amend-intent'],
  });
}

/**
 * Serializes an error envelope for transport. The output is plain JSON with a
 * fixed field order and never contains runtime object graphs.
 */
export function serializeSchemaError(error: SchemaError): string {
  return JSON.stringify({
    code: error.code,
    message: error.message,
    details: error.details,
    agentActions: error.agentActions,
  });
}

/** Parses a serialized error envelope back into a validated value. */
export function parseSchemaError(input: unknown): DomainResult<SchemaError> {
  const parsed = SchemaErrorSchema.safeParse(input);
  if (parsed.success) {
    return ok(parsed.data);
  }
  return failure(createValidationError(parsed.error));
}
