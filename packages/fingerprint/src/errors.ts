/**
 * Discriminated success/failure results and bounded error envelopes.
 *
 * Security-sensitive code must not throw for expected invalid input, because a
 * thrown exception can escape with a stack trace or upstream payload data. All
 * expected failures return a deterministic envelope instead.
 */

import type { FingerprintErrorCode } from './constants.js';

/** Details are bounded JSON-compatible values, never raw payload material. */
export type FingerprintErrorDetails = Readonly<Record<string, string | number | boolean | null>>;

export interface FingerprintError {
  readonly code: FingerprintErrorCode;
  readonly message: string;
  readonly details: FingerprintErrorDetails;
}

export type DomainResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: FingerprintError };

export function ok<T>(value: T): DomainResult<T> {
  return { ok: true, value };
}

export function okVoid(): DomainResult<void> {
  return { ok: true, value: undefined };
}

export function failure(
  code: FingerprintErrorCode,
  message: string,
  details: FingerprintErrorDetails = {},
): DomainResult<never> {
  return { ok: false, error: { code, message, details } };
}
