/**
 * Deterministic payload normalization for SafePulse fingerprint version 1.
 *
 * Normalizers do not execute commands, resolve binaries, follow redirects, or
 * inspect response bodies. They only convert public request metadata into a
 * canonicalizable JSON value.
 */

import { failure, ok, type DomainResult } from './errors.js';
import type { FingerprintSurface } from './constants.js';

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

const cliValueFlags = new Set([
  'title',
  'body',
  'base',
  'head',
  'repo',
  'branch',
  'message',
  'file',
  'password',
  'passwd',
  'pwd',
  'token',
  'api-key',
  'secret',
  'authorization',
  'connection-string',
  'client-secret',
  'access-token',
  'auth-token',
  'credentials',
  'private-key',
]);

const cliShortAliases: Readonly<Record<string, string>> = {
  t: 'title',
  b: 'body',
  B: 'base',
  H: 'head',
  R: 'repo',
};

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
  const flags: ParsedFlags = {};
  let sawFlag = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      return failUnsupported('argv has an empty slot');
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

      const name = rawName.toLowerCase();
      if (equals >= 0) {
        const value = argument.slice(equals + 1);
        if (value.length === 0) {
          return failUnsupported('long flag value is empty');
        }
        assignFlag(flags, name, value);
        continue;
      }

      const next = argv[index + 1];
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

    const alias = cliShortAliases[rawShort] ?? rawShort.toLowerCase();
    if (alias.length === 0) {
      return failUnsupported('short flag has no name');
    }

    if (equals >= 0) {
      const value = argument.slice(equals + 1);
      if (value.length === 0) {
        return failUnsupported('short flag value is empty');
      }
      assignFlag(flags, alias, value);
      continue;
    }

    const next = argv[index + 1];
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

  const query: Record<string, string | string[]> = {};
  for (const [key, value] of parsedUrl.searchParams.entries()) {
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
