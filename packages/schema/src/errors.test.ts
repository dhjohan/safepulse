/**
 * Error envelope conformance.
 *
 * The envelope is the only representation of a failure that SafePulse ever puts
 * on the wire, so it must be strict, bounded, and free of anything that came
 * from a payload or a stack trace.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import { FIXTURE_INSTANTS } from '../test/fixtures.js';
import { expectFailure, expectSchemaRejection, expectSuccess } from '../test/results.js';
import { unknownSingleTargetIntent } from '../test/fixtures.js';
import { SCHEMA_ERROR_CODES, type SchemaError, type SchemaErrorCode } from './errors.js';
import {
  createSchemaError,
  createValidationError,
  ErrorDetailsSchema,
  failure,
  ok,
  okVoid,
  parseSchemaError,
  SchemaErrorSchema,
  serializeSchemaError,
} from './errors.js';
import { markDispatched } from './transitions.js';

const NO_STACK_NO_PAYLOAD = /at\s|\bError\b|\btoken\b|\bsha256\b/i;

describe('error codes', () => {
  test('the code list is exactly the agreed contract surface', () => {
    expect([...SCHEMA_ERROR_CODES]).toEqual([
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
    ]);
  });

  test('every code produces a valid envelope', () => {
    for (const code of SCHEMA_ERROR_CODES) {
      const error = createSchemaError({
        code,
        message: 'bounded safe message',
        details: { field: 'state' },
        agentActions: ['amend-intent'],
      });
      assert.equal(SchemaErrorSchema.safeParse(error).success, true, `${code} must validate`);
    }
  });
});

describe('result discrimination', () => {
  test('ok carries a value and failure carries an error', () => {
    assert.equal(expectSuccess(ok(42)), 42);
    const failed = failure(
      createSchemaError({ code: 'E_UNKNOWN_OUTCOME', message: 'outcome unknown' }),
    );
    assert.equal(expectFailure(failed).code, 'E_UNKNOWN_OUTCOME');
  });

  test('okVoid is a successful void result', () => {
    assert.equal(okVoid().ok, true);
  });
});

describe('error construction bounds', () => {
  test('a message longer than the limit is truncated, not rejected', () => {
    const error = createSchemaError({ code: 'E_SCHEMA_VALIDATION', message: 'x'.repeat(400) });
    assert.equal(error.message.length <= 200, true);
    assert.equal(SchemaErrorSchema.safeParse(error).success, true);
  });

  test('detail keys longer than the limit are truncated', () => {
    const error = createSchemaError({
      code: 'E_SCHEMA_VALIDATION',
      message: 'bounded',
      details: { [`k`.repeat(200)]: 'value' },
    });
    const keys = Object.keys(error.details);
    assert.equal(keys[0]?.length, 64);
  });

  test('detail values longer than the limit are truncated', () => {
    const error = createSchemaError({
      code: 'E_SCHEMA_VALIDATION',
      message: 'bounded',
      details: { field: 'v'.repeat(400) },
    });
    assert.equal(error.details['field']?.length, 120);
  });

  test('agent actions are capped', () => {
    const error = createSchemaError({
      code: 'E_SCHEMA_VALIDATION',
      message: 'bounded',
      agentActions: ['none', 'amend-intent', 'abandon-intent'],
    });
    assert.equal(error.agentActions.length <= 4, true);
  });

  test('the detail bucket itself is bounded', () => {
    const parsed = ErrorDetailsSchema.safeParse(
      Object.fromEntries(
        Array.from({ length: 40 }, (_unused, index) => [`field${String(index)}`, 'value']),
      ),
    );
    assert.equal(parsed.success, false);
  });
});

describe('validation errors', () => {
  test('a validation failure names the failing path, never the value', () => {
    const parsed = ErrorDetailsSchema.safeParse({ bad: 1 });
    expect(parsed.success).toBe(false);
    const error = createValidationError(expectSchemaRejection(parsed));
    assert.equal(error.code, 'E_SCHEMA_VALIDATION');
    assert.equal(serializeSchemaError(error).includes('at '), false);
  });
});

describe('serialization', () => {
  test('a serialized envelope contains no stack trace and no payload', () => {
    const error = createSchemaError({
      code: 'E_INVALID_STATE_TRANSITION',
      message: 'state transition is not legal in intent contract version 1',
      details: { fromState: 'COMMITTED', toState: 'DISPATCHED' },
      agentActions: ['none'],
    });
    const serialized = serializeSchemaError(error);
    assert.equal(serialized.includes('at '), false);
    assert.equal(serialized.includes('sha256'), false);
    assert.equal(serialized.includes('0123456789abcdef'), false);
    assert.equal(NO_STACK_NO_PAYLOAD.test(serialized), false);
  });

  test('a serialized envelope round-trips through parse', () => {
    const error = createSchemaError({
      code: 'E_ALREADY_COMMITTED',
      message: 'intent is not eligible for a new mutating dispatch',
      details: { state: 'COMMITTED' },
      agentActions: ['none'],
    });
    const parsed = parseSchemaError(JSON.parse(serializeSchemaError(error)) as unknown);
    expectSuccess(parsed);
    if (parsed.ok) {
      assert.deepEqual(parsed.value, error);
    }
  });

  test('path-style detail keys survive a round trip through the envelope', () => {
    // createValidationError emits keys like `$.state` and `$.evidence.0`;
    // DetailKeySchema must accept them or a failure cannot be re-parsed.
    const error = createSchemaError({
      code: 'E_SCHEMA_VALIDATION',
      message: 'value does not satisfy the intent contract',
      details: { $: 'custom', '$.state': 'invalid_enum_value', '$.evidence.0': 'custom' },
      agentActions: ['amend-intent'],
    });
    const parsed = parseSchemaError(JSON.parse(serializeSchemaError(error)) as unknown);
    assert.deepEqual(expectSuccess(parsed).details, error.details);
  });

  test('detail keys with control characters are rejected', () => {
    assert.equal(
      parseSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'bounded',
        details: { 'bad\nkey': 'value' },
        agentActions: [],
      }).ok,
      false,
    );
    assert.equal(
      parseSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'bounded',
        details: { '$.bad\u007fkey': 'value' },
        agentActions: [],
      }).ok,
      false,
    );
  });

  test('a malformed serialized envelope is rejected', () => {
    assert.equal(parseSchemaError({ code: 'NOPE' }).ok, false);
    assert.equal(parseSchemaError('nonsense').ok, false);
    assert.equal(parseSchemaError(null).ok, false);
  });
});

describe('real transition failures', () => {
  test('an illegal transition reports the from and to states only', () => {
    const error = expectFailure(
      markDispatched(unknownSingleTargetIntent(), {
        dispatchedAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    const serialized = serializeSchemaError(error);
    assert.equal(serialized.includes('UNKNOWN_OUTCOME'), true);
    assert.equal(serialized.includes('at '), false);
    expect(Object.keys(error.details).sort()).toEqual(['fromState', 'toState']);
  });

  test('every error code is a documented code', () => {
    const codes: readonly SchemaErrorCode[] = SCHEMA_ERROR_CODES;
    const error: SchemaError = createSchemaError({
      code: codes[0] ?? 'E_SCHEMA_VALIDATION',
      message: 'bounded',
    });
    assert.equal(codes.includes(error.code), true);
  });
});
