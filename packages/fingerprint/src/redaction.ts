/**
 * Secret redaction for fingerprint version 1.
 *
 * Redaction runs before canonicalization. If a secret is detected and salted
 * equality is required, the caller must supply a machine salt; SafePulse then
 * stores only a salted HMAC marker, never the secret value.
 */

import { failure, ok, type DomainResult } from './errors.js';
import {
  isSecretEqualityPolicy,
  MAX_PAYLOAD_DEPTH,
  MAX_REDACTION_NODES,
  MAX_REDACTION_RECORDS,
  type SecretEqualityPolicy,
} from './constants.js';
import { type DigestProvider, isUint8Array } from './digest.js';
import { canonicalizeJson, type JsonObject, type JsonValue } from './canonical.js';

export const REDACTION_CATEGORIES = [
  'authorization-header',
  'proxy-authorization-header',
  'cookie',
  'api-key',
  'access-token',
  'auth-token',
  'security-token',
  'password',
  'secret',
  'client-secret',
  'connection-string',
  'credentials',
  'private-key',
  'bearer-token',
  'url-password',
  'detected-token',
] as const;

export type RedactionCategory = (typeof REDACTION_CATEGORIES)[number];

export interface RedactionRecord {
  readonly path: readonly string[];
  readonly category: RedactionCategory;
  readonly equality: boolean;
}

export interface RedactionOptions {
  readonly digestProvider?: DigestProvider;
  readonly machineSalt?: Uint8Array;
  readonly secretEqualityPolicy?: SecretEqualityPolicy;
}

export interface RedactionSuccess {
  readonly value: JsonValue;
  readonly redactions: readonly RedactionRecord[];
}

interface RedactionOutcome {
  readonly value: JsonValue;
  readonly records: readonly RedactionRecord[];
}

interface SecretMarker {
  readonly redacted: RedactionCategory;
  readonly hmac?: string;
  readonly value?: string;
}

const secretKeys: readonly (readonly [RedactionCategory, readonly string[]])[] = [
  ['authorization-header', ['authorization']],
  ['proxy-authorization-header', ['proxyauthorization']],
  ['cookie', ['cookie', 'setcookie']],
  ['api-key', ['apikey', 'xapikey']],
  ['access-token', ['accesstoken', 'githubtoken', 'gittoken']],
  ['auth-token', ['authtoken']],
  ['security-token', ['securitytoken', 'sessiontoken', 'awssecuritytoken']],
  ['password', ['password', 'passwd', 'pwd', 'pgpassword', 'mysqlpwd', 'dbpassword']],
  ['secret', ['secret', 'secretkey']],
  ['client-secret', ['clientsecret']],
  ['connection-string', ['connectionstring', 'connectionstrings']],
  ['credentials', ['credentials', 'credential']],
  ['private-key', ['privatekey']],
  ['bearer-token', ['bearertoken']],
];

const tokenPatterns: readonly (readonly [RedactionCategory, RegExp])[] = [
  ['detected-token', /gh[pousr]_[A-Za-z0-9]{36}/],
  ['detected-token', /github_pat_[A-Za-z0-9_]{20,}/],
  ['detected-token', /sk_live_[A-Za-z0-9]{8,}/],
  ['detected-token', /sk_test_[A-Za-z0-9]{8,}/],
  ['detected-token', /rk_live_[A-Za-z0-9]{8,}/],
  ['detected-token', /whsec_[A-Za-z0-9]{8,}/],
  ['detected-token', /AKIA[0-9A-Z]{16}/],
  ['bearer-token', /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/],
];

const urlWithUserInfo = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/@]+@)([^/@]+)/;

const encoder = new TextEncoder();

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function secretKeyCategory(key: string): RedactionCategory | null {
  const normalized = normalizeKey(key);
  for (const [category, keys] of secretKeys) {
    if (keys.some((candidate) => normalized === candidate)) {
      return category;
    }
  }
  return null;
}

