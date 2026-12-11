/**
 * Shared helpers for asserting on discriminated results.
 *
 * These exist so that every conformance test reads the same way and no test has
 * to narrow a union with a statement the type checker can prove redundant. A
 * Node assertion signature narrows only the probed expression, which leaves the
 * surrounding union untouched, so the remaining `if` branch can never be
 * reached. Every helper here narrows by returning the value it was given, so a
 * mismatch is reported by throwing rather than by a dead branch.
 */

import type { ZodError } from 'zod';

import type { DomainResult, SchemaError } from '../src/errors.js';

/** The success branch of a schema parse result. */
interface SchemaParseSuccess {
  readonly success: true;
  readonly data?: unknown;
  readonly error?: never;
}

/** The failure branch of a schema parse result. */
interface SchemaParseFailure {
  readonly success: false;
  readonly data?: never;
  readonly error: ZodError;
}

/** Structural shape of a Zod `safeParse` result, independent of its input type. */
export type SchemaParseResult = SchemaParseSuccess | SchemaParseFailure;

/** Returns the value of a successful result or throws with the error code. */
export function expectSuccess<T>(result: DomainResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}

/** Returns the error of a failed result or throws with the recovered value. */
export function expectFailure<T>(result: DomainResult<T>, message?: string): SchemaError {
  if (result.ok) {
    throw new Error(message ?? 'expected a failed result, received a successful one');
  }
  return result.error;
}

/** Asserts that a result failed with a specific stable code. */
export function expectFailureCode<T>(
  result: DomainResult<T>,
  code: SchemaError['code'],
  message?: string,
): SchemaError {
  const error = expectFailure(result, message);
  if (error.code !== code) {
    throw new Error(`expected error code ${code}, received ${error.code}`);
  }
  return error;
}

/** Returns the validation error of a rejected parse, or throws if it parsed. */
export function expectSchemaRejection(parsed: SchemaParseResult): ZodError {
  if (!parsed.success) {
    return parsed.error;
  }
  throw new Error('expected the value to be rejected by the schema, but it parsed');
}
