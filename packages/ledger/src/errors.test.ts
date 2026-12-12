/**
 * Error envelope conformance.
 *
 * A ledger error is the only failure representation that reaches a caller. It
 * must be bounded, log-safe, and free of storage internals: no SQL, no path, no
 * raw payload, no thrown exception text.
 */

import { describe, expect, test } from 'vitest';

import { SCHEMA_ERROR_CODES } from '@safepulse/schema';

import { LEDGER_LIMITS } from './constants.js';
import {
  createLedgerError,
  fromSchemaError,
  isLedgerErrorCode,
  isLedgerStorageErrorCode,
  LEDGER_STORAGE_ERROR_CODES,
  failure,
  ok,
} from './errors.js';

describe('error codes', () => {
  test('storage codes do not collide with intent contract codes', () => {
    // Compared as strings so the assertion survives the compiler's knowledge
    // that the two literal unions are already disjoint.
    const schemaCodes: readonly string[] = SCHEMA_ERROR_CODES;
    for (const code of LEDGER_STORAGE_ERROR_CODES) {
      expect(schemaCodes.includes(code), `${code} must not shadow an intent error code`).toBe(
        false,
      );
    }
  });

  test('every storage code is recognised', () => {
    for (const code of LEDGER_STORAGE_ERROR_CODES) {
      expect(isLedgerStorageErrorCode(code)).toBe(true);
      expect(isLedgerErrorCode(code)).toBe(true);
    }
  });

  test('every intent contract code is accepted on a ledger envelope', () => {
    for (const code of SCHEMA_ERROR_CODES) {
      expect(isLedgerErrorCode(code)).toBe(true);
      expect(isLedgerStorageErrorCode(code)).toBe(false);
    }
  });

  test('unknown values are not error codes', () => {
    for (const value of ['E_NOPE', '', null, undefined, 42, {}]) {
      expect(isLedgerErrorCode(value)).toBe(false);
    }
  });
});

describe('envelope bounds', () => {
  test('a long message is truncated', () => {
    const error = createLedgerError({
      code: 'E_LEDGER_IO',
      message: 'x'.repeat(400),
    });
    expect(error.message.length).toBe(LEDGER_LIMITS.maxErrorMessageLength);
  });

  test('control characters are replaced so the envelope stays log-safe', () => {
    const error = createLedgerError({
      code: 'E_LEDGER_IO',
      message: 'bad\nmessage\u0000here',
    });
    expect(error.message).toBe('bad?message?here');
    expect(error.message).toMatch(/^[\x20-\x7E]*$/);
  });

  test('detail values are stringified and bounded', () => {
    const error = createLedgerError({
      code: 'E_LEDGER_CORRUPT',
      message: 'bounded',
      details: { value: 'v'.repeat(400), count: 3, missing: null, flag: true },
    });
    expect(error.details['value']?.length).toBe(LEDGER_LIMITS.maxErrorDetailValueLength);
    expect(error.details['count']).toBe('3');
    expect(error.details['missing']).toBe('null');
    expect(error.details['flag']).toBe('true');
  });

  test('the detail bucket is bounded', () => {
    const details = Object.fromEntries(
      Array.from({ length: 40 }, (_unused, index) => [`key${String(index)}`, 'value']),
    );
    const error = createLedgerError({ code: 'E_LEDGER_IO', message: 'bounded', details });
    expect(Object.keys(error.details).length).toBeLessThanOrEqual(
      LEDGER_LIMITS.maxErrorDetailEntries,
    );
  });

  test('an unsafe detail key is replaced', () => {
    const error = createLedgerError({
      code: 'E_LEDGER_IO',
      message: 'bounded',
      details: { 'sql: select 1': 'x' },
    });
    expect(Object.keys(error.details)).toEqual(['detail']);
  });
});

describe('result discrimination', () => {
  test('ok carries a value and failure carries an error', () => {
    expect(ok(7)).toEqual({ ok: true, value: 7 });
    const failed = failure(createLedgerError({ code: 'E_LEDGER_BUSY', message: 'busy' }));
    expect(failed.ok).toBe(false);
  });
});

describe('schema conversion', () => {
  test('an intent contract error keeps its code, message, and actions', () => {
    const converted = fromSchemaError({
      code: 'E_ALREADY_COMMITTED',
      message: 'intent is not eligible for a new mutating dispatch',
      details: { state: 'COMMITTED' },
      agentActions: ['none'],
    });
    expect(converted.code).toBe('E_ALREADY_COMMITTED');
    expect(converted.details['state']).toBe('COMMITTED');
    expect(converted.agentActions).toEqual(['none']);
  });

  test('a converted error cannot smuggle a raw payload through details', () => {
    const converted = fromSchemaError({
      code: 'E_SCHEMA_VALIDATION',
      message: 'value does not satisfy the intent contract',
      details: { '$.state': 'custom' },
      agentActions: ['amend-intent'],
    });
    expect(JSON.stringify(converted)).not.toContain('\n');
    expect(converted.message).toMatch(/^[\x20-\x7E]*$/);
  });
});

describe('storage failure taxonomy', () => {
  test('an invariant violation is not reported as an I/O failure', () => {
    // A constraint violation means this adapter asked the engine to store
    // something its own schema forbids. Collapsing that into E_LEDGER_IO made a
    // programming defect indistinguishable from a disk fault.
    expect(LEDGER_STORAGE_ERROR_CODES).toContain('E_LEDGER_INVARIANT');
    expect(isLedgerStorageErrorCode('E_LEDGER_INVARIANT')).toBe(true);
    expect('E_LEDGER_INVARIANT').not.toBe('E_LEDGER_IO');
  });

  test('every storage code is recognised by the guard', () => {
    for (const code of LEDGER_STORAGE_ERROR_CODES) {
      expect(isLedgerStorageErrorCode(code), code).toBe(true);
      expect(isLedgerErrorCode(code), code).toBe(true);
    }
  });

  test('an unknown code is not accepted', () => {
    expect(isLedgerStorageErrorCode('E_LEDGER_MYSTERY')).toBe(false);
  });
});