function stringSecretCategory(value: string): RedactionCategory | null {
  if (urlWithUserInfo.test(value)) {
    return 'url-password';
  }
  for (const [category, pattern] of tokenPatterns) {
    if (pattern.test(value)) {
      return category;
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

async function secretMarker(
  category: RedactionCategory,
  rawSecret: unknown,
  options: RedactionOptions,
): Promise<DomainResult<SecretMarker>> {
  const policy = options.secretEqualityPolicy ?? 'hmac';
  if (policy === 'omit') {
    return ok({ redacted: category });
  }

  if (options.digestProvider === undefined || options.machineSalt === undefined) {
    return failure(
      'E_REDACTION_SALT_REQUIRED',
      'a digest provider and machine salt are required for salted secret equality',
      { category },
    );
  }
  if (!isUint8Array(options.machineSalt)) {
    return failure('E_REDACTION_SALT_REQUIRED', 'machine salt must be a Uint8Array');
  }

  const rawCanonical = canonicalizeJson(rawSecret);
  if (!rawCanonical.ok) {
    return rawCanonical;
  }
  const hmac = await options.digestProvider.hmacSha256(
    options.machineSalt,
    encoder.encode(rawCanonical.value),
  );
  return ok({ redacted: category, hmac });
}

function markerValue(marker: SecretMarker): JsonObject {
  return {
    redacted: marker.redacted,
    ...(marker.hmac === undefined ? {} : { hmac: marker.hmac }),
  };
}

function sanitizedUrlWithUserInfo(value: string): string {
  return value.replace(
    /^([A-Za-z][A-Za-z0-9+-.]*:\/\/)([^/@]+)@/,
    (_match, scheme: string, userinfo: string) => {
      const separator = userinfo.indexOf(':');
      if (separator < 0) {
        return `${scheme}${userinfo}:[REDACTED]@`;
      }
      const user = userinfo.slice(0, separator);
      return `${scheme}${user}:[REDACTED]@`;
    },
  );
}

async function redactString(
  value: string,
  path: readonly string[],
  options: RedactionOptions,
): Promise<DomainResult<RedactionOutcome>> {
  const category = stringSecretCategory(value);
  if (category === null) {
    return ok({ value, records: [] });
  }

  const marker = await secretMarker(category, value, options);
  if (!marker.ok) {
    return marker;
  }

  if (category === 'url-password') {
    return ok({
      value: { ...markerValue(marker.value), value: sanitizedUrlWithUserInfo(value) },
      records: [{ path, category, equality: marker.value.hmac !== undefined }],
    });
  }

  return ok({
    value: markerValue(marker.value),
    records: [{ path, category, equality: marker.value.hmac !== undefined }],
  });
}

interface RedactionState {
  readonly nodes: { count: number };
  readonly ancestors: Set<object>;
}

async function redactValue(
  value: unknown,
  path: readonly string[],
  depth: number,
  state: RedactionState,
  options: RedactionOptions,
): Promise<DomainResult<RedactionOutcome>> {
  state.nodes.count += 1;
  if (state.nodes.count > MAX_REDACTION_NODES) {
    return failure('E_UNSUPPORTED_PAYLOAD', 'payload exceeds redaction node limit', {
      nodeCount: state.nodes.count,
      limit: MAX_REDACTION_NODES,
    });
  }
  if (depth > MAX_PAYLOAD_DEPTH) {
    return failure('E_UNSUPPORTED_PAYLOAD', 'payload exceeds redaction depth limit', {
      depth,
      limit: MAX_PAYLOAD_DEPTH,
    });
  }
  if (typeof value === 'object' && value !== null && state.ancestors.has(value)) {
    return failure('E_UNSUPPORTED_PAYLOAD', 'cyclic payloads are not supported', { depth });
  }

  if (value === null) {
    return ok({ value: null, records: [] });
  }
  if (typeof value === 'boolean') {
    return ok({ value, records: [] });
  }
  if (typeof value === 'string') {
    return redactString(value, path, options);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return failure('E_UNSUPPORTED_PAYLOAD', 'numbers must be finite', { depth });
    }
    return ok({ value, records: [] });
  }

  if (Array.isArray(value)) {
    state.ancestors.add(value);
    const entries: JsonValue[] = [];
    const records: RedactionRecord[] = [];
    for (const [index, entry] of value.entries()) {
      const redacted = await redactValue(
        entry,
        [...path, String(index)],
        depth + 1,
        state,
        options,
      );
      if (!redacted.ok) {
        state.ancestors.delete(value);
        return redacted;
      }
      entries.push(redacted.value.value);
      records.push(...redacted.value.records);
      if (records.length > MAX_REDACTION_RECORDS) {
        state.ancestors.delete(value);
        return failure('E_UNSUPPORTED_PAYLOAD', 'payload has too many redactions', {
          count: records.length,
          limit: MAX_REDACTION_RECORDS,
        });
      }
    }
    state.ancestors.delete(value);
    return ok({ value: entries, records });
  }

  if (!isPlainObject(value)) {
    return failure('E_UNSUPPORTED_PAYLOAD', 'objects must be plain JSON objects', { depth });
  }

  state.ancestors.add(value);
  const output: Record<string, JsonValue> = {};
  const records: RedactionRecord[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      state.ancestors.delete(value);
      return failure('E_UNSUPPORTED_PAYLOAD', 'unsafe object key', { key });
    }

    const category = secretKeyCategory(key);
    if (category !== null) {
      const marker = await secretMarker(category, entry, options);
      if (!marker.ok) {
        state.ancestors.delete(value);
        return marker;
      }
      output[key] = markerValue(marker.value);
      records.push({ path: [...path, key], category, equality: marker.value.hmac !== undefined });
      if (records.length > MAX_REDACTION_RECORDS) {
        state.ancestors.delete(value);
        return failure('E_UNSUPPORTED_PAYLOAD', 'payload has too many redactions', {
          count: records.length,
          limit: MAX_REDACTION_RECORDS,
        });
      }
      continue;
    }

    const redacted = await redactValue(entry, [...path, key], depth + 1, state, options);
    if (!redacted.ok) {
      state.ancestors.delete(value);
      return redacted;
    }
    output[key] = redacted.value.value;
    records.push(...redacted.value.records);
    if (records.length > MAX_REDACTION_RECORDS) {
      state.ancestors.delete(value);
      return failure('E_UNSUPPORTED_PAYLOAD', 'payload has too many redactions', {
        count: records.length,
        limit: MAX_REDACTION_RECORDS,
      });
    }
  }
  state.ancestors.delete(value);
  return ok({ value: output, records });
}

export async function redactPayload(
  payload: unknown,
  options: RedactionOptions = {},
): Promise<DomainResult<RedactionSuccess>> {
  const policyInput: unknown = options.secretEqualityPolicy ?? 'hmac';
  if (!isSecretEqualityPolicy(policyInput)) {
    return failure('E_REDACTION_REQUIRED', 'unsupported secret equality policy', {
      policy: String(policyInput),
    });
  }

  const state: RedactionState = { nodes: { count: 0 }, ancestors: new Set<object>() };
  const redacted = await redactValue(payload, [], 0, state, options);
  if (!redacted.ok) {
    return redacted;
  }
  return ok({ value: redacted.value.value, redactions: redacted.value.records });
}

export { secretKeyCategory, stringSecretCategory, sanitizedUrlWithUserInfo };
