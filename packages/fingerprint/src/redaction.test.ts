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
import { expectFailure, expectFailureCode, expectSuccess } from '../test/results.js';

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

describe('credential field coverage', () => {
  const credentialFields = [
    'token',
    'refreshToken',
    'idToken',
    'secretAccessKey',
    'awsSecretAccessKey',
    'awsSessionToken',
    'x-amz-security-token',
    'x-goog-api-key',
    'signature',
    'x-amz-signature',
    'x-goog-signature',
    'x-amz-credential',
    'x-goog-credential',
  ] as const;

  const nearMissFields = ['tokenCount', 'tokenizer', 'secretary', 'keyId', 'author'] as const;

  test.each(credentialFields)('redacts credential field %s before persistence', async (field) => {
    const result = expectSuccess(await redactPayload({ [field]: 'opaque-review-value' }, options));

    expect(result.redactions.length).toBe(1);
    expect(result.redactions[0]?.equality).toBe(true);
    expect(canonicalText(result.value)).toMatch(/"hmac":"[0-9a-f]{64}"/);
    expect(canonicalText(result.value)).not.toContain('opaque-review-value');
  });

  test.each(credentialFields)('requires a salt for credential field %s', async (field) => {
    expectFailureCode(
      await redactPayload({ [field]: 'opaque-review-value' }, { digestProvider }),
      'E_REDACTION_SALT_REQUIRED',
    );
  });

  test.each(nearMissFields)('leaves ordinary field %s untouched', async (field) => {
    const result = expectSuccess(await redactPayload({ [field]: 'opaque-review-value' }, options));

    expect(result.redactions).toEqual([]);
    expect(result.value).toEqual({ [field]: 'opaque-review-value' });
  });

  test('redacts a credential field nested in an array and keeps safe siblings', async () => {
    const result = expectSuccess(
      await redactPayload(
        {
          targets: [{ name: 'widget', awsSessionToken: 'opaque-review-value' }],
          note: 'safe metadata',
        },
        options,
      ),
    );

    expect(result.value).toMatchObject({
      targets: [{ name: 'widget', awsSessionToken: { redacted: 'security-token' } }],
      note: 'safe metadata',
    });
    expect(result.redactions).toEqual([
      { path: ['targets', '0', 'awsSessionToken'], category: 'security-token', equality: true },
    ]);
  });
});

describe('url secret handling', () => {
  test('username-only userinfo is not treated as a password', async () => {
    const result = expectSuccess(
      await redactPayload({ url: 'https://user@example.com/path' }, options),
    );

    expect(result.redactions).toEqual([]);
    expect(result.value).toEqual({ url: 'https://user@example.com/path' });
  });

  test('redacts a userinfo password and keeps a provably secret-free URL', async () => {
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
    expect(canonicalText(result.value)).not.toContain('url-secret-value');
  });

  test('redacts credential parameters in a query without userinfo', async () => {
    const result = expectSuccess(
      await redactPayload({ url: 'https://api.example.com/?api_key=dummy-key-value' }, options),
    );

    expect(result.value).toMatchObject({
      url: {
        redacted: 'detected-token',
        value: 'https://api.example.com/?api_key=[REDACTED]',
      },
    });
  });

  test('redacts a token-shaped query value without userinfo', async () => {
    const result = expectSuccess(
      await redactPayload({ url: `https://api.example.com/?data=ghp_${'a'.repeat(36)}` }, options),
    );

    expect(result.value).toMatchObject({
      url: { redacted: 'detected-token', value: 'https://api.example.com/?data=[REDACTED]' },
    });
  });

  test('redacts both a userinfo password and a query credential', async () => {
    const result = expectSuccess(
      await redactPayload(
        { url: 'https://user:url-secret-value@api.example.com/?token=embedded-opaque-secret' },
        options,
      ),
    );

    expect(result.value).toMatchObject({
      url: {
        redacted: 'url-password',
        value: 'https://user:[REDACTED]@api.example.com/?token=[REDACTED]',
      },
    });
    const canonical = canonicalText(result.value);
    expect(canonical).not.toContain('url-secret-value');
    expect(canonical).not.toContain('embedded-opaque-secret');
  });

  test('omits the readable URL when no secret-free representation exists', async () => {
    const result = expectSuccess(
      await redactPayload({ url: `https://api.example.com/path/ghp_${'b'.repeat(36)}` }, options),
    );

    expect(result.value).toMatchObject({ url: { redacted: 'detected-token' } });
    expect(canonicalText(result.value)).not.toContain('ghp_');
  });

  test('leaves an ordinary URL untouched', async () => {
    const result = expectSuccess(
      await redactPayload({ url: 'https://api.example.com/path?charge=charge-1' }, options),
    );

    expect(result.redactions).toEqual([]);
    expect(result.value).toEqual({ url: 'https://api.example.com/path?charge=charge-1' });
  });

  test('handles a percent-encoded userinfo password', async () => {
    const result = expectSuccess(
      await redactPayload({ url: 'https://user:p%40ss@example.com/x' }, options),
    );

    expect(result.value).toMatchObject({
      url: { redacted: 'url-password', value: 'https://user:[REDACTED]@example.com/x' },
    });
    expect(canonicalText(result.value)).not.toContain('p%40ss');
  });

  test('leaves a non-URL string alone', async () => {
    const result = expectSuccess(await redactPayload({ url: 'not a url at all' }, options));
    expect(result.value).toEqual({ url: 'not a url at all' });
  });
});

