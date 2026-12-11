/**
 * Redaction and salted-equality conformance tests.
 *
 * Secret-shaped inputs are assembled in code so no valid-looking token is
 * committed to the repository.
 */

import { describe, expect, test } from 'vitest';

import { canonicalizeJson } from './canonical.js';
import { MAX_REDACTION_RECORDS } from './constants.js';
import { createNodeDigestProvider } from './node-digest.js';
import { redactPayload } from './redaction.js';
import { expectFailureCode, expectSuccess } from '../test/results.js';

const canonicalText = (value: unknown): string => expectSuccess(canonicalizeJson(value));

const digestProvider = createNodeDigestProvider();
const machineSalt = new TextEncoder().encode('unit-test-machine-salt-not-used-in-production');
const options = { digestProvider, machineSalt };

function githubTokenFixture(): string {
  return `ghp_${'a'.repeat(36)}`;
}

function stripeTokenFixture(): string {
  return `sk_live_${'b'.repeat(24)}`;
}

describe('field redaction', () => {
  test('redacts authorization headers before persistence', async () => {
    const result = expectSuccess(
      await redactPayload(
        {
          headers: {
            Authorization: `Bearer ${githubTokenFixture()}`,
            Accept: 'application/json',
          },
          body: { safe: 'value' },
        },
        options,
      ),
    );

    expect(result.value).toMatchObject({
      headers: {
        Authorization: { redacted: 'authorization-header' },
        Accept: 'application/json',
      },
      body: { safe: 'value' },
    });
    expect(result.redactions).toEqual([
      { path: ['headers', 'Authorization'], category: 'authorization-header', equality: true },
    ]);
    expect(canonicalText(result.value)).toContain('"Accept":"application/json"');
    expect(canonicalText(result.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
    expect(canonicalText(result.value)).not.toContain('Bearer');
    expect(canonicalText(result.value)).not.toContain(githubTokenFixture());
  });

  test('redacts cookies and API keys', async () => {
    const cookies = expectSuccess(await redactPayload({ cookie: 'session-secret-value' }, options));
    expect(cookies.value).toMatchObject({ cookie: { redacted: 'cookie' } });
    expect(canonicalText(cookies.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);

    const apiKey = expectSuccess(await redactPayload({ 'x-api-key': 'key-secret-value' }, options));
    expect(apiKey.value).toMatchObject({ 'x-api-key': { redacted: 'api-key' } });
    expect(canonicalText(apiKey.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
  });

  test('redacts environment-like password assignments', async () => {
    const result = expectSuccess(
      await redactPayload({ PGPASSWORD: 'database-secret-value' }, options),
    );
    expect(result.value).toMatchObject({ PGPASSWORD: { redacted: 'password' } });
    expect(canonicalText(result.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
  });

  test('does not redact ordinary request metadata', async () => {
    const result = expectSuccess(
      await redactPayload(
        { method: 'POST', path: '/v1/refunds', charge: 'charge-0001', amount: 1250 },
        options,
      ),
    );
    expect(result.value).toEqual({
      method: 'POST',
      path: '/v1/refunds',
      charge: 'charge-0001',
      amount: 1250,
    });
    expect(result.redactions).toEqual([]);
  });
});

describe('value redaction', () => {
  test('redacts known token patterns', async () => {
    const githubToken = expectSuccess(
      await redactPayload({ value: githubTokenFixture() }, options),
    );
    expect(githubToken.value).toMatchObject({ value: { redacted: 'detected-token' } });
    expect(canonicalText(githubToken.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);

    const stripeToken = expectSuccess(
      await redactPayload({ value: stripeTokenFixture() }, options),
    );
    expect(stripeToken.value).toMatchObject({ value: { redacted: 'detected-token' } });
    expect(canonicalText(stripeToken.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
  });

  test('redacts URL passwords without exposing userinfo or path', async () => {
    const result = expectSuccess(
      await redactPayload(
        { url: 'https://user:url-secret-value@api.example.com/v1/refunds?charge=charge-1' },
        options,
      ),
    );
    expect(result.value).toMatchObject({
      url: {
        redacted: 'url-password',
        value: 'https://user:[REDACTED]@api.example.com/v1/refunds?charge=charge-1',
      },
    });
    expect(canonicalText(result.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
    expect(canonicalText(result.value)).not.toContain('url-secret-value');
  });

  test('marker HMAC equality distinguishes different secret values', async () => {
    const first = expectSuccess(await redactPayload({ password: 'alpha-secret' }, options));
    const second = expectSuccess(await redactPayload({ password: 'alpha-secret' }, options));
    const different = expectSuccess(await redactPayload({ password: 'beta-secret' }, options));

    expect(first.value).toEqual(second.value);
    expect(first.value).not.toEqual(different.value);
    expect(canonicalText(first.value)).not.toContain('alpha-secret');
  });

  test('different salts produce different equality markers', async () => {
    const first = expectSuccess(
      await redactPayload(
        { password: 'same-secret' },
        {
          digestProvider,
          machineSalt: new TextEncoder().encode('first-salt'),
        },
      ),
    );
    const second = expectSuccess(
      await redactPayload(
        { password: 'same-secret' },
        {
          digestProvider,
          machineSalt: new TextEncoder().encode('second-salt'),
        },
      ),
    );
    expect(first.value).not.toEqual(second.value);
  });
});

describe('failure-closed redaction', () => {
  test('requires a salt when secret equality is required', async () => {
    expectFailureCode(
      await redactPayload({ password: 'alpha-secret' }, { digestProvider }),
      'E_REDACTION_SALT_REQUIRED',
    );
  });

  test('rejects a salt that is not a Uint8Array', async () => {
    expectFailureCode(
      await redactPayload(
        { password: 'alpha-secret' },
        { digestProvider, machineSalt: 'not-a-salt' as unknown as Uint8Array },
      ),
      'E_REDACTION_SALT_REQUIRED',
    );
  });

  test('supports explicit omit policy without equality', async () => {
    const result = expectSuccess(
      await redactPayload({ password: 'alpha-secret' }, { secretEqualityPolicy: 'omit' }),
    );
    expect(result.value).toEqual({ password: { redacted: 'password' } });
    expect(result.redactions).toEqual([
      { path: ['password'], category: 'password', equality: false },
    ]);
  });

  test('rejects unsupported payload shapes', async () => {
    function unsupportedFunction(): null {
      return null;
    }

    expectFailureCode(await redactPayload(unsupportedFunction, options), 'E_UNSUPPORTED_PAYLOAD');
    expectFailureCode(await redactPayload(new Date(0), options), 'E_UNSUPPORTED_PAYLOAD');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expectFailureCode(await redactPayload(cyclic, options), 'E_UNSUPPORTED_PAYLOAD');
    const protoPayload: Record<string, unknown> = {};
    Object.defineProperty(protoPayload, '__proto__', {
      value: 1,
      enumerable: true,
      configurable: true,
    });
    expectFailureCode(await redactPayload(protoPayload, options), 'E_UNSUPPORTED_PAYLOAD');
    expectFailureCode(await redactPayload(Number.NaN, options), 'E_UNSUPPORTED_PAYLOAD');
  });

  test('rejects payloads with too many redaction records', async () => {
    const payload = Array.from({ length: MAX_REDACTION_RECORDS + 1 }, () => ({
      password: 'same-secret',
    }));
    expectFailureCode(await redactPayload(payload, options), 'E_UNSUPPORTED_PAYLOAD');
  });
});
