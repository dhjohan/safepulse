/**
 * Deterministic payload normalization for SafePulse fingerprint version 1.
 *
 * Normalizers do not execute commands, resolve binaries, follow redirects, or
 * inspect response bodies. They only convert public request metadata into a
 * canonicalizable JSON value.
 */

import { failure, ok, type DomainResult } from './errors.js';
import type { FingerprintSurface } from './constants.js';
import { secretKeyCategory } from './secret-keys.js';

export interface CliPayloadInput {
  readonly executable: string;
  readonly argv: readonly string[];
}

export interface McpPayloadInput {
  readonly server: string;
  readonly toolName: string;
  readonly params: unknown;
}

export interface HttpPayloadInput {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

type ParsedFlagValue = boolean | string | readonly (boolean | string)[];
type ParsedFlags = Record<string, ParsedFlagValue>;

/**
 * Property names that must never reach a parsed map. They are rejected as
 * unsupported payloads instead of being assigned, because assigning them either
 * throws or silently replaces the map's prototype.
 */
const UNSAFE_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafePropertyName(name: string): boolean {
  return UNSAFE_PROPERTY_NAMES.has(name);
}

function nullPrototype<T extends object>(value: T): T {
  // `Object.setPrototypeOf` is typed as returning `any`; the prototype is
  // unchanged as far as the value's own type is concerned.
  Object.setPrototypeOf(value, null);
  return value;
}

// Flags whose value must never be consumed when it starts with a dash belong
// to the secret vocabulary (see `secret-keys.js`); those consume their value
// through `secretKeyCategory` below. Only ordinary value flags remain here.
const cliValueFlags = new Set([
  'title',
  'body',
  'base',
  'head',
  'repo',
  'branch',
  'message',
  'file',
]);

function failUnsupported(detail: string): DomainResult<unknown> {
  return failure('E_UNSUPPORTED_PAYLOAD', 'payload shape is not supported', { detail });
}

function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  return (value as readonly unknown[]).every((entry) => typeof entry === 'string');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function basename(executable: string): string {
  const separator = Math.max(executable.lastIndexOf('/'), executable.lastIndexOf('\\'));
  return separator < 0 ? executable : executable.slice(separator + 1);
}

function assignFlag(flags: ParsedFlags, name: string, value: ParsedFlagValue): void {
  const existing = flags[name];
  if (existing === undefined) {
    flags[name] = value;
    return;
  }

  const values =
    typeof existing === 'boolean' || typeof existing === 'string' ? [existing] : [...existing];
  if (typeof value === 'boolean' || typeof value === 'string') {
    values.push(value);
  } else {
    values.push(...value);
  }
  flags[name] = values;
}

function normalizeCliPayload({ executable, argv }: CliPayloadInput): DomainResult<unknown> {
  if (!nonEmptyString(executable)) {
    return failUnsupported('executable must be a non-empty string');
  }
  if (!isStringArray(argv) || argv.length === 0) {
    return failUnsupported('argv must be a non-empty string array');
  }
  if (argv.some((entry) => entry.trim().length === 0)) {
    return failUnsupported('argv must contain non-empty strings');
  }

  const subcommands: string[] = [];
  const operands: string[] = [];
  const flags: ParsedFlags = nullPrototype({});
  let sawFlag = false;
  let endOfOptions = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      return failUnsupported('argv has an empty slot');
    }

    if (endOfOptions) {
      // Everything after `--` is an operand, including something that looks
      // like a flag.
      operands.push(argument);
      continue;
    }

    if (argument === '--') {
      sawFlag = true;
      endOfOptions = true;
      continue;
    }

    // A leading dash followed by a digit is a negative value, not a flag.
    // Treating it as a short flag made `--depth -1` invent a flag named `1`.
    if (argument.startsWith('-') && argument.length > 1 && /^[0-9]$/.test(argument[1] ?? '')) {
      if (sawFlag) {
        operands.push(argument);
      } else {
        subcommands.push(argument);
      }
      sawFlag = true;
      continue;
    }

    if (!argument.startsWith('-')) {
      if (sawFlag) {
        operands.push(argument);
      } else {
        subcommands.push(argument);
      }
      continue;
    }