describe('query parameter redaction', () => {
  test('a normalized HTTP query object redacts query-parameter secrets', async () => {
    const result = expectSuccess(
      await redactPayload(
        { query: { sig: 'opaque-signature-value', page: '2' } },
        { ...options, redactHttpQueryKeys: true },
      ),
    );

    expect(result.redactions).toEqual([
      { path: ['query', 'sig'], category: 'detected-token', equality: true },
    ]);
    expect(result.value).toMatchObject({
      query: { sig: { redacted: 'detected-token' }, page: '2' },
    });
    expect(canonicalText(result.value)).not.toContain('opaque-signature-value');
  });

  test('the same query object is untouched without the HTTP flag', async () => {
    const result = expectSuccess(
      await redactPayload({ query: { sig: 'opaque-signature-value', page: '2' } }, options),
    );

    expect(result.redactions).toEqual([]);
    expect(result.value).toEqual({ query: { sig: 'opaque-signature-value', page: '2' } });
  });

  test('a signed URL query parameter is redacted inside the URL', async () => {
    const result = expectSuccess(
      await redactPayload(
        { url: 'https://api.example.com/file?sig=opaque-signature-value' },
        options,
      ),
    );

    expect(result.value).toMatchObject({
      url: { redacted: 'detected-token', value: 'https://api.example.com/file?sig=[REDACTED]' },
    });
    expect(canonicalText(result.value)).not.toContain('opaque-signature-value');
  });

  test('a JWT embedded in a longer string is redacted', async () => {
    // Assembled at runtime from parts: a contiguous JWT-shaped literal in the
    // source would trip the secret scanner, and no valid-looking token is ever
    // committed (same discipline as the other token fixtures here).
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0In0', 'c2lnbmF0dXJl'].join('.');
    const result = expectSuccess(await redactPayload({ message: `Bearer ${jwt}` }, options));

    expect(result.redactions.length).toBe(1);
    expect(result.redactions[0]?.category).toBe('bearer-token');
    expect(canonicalText(result.value)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });
});

describe('residual secret scan', () => {
  test('no canonical output retains a known secret in any surface', async () => {
    const payloads: readonly unknown[] = [
      { authorization: `Bearer ${githubTokenFixture()}` },
      { token: 'opaque-review-value' },
      { url: 'https://user:url-secret-value@api.example.com/?token=embedded-opaque-secret' },
      { rows: [{ secretAccessKey: 'opaque-review-value' }, { safe: 'value' }] },
    ];

    for (const payload of payloads) {
      const result = expectSuccess(await redactPayload(payload, options));
      const canonical = canonicalText(result.value);
      expect(canonical).not.toContain(githubTokenFixture());
      expect(canonical).not.toContain('opaque-review-value');
      expect(canonical).not.toContain('url-secret-value');
      expect(canonical).not.toContain('embedded-opaque-secret');
    }
  });
});

describe('digest provider failures', () => {
  test('rejects a provider that returns a non-digest HMAC', async () => {
    expectFailureCode(
      await redactPayload(
        { password: 'dummy-secret' },
        {
          ...options,
          digestProvider: { ...digestProvider, hmacSha256: () => Promise.resolve('raw-dummy') },
        },
      ),
      'E_SCHEMA_CONSTRAINT',
    );
  });

  test('rejects a provider that returns an uppercase digest', async () => {
    expectFailureCode(
      await redactPayload(
        { password: 'dummy-secret' },
        {
          ...options,
          digestProvider: { ...digestProvider, hmacSha256: () => Promise.resolve('E'.repeat(64)) },
        },
      ),
      'E_SCHEMA_CONSTRAINT',
    );
  });

  test('converts a throwing provider into a bounded error', async () => {
    const result = await redactPayload(
      { password: 'dummy-secret' },
      {
        ...options,
        digestProvider: {
          ...digestProvider,
          hmacSha256: () => Promise.reject(new Error('provider exploded')),
        },
      },
    );

    const error = expectFailure(result);
    expect(error.code).toBe('E_SCHEMA_CONSTRAINT');
    expect(error.message).not.toContain('provider exploded');
    expect(JSON.stringify(error.details)).not.toContain('dummy-secret');
  });
});
