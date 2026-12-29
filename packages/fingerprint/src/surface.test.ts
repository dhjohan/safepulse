/**
 * Normalization conformance for the strict JSON subset.
 *
 * These tests pin the identity-preserving and prototype-safe guarantees of the
 * public normalizers: distinct requests must not collapse into one another, and
 * no accepted input may reach a property name that could shadow Object
 * internals.
 */

import { describe, expect, test } from 'vitest';

import { canonicalizeJson } from './canonical.js';
import { MAX_CANONICAL_BYTES } from './constants.js';
import { normalizeSurfacePayload } from './surface.js';
import { expectFailureCode, expectSuccess } from '../test/results.js';

const canonicalText = (value: unknown): string => expectSuccess(canonicalizeJson(value));

function normalizedCli(argv: readonly string[], executable = 'tool'): string {
  const result = normalizeSurfacePayload('cli', { executable, argv });
  return canonicalText(expectSuccess(result));
}

/** Canonical form of just the parsed flag map, for cross-tool comparisons. */
function normalizeCliFlags(argv: readonly string[], executable: string): string {
  const parsed: unknown = JSON.parse(normalizedCli(argv, executable));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('normalized CLI payload must be an object');
  }
  return canonicalText((parsed as Record<string, unknown>)['flags']);
}

describe('cli flag identity', () => {
  test('preserves case for long flags', () => {
    const forced = normalizedCli(['--Force']);
    const lower = normalizedCli(['--force']);
    expect(forced).not.toBe(lower);
    expect(forced).toContain('"Force"');
    expect(lower).toContain('"force"');
  });

  test('preserves case for short flags', () => {
    const upper = normalizedCli(['-A']);
    const lower = normalizedCli(['-a']);
    expect(upper).not.toBe(lower);
    expect(upper).toContain('"A"');
    expect(lower).toContain('"a"');
  });

  test('does not apply one tool short aliases to another executable', () => {
    // `-t` is a GitHub CLI alias for `--title`, but the normalizer receives only
    // an executable name, so it must not be rewritten for every tool.
    const git = normalizeCliFlags(['-t'], 'git');
    const psql = normalizeCliFlags(['-t'], 'psql');
    expect(git).toBe(psql);
    expect(git).toContain('"t"');
  });

  test('accumulates repeated flags instead of overwriting them', () => {
    const once = normalizedCli(['--title', 'one']);
    const twice = normalizedCli(['--title', 'one', '--title', 'two']);
    expect(once).not.toBe(twice);
    expect(twice).toContain('"title":["one","two"]');
  });

  test('treats arguments after -- as operands', () => {
    const separated = normalizedCli(['sub', '--', '--Force']);
    expect(separated).toContain('"operands":["--Force"]');
    expect(separated).not.toContain('"Force"');
  });

  test('keeps a negative value separate from a flag', () => {
    const negative = normalizedCli(['--depth', '-1']);
    expect(negative).toContain('"operands":["-1"]');
    expect(negative).not.toContain('"1"');
  });
});

describe('unsafe property names', () => {
  const unsafeLongFlags = ['--constructor=value', '--__proto__=value', '--prototype=value'];

  test.each(unsafeLongFlags)('rejects %s without throwing', (flag) => {
    const result = normalizeSurfacePayload('cli', { executable: 'tool', argv: [flag] });
    expectFailureCode(result, 'E_UNSUPPORTED_PAYLOAD');
  });

  test('rejects an unsafe short flag name', () => {
    const result = normalizeSurfacePayload('cli', {
      executable: 'tool',
      argv: ['-constructor'],
    });
    expectFailureCode(result, 'E_UNSUPPORTED_PAYLOAD');
  });

  test('rejects an unsafe HTTP query parameter name', () => {
    const result = normalizeSurfacePayload('http', {
      method: 'GET',
      url: 'https://example.com/?constructor=value',
      body: null,
    });
    expectFailureCode(result, 'E_UNSUPPORTED_PAYLOAD');
  });

  test('rejects an unsafe HTTP query parameter name in encoded form', () => {
    const result = normalizeSurfacePayload('http', {
      method: 'GET',
      url: 'https://example.com/?%5F%5Fproto%5F%5F=value',
      body: null,
    });
    expectFailureCode(result, 'E_UNSUPPORTED_PAYLOAD');
  });

  test('an unsafe query name cannot collapse two distinct requests', () => {
    const withUnsafe = normalizeSurfacePayload('http', {
      method: 'GET',
      url: 'https://example.com/?__proto__=x',
      body: null,
    });
    const without = normalizeSurfacePayload('http', {
      method: 'GET',
      url: 'https://example.com/',
      body: null,
    });
    expectFailureCode(withUnsafe, 'E_UNSUPPORTED_PAYLOAD');
    const baseline = canonicalText(expectSuccess(without));
    expect(baseline).not.toContain('__proto__');
  });
});

