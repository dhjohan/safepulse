/**
 * Pure digest provider boundary.
 *
 * Production code in this package never computes a digest itself and never
 * imports Node crypto directly. That keeps the canonicalization and redaction
 * core portable and makes the cryptographic boundary explicit.
 */

export interface DigestProvider {
  /** Returns a lowercase hexadecimal SHA-256 digest. */
  sha256(data: Uint8Array): Promise<string>;

  /** Returns a lowercase hexadecimal HMAC-SHA-256 digest. */
  hmacSha256(key: Uint8Array, data: Uint8Array): Promise<string>;
}

const LOWERCASE_HEX_64 = /^[0-9a-f]{64}$/;

export function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && LOWERCASE_HEX_64.test(value);
}

export function isUint8Array(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}
