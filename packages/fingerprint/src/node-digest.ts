/**
 * Node-only digest adapter.
 *
 * This module is intentionally isolated from the pure fingerprint export. It is
 * the only production module outside tests that imports a Node built-in, and it
 * exists so callers can make the cryptographic provider boundary explicit.
 */

import { createHash, createHmac } from 'node:crypto';

import type { DigestProvider } from './digest.js';

export function createNodeDigestProvider(): DigestProvider {
  return {
    sha256(data: Uint8Array): Promise<string> {
      return Promise.resolve(createHash('sha256').update(data).digest('hex'));
    },

    hmacSha256(key: Uint8Array, data: Uint8Array): Promise<string> {
      return Promise.resolve(createHmac('sha256', key).update(data).digest('hex'));
    },
  };
}