describe('ordinary normalization still works', () => {
  test('keeps an ordinary query parameter', () => {
    const result = normalizeSurfacePayload('http', {
      method: 'get',
      url: 'https://api.example.com/v1/refunds?charge=charge-1&amount=1250',
      body: { reason: 'requested_by_customer' },
    });
    const canonical = canonicalText(expectSuccess(result));
    expect(canonical).toContain('"method":"GET"');
    expect(canonical).toContain('"charge":"charge-1"');
    expect(canonical).toContain('"amount":"1250"');
  });

  test('reduces an executable to its basename', () => {
    // Path separators are stripped; the extension is deliberately preserved
    // because the contract records the executable as invoked.
    const posix = normalizedCli(['pr', 'create'], '/usr/bin/gh');
    const windows = normalizedCli(['pr', 'create'], 'C:\\tools\\gh.exe');
    expect(posix).toContain('"executable":"gh"');
    expect(windows).toContain('"executable":"gh.exe"');
  });

  test('rejects an empty argv', () => {
    const result = normalizeSurfacePayload('cli', { executable: 'tool', argv: [] });
    expectFailureCode(result, 'E_UNSUPPORTED_PAYLOAD');
  });
});

describe('canonical byte budget', () => {
  test('accepts a payload exactly at the byte limit', () => {
    const value = 'a'.repeat(MAX_CANONICAL_BYTES - 2);
    const canonical = canonicalText(value);
    expect(canonical).toBe(`"${value}"`);
  });

  test('rejects a payload one byte above the limit', () => {
    expectFailureCode(canonicalizeJson('a'.repeat(MAX_CANONICAL_BYTES - 1)), 'E_PAYLOAD_TOO_LARGE');
  });

  test('rejects an aggregate that only exceeds the limit across chunks', () => {
    const value = Array.from({ length: 8 }, () => 'a'.repeat(MAX_CANONICAL_BYTES / 2 - 8));
    expectFailureCode(canonicalizeJson(value), 'E_PAYLOAD_TOO_LARGE');
  });
});

describe('secret flag values', () => {
  test('a secret flag consumes a leading-dash value', () => {
    const parsed: unknown = JSON.parse(normalizedCli(['--password', '-mySecretPass']));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('normalized CLI payload must be an object');
    }
    const flags = (parsed as Record<string, unknown>)['flags'] as Record<string, unknown>;
    expect(flags['password']).toBe('-mySecretPass');
    // The secret must not leak as a cluster of single-character flag keys.
    expect(Object.keys(flags)).toEqual(['password']);
  });

  test('a secret flag consumes its value before an operand-looking argument', () => {
    const parsed: unknown = JSON.parse(
      normalizedCli(['curl', '--cookie', 'sess-secret-123', 'https://example.com']),
    );
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('normalized CLI payload must be an object');
    }
    const flags = (parsed as Record<string, unknown>)['flags'] as Record<string, unknown>;
    expect(flags['cookie']).toBe('sess-secret-123');
    const operands = (parsed as Record<string, unknown>)['operands'] as readonly unknown[];
    expect(operands).not.toContain('sess-secret-123');
  });

  test('a secret flag does not consume a long flag as its value', () => {
    // A long flag is itself a flag: swallowing it as the secret's value would
    // hide an altering long flag such as `--delete` from classification.
    const parsed: unknown = JSON.parse(normalizedCli(['--password', '--delete', 'operand']));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('normalized CLI payload must be an object');
    }
    const flags = (parsed as Record<string, unknown>)['flags'] as Record<string, unknown>;
    expect(flags['password']).toBe(true);
    expect(flags['delete']).toBe(true);
    const operands = (parsed as Record<string, unknown>)['operands'] as readonly unknown[];
    expect(operands).toEqual(['operand']);
  });

  test('a short secret flag does not consume a long flag as its value', () => {
    // The short-flag twin of the rule above: `-token` must not swallow
    // `--delete`, or an altering long flag hides from classification.
    const parsed: unknown = JSON.parse(normalizedCli(['-token', '--delete', 'operand']));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('normalized CLI payload must be an object');
    }
    const flags = (parsed as Record<string, unknown>)['flags'] as Record<string, unknown>;
    expect(flags['token']).toBe(true);
    expect(flags['delete']).toBe(true);
    const operands = (parsed as Record<string, unknown>)['operands'] as readonly unknown[];
    expect(operands).toEqual(['operand']);
  });
});
