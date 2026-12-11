/**
 * Shared helpers for asserting on discriminated domain results.
 *
 * These exist so that every conformance test reads the same way and no test has
 * to narrow a union with a statement the type checker can prove redundant.
 * Both helpers throw on a mismatch, which is the correct behaviour for a
 * conformance suite: an unexpected outcome is a defect, not a branch.
 */

import type { DomainResult, SchemaError } from '../src/errors.js';

/** Returns the value of a successful result or throws with the error code. */
export function expectSuccess<T>(result: DomainResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}

/** Returns the error of a failed result or throws with the recovered value. */
export function expectFailure<T>(result: DomainResult<T>): SchemaError {
  if (result.ok) {
    throw new Error('expected a failed result, received a successful one');
  }
  return result.error;
}

/** Asserts that a result failed with a specific stable code. */
export function expectFailureCode<T>(
  result: DomainResult<T>,
  code: SchemaError['code'],
): SchemaError {
  const error = expectFailure(result);
  if (error.code !== code) {
    throw new Error(`expected error code ${code}, received ${error.code}`);
  }
  return error;
}
