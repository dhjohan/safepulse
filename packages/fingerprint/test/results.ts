/**
 * Shared helpers for asserting on discriminated fingerprint results.
 *
 * Helpers narrow by returning the value or error, so tests do not rely on a
 * node assertion signature that can make the surrounding branch unreachable.
 */

import type { DomainResult, FingerprintError } from '../src/errors.js';

export function expectSuccess<T>(result: DomainResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}

export function expectFailure<T>(result: DomainResult<T>): FingerprintError {
  if (result.ok) {
    throw new Error('expected a failed result, received a successful one');
  }
  return result.error;
}

export function expectFailureCode<T>(
  result: DomainResult<T>,
  code: FingerprintError['code'],
): FingerprintError {
  const error = expectFailure(result);
  if (error.code !== code) {
    throw new Error(`expected error code ${code}, received ${error.code}`);
  }
  return error;
}
