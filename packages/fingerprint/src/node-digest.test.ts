/**
 * Node digest adapter tests.
 */

import { describe, expect, test } from 'vitest';

import { isSha256Digest } from './digest.js';
import { createNodeDigestProvider } from './node-digest.js';

const provider = createNodeDigestProvider();

describe('node digest provider', () => {
  test('computes the canonical empty SHA-256 digest', async () => {
    const digest = await provider.sha256(new Uint8Array());
    expect(digest).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(isSha256Digest(digest)).toBe(true);
  });

  test('computes a deterministic SHA-256 digest', async () => {
    const first = await provider.sha256(new TextEncoder().encode('safepulse-input'));
    const second = await provider.sha256(new TextEncoder().encode('safepulse-input'));
    expect(first).toBe(second);
    expect(isSha256Digest(first)).toBe(true);
  });

  test('computes deterministic HMAC-SHA-256 values', async () => {
    const key = new TextEncoder().encode('key');
    const data = new TextEncoder().encode('The quick brown fox jumps over the lazy dog');
    const first = await provider.hmacSha256(key, data);
    const second = await provider.hmacSha256(key, data);
    expect(first).toBe(second);
    expect(first).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
    expect(isSha256Digest(first)).toBe(true);
  });
});