    sawFlag = true;
    const equals = argument.indexOf('=');
    if (argument.startsWith('--')) {
      const rawName = equals >= 0 ? argument.slice(2, equals) : argument.slice(2);
      if (rawName.length === 0) {
        return failUnsupported('long flag has no name');
      }
      if (isUnsafePropertyName(rawName)) {
        return failUnsupported('long flag name is not supported');
      }

      // Case is preserved. CLI flags are frequently case-sensitive, and
      // lowercasing them made distinct requests such as `--Force` and
      // `--force` normalize to the same representation.
      const name = rawName;
      if (equals >= 0) {
        const value = argument.slice(equals + 1);
        if (value.length === 0) {
          return failUnsupported('long flag value is empty');
        }
        assignFlag(flags, name, value);
        continue;
      }

      const next = argv[index + 1];
      // A secret flag's value is consumed even when it starts with a single
      // dash: `--password -secret` must not leak `-secret` as a flag cluster
      // of single-character keys. A long flag is never consumed as a value:
      // it is itself a flag, and swallowing one would hide an altering long
      // flag such as `--delete` or `--output=/tmp/out` from classification.
      if (secretKeyCategory(name) !== null && next !== undefined && !next.startsWith('--')) {
        assignFlag(flags, name, next);
        index += 1;
        continue;
      }
      if (cliValueFlags.has(name) && next !== undefined && !next.startsWith('-')) {
        assignFlag(flags, name, next);
        index += 1;
        continue;
      }
      assignFlag(flags, name, true);
      continue;
    }

    const rawShort = equals >= 0 ? argument.slice(1, equals) : argument.slice(1);
    if (rawShort.length === 0) {
      return failUnsupported('short flag has no name');
    }
    if (isUnsafePropertyName(rawShort)) {
      return failUnsupported('short flag name is not supported');
    }

    // Case is preserved. No adapter-independent alias table is applied: the
    // normalizer receives only an executable name, and applying one tool's
    // short aliases to another executable changes the meaning of its argv.
    const alias = rawShort;

    if (equals >= 0) {
      const value = argument.slice(equals + 1);
      if (value.length === 0) {
        return failUnsupported('short flag value is empty');
      }
      assignFlag(flags, alias, value);
      continue;
    }

    const next = argv[index + 1];
    // Same rule as the long-flag branch above: a single-dash value is consumed
    // so it does not leak as a cluster of single-character flag keys, but a
    // long flag is never swallowed as a secret's value, or an altering
    // `--delete` / `--output=/tmp/out` would hide from classification.
    if (secretKeyCategory(alias) !== null && next !== undefined && !next.startsWith('--')) {
      assignFlag(flags, alias, next);
      index += 1;
      continue;
    }
    if (cliValueFlags.has(alias) && next !== undefined && !next.startsWith('-')) {
      assignFlag(flags, alias, next);
      index += 1;
      continue;
    }
    assignFlag(flags, alias, true);
  }

  return ok({
    executable: basename(executable),
    subcommands,
    operands,
    flags,
    includesRawArgv: false,
  });
}

function normalizeHttpPayload({ method, url, body }: HttpPayloadInput): DomainResult<unknown> {
  if (!nonEmptyString(method)) {
    return failUnsupported('method must be a non-empty string');
  }
  if (!nonEmptyString(url)) {
    return failUnsupported('url must be a non-empty string');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return failUnsupported('url is not a valid absolute URL');
  }

  const query: Record<string, string | string[]> = nullPrototype({});
  for (const [key, value] of parsedUrl.searchParams.entries()) {
    if (isUnsafePropertyName(key)) {
      return failUnsupported('query parameter name is not supported');
    }
    const existing = query[key];
    if (existing === undefined) {
      query[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      query[key] = [existing, value];
    }
  }

  const userinfo =
    parsedUrl.username.length > 0 || parsedUrl.password.length > 0
      ? { username: parsedUrl.username, password: parsedUrl.password }
      : null;

  return ok({
    method: method.toUpperCase(),
    scheme: parsedUrl.protocol.replace(/:$/, ''),
    host: parsedUrl.host,
    path: parsedUrl.pathname,
    query,
    userinfo,
    body,
    includesHeaders: false,
  });
}

function normalizeMcpPayload({ server, toolName, params }: McpPayloadInput): DomainResult<unknown> {
  if (!nonEmptyString(server)) {
    return failUnsupported('server must be a non-empty string');
  }
  if (!nonEmptyString(toolName)) {
    return failUnsupported('toolName must be a non-empty string');
  }
  return ok({ server, toolName, params });
}

export function normalizeSurfacePayload(
  surface: FingerprintSurface,
  payload: unknown,
): DomainResult<unknown> {
  if (typeof payload !== 'object' || payload === null) {
    return failUnsupported('payload must be an object');
  }

  switch (surface) {
    case 'cli':
      return normalizeCliPayload(payload as CliPayloadInput);
    case 'mcp':
      return normalizeMcpPayload(payload as McpPayloadInput);
    case 'http':
      return normalizeHttpPayload(payload as HttpPayloadInput);
    default:
      return failUnsupported('unsupported fingerprint surface');
  }
}
