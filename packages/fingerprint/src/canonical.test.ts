/**
 * RFC 8789-compatible canonicalization conformance tests for the strict JSON
 * subset accepted by SafePulse fingerprint version 1.
 */

import { describe, expect, test } from 'vitest';

import { MAX_CANONICAL_BYTES, MAX_PAYLOAD_DEPTH } from './constants.js';
import { canonicalizeJson } from './canonical.js';
import { expectFailureCode, expectSuccess } from '../test/results.js';

describe('canonical json', () => {
  test('sorts object keys by UTF-16 order with no insignificant whitespace', () => {
    const result = canonicalizeJson({ b: 1, a: 2, A: 3, ü: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toBe('{"A":3,"a":2,"b":1,"ü":4}');
  });

  test('canonicalizes arrays and nested objects compactly', () => {
    expect(canonicalizeJson({ a: [1, 2, { b: 3 }] })).toEqual({
      ok: true,
      value: '{"a":[1,2,{"b":3}]}',
    });
  });

  test('canonicalizes finite numbers deterministically', () => {
    expect(expectSuccess(canonicalizeJson(0))).toBe('0');
    expect(expectSuccess(canonicalizeJson(-0))).toBe('0');
    expect(expectSuccess(canonicalizeJson(1))).toBe('1');
    expect(expectSuccess(canonicalizeJson(1.5))).toBe('1.5');
    expect(expectSuccess(canonicalizeJson(1e21))).toBe('1e+21');
    expect(expectSuccess(canonicalizeJson(1e-7))).toBe('1e-7');
  });

  test('canonicalizes escaping for JSON strings', () => {
    expect(canonicalizeJson({ 'a\u0000b': '\u0000\u001f"\\' })).toEqual({
      ok: true,
      value: '{"a\\u0000b":"\\u0000\\u001f\\"\\\\"}',
    });
  });

  test('is invariant to input object construction order', () => {
    const left = expectSuccess(canonicalizeJson({ alpha: 1, beta: 2, gamma: 3 }));
    const right = expectSuccess(canonicalizeJson({ gamma: 3, beta: 2, alpha: 1 }));
    expect(left).toBe(right);
    expect(left).toBe('{"alpha":1,"beta":2,"gamma":3}');
  });

  test('rejects non-finite numbers', () => {
    expectFailureCode(canonicalizeJson(Number.NaN), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(Number.POSITIVE_INFINITY), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(Number.NEGATIVE_INFINITY), 'E_CANONICALIZATION');
  });

  test('rejects unsupported JSON values', () => {
    expectFailureCode(canonicalizeJson(undefined), 'E_CANONICALIZATION');
    function unsupportedFunction(): null {
      return null;
    }

    expectFailureCode(canonicalizeJson(unsupportedFunction), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(Symbol('unsafe')), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(42n), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(new Map()), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(new Set()), 'E_CANONICALIZATION');
    class Custom {
      value = 1;
    }
    expectFailureCode(canonicalizeJson(new Custom()), 'E_CANONICALIZATION');
    expectFailureCode(canonicalizeJson(new Date(0)), 'E_CANONICALIZATION');
  });

  test('rejects cyclic objects and arrays', () => {
    const cyclicObject: Record<string, unknown> = {};
    cyclicObject['self'] = cyclicObject;
    expectFailureCode(canonicalizeJson(cyclicObject), 'E_CANONICALIZATION');

    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expectFailureCode(canonicalizeJson(cyclicArray), 'E_CANONICALIZATION');
  });

  test('rejects unsafe object keys', () => {
    expectFailureCode(canonicalizeJson(JSON.parse('{"__proto__":1}')), 'E_CANONICALIZATION');
  });

  test('rejects payload depth above the contract bound', () => {
    let payload: unknown = 'leaf';
    for (let depth = 0; depth <= MAX_PAYLOAD_DEPTH; depth += 1) {
      payload = { nested: payload };
    }
    expectFailureCode(canonicalizeJson(payload), 'E_CANONICALIZATION');
  });

  test('rejects canonical byte length above the contract bound', () => {
    expectFailureCode(canonicalizeJson('a'.repeat(MAX_CANONICAL_BYTES + 1)), 'E_PAYLOAD_TOO_LARGE');
  });
});
