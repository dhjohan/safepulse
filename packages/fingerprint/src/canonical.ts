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
  private bytes = 0;

  /**
   * Appends a chunk and enforces the canonical byte budget while emitting, so
   * an oversized payload is rejected without assembling the full canonical
   * string. The contract boundary is unchanged.
   */
  private push(text: string): DomainResult<void> {
    const size = byteLengthOfUtf8(text);
    if (this.bytes + size > MAX_CANONICAL_BYTES) {
      return failure('E_PAYLOAD_TOO_LARGE', 'canonical payload exceeds byte limit', {
        limit: MAX_CANONICAL_BYTES,
      });
    }
    this.chunks.push(text);
    this.bytes += size;
    return okVoid();
  }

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
      return this.push('null');
    }

    if (typeof value === 'boolean') {
      return this.push(value ? 'true' : 'false');
    }

    if (typeof value === 'string') {
      return this.push(JSON.stringify(value));
    }

    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return failure('E_CANONICALIZATION', 'numbers must be finite', { number: String(value) });
      }
      return this.push(String(value));
    }

    if (isUnknownArray(value)) {
      if (ancestors.has(value)) {
        return failure('E_CANONICALIZATION', 'cyclic arrays are not supported');
      }
      ancestors.add(value);
      const opened = this.push('[');
      if (!opened.ok) {
        return opened;
      }
      for (const [index, entry] of value.entries()) {
        if (index > 0) {
          const separated = this.push(',');
          if (!separated.ok) {
            ancestors.delete(value);
            return separated;
          }
        }
        const encoded = this.text(entry, depth + 1, ancestors);
        if (!encoded.ok) {
          ancestors.delete(value);
          return encoded;
        }
      }
      ancestors.delete(value);
      return this.push(']');
    }

    if (!isPlainObject(value)) {
      return failure('E_CANONICALIZATION', 'objects must be plain JSON objects');
    }

    if (ancestors.has(value)) {
      return failure('E_CANONICALIZATION', 'cyclic objects are not supported');
    }
    ancestors.add(value);
    const entries = Object.entries(value).sort(([left], [right]) => compareKeysUtf16(left, right));
    const opened = this.push('{');
    if (!opened.ok) {
      return opened;
    }
    let wroteKey = false;
    for (const [key, entry] of entries) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        ancestors.delete(value);
        return failure('E_CANONICALIZATION', 'unsafe object key', { key });
      }
      if (!isJsonValue(entry)) {
        ancestors.delete(value);
        return failure('E_CANONICALIZATION', 'object value is not a supported JSON value', { key });
      }
      if (wroteKey) {
        const separated = this.push(',');
        if (!separated.ok) {
          ancestors.delete(value);
          return separated;
        }
      }
      const wroteName = this.push(JSON.stringify(key));
      if (!wroteName.ok) {
        ancestors.delete(value);
        return wroteName;
      }
      const wroteColon = this.push(':');
      if (!wroteColon.ok) {
        ancestors.delete(value);
        return wroteColon;
      }
      wroteKey = true;
      const encoded = this.text(entry, depth + 1, ancestors);
      if (!encoded.ok) {
        ancestors.delete(value);
        return encoded;
      }
    }
    ancestors.delete(value);
    return this.push('}');
  }

  canonicalize(value: unknown): DomainResult<string> {
    const written = this.text(value, 0, new Set<object>());
    if (!written.ok) {
      return written;
    }
    // The byte budget was enforced while emitting, so the joined result is
    // already known to fit.
    return { ok: true, value: this.chunks.join('') };
  }
}

/** Canonicalizes a safe JSON value according to RFC 8785-compatible rules. */
export function canonicalizeJson(value: unknown): DomainResult<string> {
  return new CanonicalWriter().canonicalize(value);
}

export function byteLengthOfUtf8(value: string): number {
  return encoder.encode(value).length;
}
