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
import { type DigestProvider, isSha256Digest, isUint8Array } from './digest.js';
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
}

/**
 * Field names that carry credential, signing, or session material.
 *
 * Matching is exact after alphanumeric normalization, so near misses such as
 * `tokenCount`, `tokenizer`, and `secretary` are deliberately not redacted.
 * Ambiguous names such as a bare `key`, `auth`, or `description` are absent by
 * design: they are object keys, and redacting them would destroy safe metadata
 * without protecting a secret.
 */
const secretKeys: readonly (readonly [RedactionCategory, readonly string[]])[] = [
  ['authorization-header', ['authorization']],
  ['proxy-authorization-header', ['proxyauthorization']],
  ['cookie', ['cookie', 'setcookie']],
  ['api-key', ['apikey', 'xapikey', 'xgoogapikey', 'googleapikey', 'apikeyid']],
  [
    'access-token',
    [
      'accesstoken',
      'githubtoken',
      'gittoken',
      'token',
      'refreshtoken',
      'idtoken',
      'oauth2token',
      'personaltoken',
    ],
  ],
  ['auth-token', ['authtoken']],
  [
    'security-token',
    [
      'securitytoken',
      'sessiontoken',
      'awssecuritytoken',
      'awssessiontoken',
      'xamzsecuritytoken',
      'awssecuritycredentials',
    ],
  ],
  ['password', ['password', 'passwd', 'pwd', 'pgpassword', 'mysqlpwd', 'dbpassword']],
  ['secret', ['secret', 'secretkey', 'secretaccesskey', 'awssecretaccesskey', 'signingsecret']],
  ['client-secret', ['clientsecret']],
  ['connection-string', ['connectionstring', 'connectionstrings']],
  ['credentials', ['credentials', 'credential']],
  ['private-key', ['privatekey']],
  ['bearer-token', ['bearertoken']],
  ['detected-token', ['signature', 'signaturekey', 'xamzsignature', 'gosignature']],
];

/**
 * Query parameter names that carry credential or signing material. This is a
 * superset of the field table plus `sig`, which is common in signed URLs but
 * too ambiguous to redact as a generic object key.
 */
const secretQueryKeys: readonly string[] = [
  'apikey',
  'xapikey',
  'xgoogapikey',
  'googleapikey',
  'accesstoken',
  'authtoken',
  'token',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'securitytoken',
  'awssessiontoken',
  'xamzsecuritytoken',
  'signature',
  'sig',
  'xamzsignature',
  'gosignature',
  'password',
  'passwd',
  'pwd',
  'secret',
  'secretkey',
  'secretaccesskey',
  'awssecretaccesskey',
  'clientsecret',
  'connectionstring',
  'credentials',
  'privatekey',
  'bearertoken',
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

const encoder = new TextEncoder();

/** Marker written in place of redacted material. */
const REDACTION_PLACEHOLDER = '[REDACTED]';

/**
 * True when a parsed component is the placeholder rather than real material.
 *
 * `URL` percent-encodes brackets in userinfo, so `[REDACTED]` reads back as
 * `%5BREDACTED%5D` after a round trip. Both forms are accepted.
 */
function isPlaceholder(value: string): boolean {
  return value === REDACTION_PLACEHOLDER || value === encodeURIComponent(REDACTION_PLACEHOLDER);
}

function isTokenShaped(value: string): boolean {
  return tokenPatterns.some(([, pattern]) => pattern.test(value));
}

/**
 * Applies structured URL parsing to decide whether a URL carries credential or
 * signing material, and produces a sanitized representation when one can be
 * proven secret-free.
 *
 * A username with no password is not a password and is not redacted as one. A
 * sanitized value of `null` means no secret-free representation could be
 * produced, so only the marker is kept and the readable URL is dropped
 * entirely.
 */
interface UrlSecretFinding {
  readonly category: RedactionCategory;
  readonly sanitized: string | null;
}

interface UrlParts {
  readonly beforeQuery: string;
  readonly query: string | null;
  readonly fragment: string | null;
}

const userInfoPrefix = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@]*)@/;

/** Splits a URL string without re-encoding any component. */
function splitUrl(value: string): UrlParts {
  const question = value.indexOf('?');
  if (question < 0) {
    const hash = value.indexOf('#');
    if (hash < 0) {
      return { beforeQuery: value, query: null, fragment: null };
    }
    return { beforeQuery: value.slice(0, hash), query: null, fragment: value.slice(hash + 1) };
  }
  const hash = value.indexOf('#', question + 1);
  if (hash < 0) {
    return {
      beforeQuery: value.slice(0, question),
      query: value.slice(question + 1),
      fragment: null,
    };
  }
  return {
    beforeQuery: value.slice(0, question),
    query: value.slice(question + 1, hash),
    fragment: value.slice(hash + 1),
  };
}

function joinUrl(parts: UrlParts): string {
  let joined = parts.beforeQuery;
  if (parts.query !== null) {
    joined += `?${parts.query}`;
  }
  if (parts.fragment !== null) {
    joined += `#${parts.fragment}`;
  }
  return joined;
}

function decodeQueryComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Indices of query pairs that carry credential or signing material. */
function sensitiveQueryPairs(query: string): readonly number[] {
  const indices: number[] = [];
  const pairs = query.split('&');
  for (const [index, pair] of pairs.entries()) {
    if (pair.length === 0) {
      continue;
    }
    const equals = pair.indexOf('=');
    const rawKey = equals < 0 ? pair : pair.slice(0, equals);
    const rawValue = equals < 0 ? '' : pair.slice(equals + 1);
    const decodedValue = decodeQueryComponent(rawValue);
    if (
      secretQueryKeys.includes(normalizeKey(decodeQueryComponent(rawKey))) ||
      isTokenShaped(rawValue) ||
      isTokenShaped(decodedValue)
    ) {
      indices.push(index);
    }
  }
  return indices;
}

/**
 * True when a sanitized URL provably retains no credential material.
 *
 * The check is deliberately redundant: it looks for the original password in
 * both raw and percent-encoded form, re-parses the result, and scans the whole
 * string for token shapes. A query key that merely *names* a credential is not
 * itself a secret, so a key is only rejected when its value still holds real
 * material. Any doubt omits the readable value entirely.
 */
function isSecretFreeUrl(candidate: string, password: string): boolean {
  if (password.length > 0) {
    const encoded = encodeURIComponent(password);
    if (candidate.includes(password) || candidate.includes(encoded)) {
      return false;
    }
  }
  let reparsed: URL;
  try {
    reparsed = new URL(candidate);
  } catch {
    return false;
  }
  if (reparsed.password.length > 0 && !isPlaceholder(reparsed.password)) {
    return false;
  }
  for (const [key, entry] of reparsed.searchParams.entries()) {
    if (secretQueryKeys.includes(normalizeKey(key)) && !isPlaceholder(entry)) {
      return false;
    }
    if (isTokenShaped(entry) && !isPlaceholder(entry)) {
      return false;
    }
  }
  return !isTokenShaped(candidate);
}

function urlSecretFinding(value: string): UrlSecretFinding | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  const parts = splitUrl(value);
  const hasPassword = parsed.password.length > 0;
  const sensitivePairs = parts.query === null ? [] : sensitiveQueryPairs(parts.query);

  if (!hasPassword && sensitivePairs.length === 0) {
    return null;
  }

  const category: RedactionCategory = hasPassword ? 'url-password' : 'detected-token';

  const userinfoMatch = userInfoPrefix.exec(parts.beforeQuery);
  if (hasPassword && userinfoMatch === null) {
    // A password the parser found cannot be located for replacement, so no
    // safe representation exists. Keep only the marker.
    return { category, sanitized: null };
  }

  let beforeQuery = parts.beforeQuery;
  if (hasPassword && userinfoMatch !== null) {
    const userinfo = userinfoMatch[2] ?? '';
    const separator = userinfo.indexOf(':');
    const username = separator < 0 ? userinfo : userinfo.slice(0, separator);
    beforeQuery = beforeQuery.replace(
      userinfoMatch[0],
      `${userinfoMatch[1] ?? ''}${username}:[REDACTED]@`,
    );
  }

  let query = parts.query;
  if (query !== null && sensitivePairs.length > 0) {
    const pairs = query.split('&');
    for (const index of sensitivePairs) {
      const pair = pairs[index] ?? '';
      const equals = pair.indexOf('=');
      const key = equals < 0 ? pair : pair.slice(0, equals);
      pairs[index] = `${key}=[REDACTED]`;
    }
    query = pairs.join('&');
  }

  const candidate = joinUrl({ beforeQuery, query, fragment: parts.fragment });
  return {
    category,
    sanitized: isSecretFreeUrl(candidate, parsed.password) ? candidate : null,
  };
}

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

interface StringSecretFinding {
  readonly category: RedactionCategory;
  readonly url: UrlSecretFinding | null;
}

function stringSecretFinding(value: string): StringSecretFinding | null {
  const url = urlSecretFinding(value);
  if (url !== null) {
    return { category: url.category, url };
  }
  for (const [category, pattern] of tokenPatterns) {
    if (pattern.test(value)) {
      return { category, url: null };
    }
  }
  return null;
}

function stringSecretCategory(value: string): RedactionCategory | null {
  return stringSecretFinding(value)?.category ?? null;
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
  let hmac: string;
  try {
    hmac = await options.digestProvider.hmacSha256(
      options.machineSalt,
      encoder.encode(rawCanonical.value),
    );
  } catch {
    return failure(
      'E_SCHEMA_CONSTRAINT',
      'digest provider failed while computing salted secret equality',
      { category },
    );
  }
  if (!isSha256Digest(hmac)) {
    return failure(
      'E_SCHEMA_CONSTRAINT',
      'digest provider returned an invalid HMAC-SHA-256 digest',
      { category },
    );
  }
  return ok({ redacted: category, hmac });
}

function markerValue(marker: SecretMarker): JsonObject {
  return {
    redacted: marker.redacted,
    ...(marker.hmac === undefined ? {} : { hmac: marker.hmac }),
  };
}

async function redactString(
  value: string,
  path: readonly string[],
  options: RedactionOptions,
): Promise<DomainResult<RedactionOutcome>> {
  const finding = stringSecretFinding(value);
  if (finding === null) {
    return ok({ value, records: [] });
  }
  const { category, url } = finding;

  const marker = await secretMarker(category, value, options);
  if (!marker.ok) {
    return marker;
  }

  // A URL marker keeps a readable URL only when it could be proven secret-free.
  // When sanitization cannot guarantee that, the readable value is dropped and
  // only the redaction marker survives.
  const redacted =
    url !== null && url.sanitized !== null
      ? { ...markerValue(marker.value), value: url.sanitized }
      : markerValue(marker.value);

  return ok({
    value: redacted,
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

export { secretKeyCategory, stringSecretCategory };
