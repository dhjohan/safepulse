/**
 * RFC 8785 JSON Canonicalization Scheme implementation for the safe JSON subset
 * used by SafePulse.
 *
 * The function accepts only values that can be round-tripped through strict
 * JSON without changing meaning. It rejects ambiguity instead of guessing, and
 * it rejects non-plain objects to avoid prototype coercion and side effects.
 */

import { failure, okVoid, type DomainResult } from './errors.js';
import { MAX_CANONICAL_BYTES, MAX_PAYLOAD_DEPTH } from './constants.js';

export interface JsonObject {
  [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];
export type JsonValue = null | boolean | number | string | JsonObject | JsonArray;

const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) {
    return true;
  }
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return true;
    case 'number':
      return Number.isFinite(value);
    default:
      return Array.isArray(value) || isPlainObject(value);
  }
}

function compareKeysUtf16(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

class CanonicalWriter {
  private readonly chunks: string[] = [];

  private text(value: unknown, depth: number, ancestors: Set<object>): DomainResult<void> {
    if (depth > MAX_PAYLOAD_DEPTH) {
      return failure('E_CANONICALIZATION', 'payload depth exceeds the canonicalization contract', {
        depth,
        limit: MAX_PAYLOAD_DEPTH,
      });
    }

    if (!isJsonValue(value)) {
      return failure('E_CANONICALIZATION', 'value is not a supported JSON value');
    }

    if (value === null) {
      this.chunks.push('null');
      return okVoid();
    }

    if (typeof value === 'boolean') {
      this.chunks.push(value ? 'true' : 'false');
      return okVoid();
    }

    if (typeof value === 'string') {
      this.chunks.push(JSON.stringify(value));
      return okVoid();
    }

    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return failure('E_CANONICALIZATION', 'numbers must be finite', { number: String(value) });
      }
      this.chunks.push(String(value));
      return okVoid();
    }

    if (isUnknownArray(value)) {
      if (ancestors.has(value)) {
        return failure('E_CANONICALIZATION', 'cyclic arrays are not supported');
      }
      ancestors.add(value);
      this.chunks.push('[');
      for (const [index, entry] of value.entries()) {
        if (index > 0) {
          this.chunks.push(',');
        }
        const encoded = this.text(entry, depth + 1, ancestors);
        if (!encoded.ok) {
          ancestors.delete(value);
          return encoded;
        }
      }
      ancestors.delete(value);
      this.chunks.push(']');
      return okVoid();
    }

    if (!isPlainObject(value)) {
      return failure('E_CANONICALIZATION', 'objects must be plain JSON objects');
    }

    if (ancestors.has(value)) {
      return failure('E_CANONICALIZATION', 'cyclic objects are not supported');
    }
    ancestors.add(value);
    const entries = Object.entries(value).sort(([left], [right]) => compareKeysUtf16(left, right));
    this.chunks.push('{');
    let wroteKey = false;
    for (const [key, entry] of entries) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return failure('E_CANONICALIZATION', 'unsafe object key', { key });
      }
      if (!isJsonValue(entry)) {
        return failure('E_CANONICALIZATION', 'object value is not a supported JSON value', { key });
      }
      if (wroteKey) {
        this.chunks.push(',');
      }
      this.chunks.push(JSON.stringify(key));
      this.chunks.push(':');
      wroteKey = true;
      const encoded = this.text(entry, depth + 1, ancestors);
      if (!encoded.ok) {
        ancestors.delete(value);
        return encoded;
      }
    }
    ancestors.delete(value);
    this.chunks.push('}');
    return okVoid();
  }

  canonicalize(value: unknown): DomainResult<string> {
    const written = this.text(value, 0, new Set<object>());
    if (!written.ok) {
      return written;
    }
    const canonical = this.chunks.join('');
    const bytes = encoder.encode(canonical);
    if (bytes.length > MAX_CANONICAL_BYTES) {
      return failure('E_PAYLOAD_TOO_LARGE', 'canonical payload exceeds byte limit', {
        byteLength: bytes.length,
        limit: MAX_CANONICAL_BYTES,
      });
    }
    return { ok: true, value: canonical };
  }
}

/** Canonicalizes a safe JSON value according to RFC 8789-compatible rules. */
export function canonicalizeJson(value: unknown): DomainResult<string> {
  return new CanonicalWriter().canonicalize(value);
}

export function byteLengthOfUtf8(value: string): number {
  return encoder.encode(value).length;
}
