/**
 * Bounded ledger errors.
 *
 * Domain failures keep the intent contract's error envelope. Storage failures
 * are additional codes on the same envelope shape, so a caller never has to
 * handle two unrelated result types.
 *
 * Failures are values, not exceptions. A thrown SQLite or filesystem error is a
 * defect in the storage adapter, because its text can contain a path, a
 * statement, or a value from the payload.
 */

import {
  SCHEMA_ERROR_CODES,
  type AgentAction,
  type SchemaError,
  type SchemaErrorCode,
} from '@safepulse/schema';

import { LEDGER_LIMITS } from './constants.js';

/** Storage-specific error codes, disjoint from the intent contract's codes. */
export const LEDGER_STORAGE_ERROR_CODES = [
  'E_LEDGER_CONFLICT',
  'E_LEDGER_BUSY',
  'E_LEDGER_IO',
  'E_LEDGER_CORRUPT',
  'E_LEDGER_UNSUPPORTED_SCHEMA',
  'E_LEDGER_NOT_FOUND',
  'E_LEDGER_INVARIANT',
  'E_LEDGER_OWNERSHIP_HELD',
  'E_LEDGER_OWNERSHIP_LOST',
  'E_LEDGER_RECOVERY_REQUIRED',
  'E_RETRY_AUTHORIZATION_CONSUMED',
] as const;

export type LedgerStorageErrorCode = (typeof LEDGER_STORAGE_ERROR_CODES)[number];

/** Every code a ledger result can carry. */
export type LedgerErrorCode = SchemaErrorCode | LedgerStorageErrorCode;

/** Bounded detail values. Never a raw payload, path, or statement. */
export type LedgerErrorDetails = Readonly<Record<string, string>>;

export interface LedgerError {
  readonly code: LedgerErrorCode;
  readonly message: string;
  readonly details: LedgerErrorDetails;
  readonly agentActions: readonly AgentAction[];
}

export type LedgerResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LedgerError };

const PRINTABLE_ASCII_ONLY = /[^\x20-\x7E]/g;
const DETAIL_KEY_SHAPE = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

export function ok<T>(value: T): LedgerResult<T> {
  return { ok: true, value };
}

export function failure<T = never>(error: LedgerError): LedgerResult<T> {
  return { ok: false, error };
}

/** Replaces non-printable characters so an envelope stays safe to log verbatim. */
function sanitize(value: string, limit: number): string {
  return value.replace(PRINTABLE_ASCII_ONLY, '?').slice(0, limit);
}

function sanitizeDetailKey(key: string): string {
  const bounded = sanitize(key, LEDGER_LIMITS.maxErrorDetailKeyLength);
  return DETAIL_KEY_SHAPE.test(bounded) ? bounded : 'detail';
}

function normalizeDetails(
  details: Readonly<Record<string, string | number | boolean | null>> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (details === undefined) {
    return normalized;
  }
  const entries = Object.entries(details).slice(0, LEDGER_LIMITS.maxErrorDetailEntries);
  for (const [key, value] of entries) {
    const encoded = value === null ? 'null' : String(value);
    normalized[sanitizeDetailKey(key)] = sanitize(encoded, LEDGER_LIMITS.maxErrorDetailValueLength);
  }
  return normalized;
}

export interface LedgerErrorInput {
  readonly code: LedgerErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, string | number | boolean | null>> | undefined;
  readonly agentActions?: readonly AgentAction[] | undefined;
}

/**
 * Builds a bounded error envelope.
 *
 * Message text is bounded and stripped of non-printable characters. Detail
 * values are stringified and bounded. Nothing here can carry an unbounded SQL
 * statement, a filesystem path from the environment, or a raw payload.
 */
export function createLedgerError(input: LedgerErrorInput): LedgerError {
  return {
    code: input.code,
    message: sanitize(input.message, LEDGER_LIMITS.maxErrorMessageLength),
    details: normalizeDetails(input.details),
    agentActions: [...(input.agentActions ?? [])],
  };
}

/** Converts an intent-contract error into the ledger envelope without loss. */
export function fromSchemaError(error: SchemaError): LedgerError {
  return createLedgerError({
    code: error.code,
    message: error.message,
    details: error.details,
    agentActions: error.agentActions,
  });
}

/** True when `value` is a ledger storage error code. */
export function isLedgerStorageErrorCode(value: unknown): value is LedgerStorageErrorCode {
  return LEDGER_STORAGE_ERROR_CODES.some((candidate) => candidate === value);
}

/** True when `value` is any code a ledger result may carry. */
export function isLedgerErrorCode(value: unknown): value is LedgerErrorCode {
  if (typeof value !== 'string') {
    return false;
  }
  return (
    LEDGER_STORAGE_ERROR_CODES.some((candidate) => candidate === value) ||
    SCHEMA_ERROR_CODES.some((candidate) => candidate === value)
  );
}
