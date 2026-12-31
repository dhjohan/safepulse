/**
 * `safepulse` operator CLI: pure argv parsing and validation.
 *
 * Everything a user can pass is checked here, before anything is connected or
 * sent. Pure and platform-injectable so it is unit-testable without a daemon.
 * Connection flags and command arguments are deliberately separate: the
 * connection flags (`--instance`, `--runtime-dir`, `--operator-credential`,
 * `--response-timeout-ms`) are valid on every command, while command-specific
 * flags are valid only on the commands that carry them.
 */

import { IdentifierSchema, UtcTimestampSchema } from '@safepulse/schema';

/** Bounds for `--batch-size`; mirrors `LEDGER_LIMITS.maxRetentionBatchSize`. */
export const MAX_RETENTION_BATCH_SIZE = 500;

/** The default instance selector; mirrors 5A.2's host default. */
export const DEFAULT_INSTANCE = 'ledgerd';

export type CliCommandKind =
  | 'status'
  | 'describe'
  | 'integrity-inspect'
  | 'intent-get'
  | 'claims-list'
  | 'recovery-run'
  | 'retention-run'
  | 'quiesce'
  | 'resume'
  | 'reacquire'
  | 'shutdown';

/**
 * Parsed, validated command. A discriminated union on `kind`: fields a command
 * does not carry are absent from the type, not just from the value.
 */
export type CliCommandOptions =
  | { readonly kind: 'status' }
  | { readonly kind: 'describe' }
  | { readonly kind: 'integrity-inspect' }
  | { readonly kind: 'intent-get'; readonly intentId: string }
  | { readonly kind: 'claims-list'; readonly intentId: string }
  | { readonly kind: 'recovery-run'; readonly recoveredAt: string }
  | {
      readonly kind: 'retention-run';
      readonly retainedAt: string;
      readonly maxFailedSafeAgeDays: number;
      readonly batchSize: number;
    }
  | { readonly kind: 'quiesce'; readonly timeoutMs?: number }
  | { readonly kind: 'resume' }
  | { readonly kind: 'reacquire' }
  | { readonly kind: 'shutdown'; readonly timeoutMs?: number };

/** Parsed, validated connection options. */
export interface CliConnectionOptions {
  readonly instance: string;
  readonly operatorCredential: string;
  readonly runtimeDir?: string;
  readonly responseTimeoutMs?: number;
}

export interface CliOptions {
  readonly command: CliCommandOptions;
  readonly connection: CliConnectionOptions;
}

export type CliArgvParseResult =
  | { readonly ok: true; readonly options: CliOptions }
  | { readonly ok: false; readonly error: string };

/** Flags that must never be accepted: the operator facade has no role switch. */
const REJECTED_FLAGS: ReadonlySet<string> = new Set(['--role', '--endpoint']);

/** Flags valid on every command. */
const CONNECTION_FLAGS: ReadonlySet<string> = new Set([
  '--instance',
  '--runtime-dir',
  '--operator-credential',
  '--response-timeout-ms',
]);

/** Command-specific flags and which of them each command requires. */
const COMMAND_SPEC: Readonly<
  Record<
    CliCommandKind,
    { readonly flags: readonly string[]; readonly required: readonly string[] }
  >
> = {
  status: { flags: [], required: [] },
  describe: { flags: [], required: [] },
  'integrity-inspect': { flags: [], required: [] },
  'intent-get': { flags: [], required: [] },
  'claims-list': { flags: [], required: [] },
  'recovery-run': { flags: ['--recovered-at'], required: ['--recovered-at'] },
  'retention-run': {
    flags: ['--retained-at', '--max-failed-safe-age-days', '--batch-size'],
    required: ['--retained-at', '--max-failed-safe-age-days', '--batch-size'],
  },
  quiesce: { flags: ['--timeout-ms'], required: [] },
  resume: { flags: [], required: [] },
  reacquire: { flags: [], required: [] },
  shutdown: { flags: ['--timeout-ms'], required: [] },
};

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...REJECTED_FLAGS,
  ...CONNECTION_FLAGS,
  ...Object.values(COMMAND_SPEC).flatMap((spec) => spec.flags),
]);

/**
 * Echoes at most a safe token fragment; anything else becomes a placeholder.
 * Messages never carry caller-supplied values verbatim.
 */
function echoToken(raw: string): string {
  const match = /^[A-Za-z0-9-]{1,32}/.exec(raw);
  return match ? match[0] : '<arg>';
}

/** Echoes at most a flag name (never an embedded value); else a placeholder. */
function echoFlag(raw: string): string {
  const match = /^--[A-Za-z0-9-]{1,64}/.exec(raw);
  return match ? match[0] : '<flag>';
}

/** Parses a digit-only integer, never a scientific/float form. */
function parseDigitsInteger(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function parseTimestampFlag(
  flag: string,
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const parsed = UtcTimestampSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid ${flag}: expected a UTC RFC 3339 timestamp (e.g. 2026-02-01T10:00:00Z)`,
    };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Parses operator CLI argv. `platform` defaults to the host; pass it explicitly
 * in tests. `runtimeDir` is required on POSIX (the endpoint resolver requires
 * it there too); on Windows it is optional and ignored by the endpoint
 * resolver.
 */
export function parseCliArgv(
  argv: readonly string[],
  options: { platform?: string } = {},
): CliArgvParseResult {
  const platform = options.platform ?? process.platform;
  const isPosix = platform !== 'win32';

  const positional: string[] = [];
  const flags = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    if (REJECTED_FLAGS.has(token)) {
      return { ok: false, error: `unsupported flag: ${echoFlag(token)}` };
    }
    if (!KNOWN_FLAGS.has(token)) {
      return { ok: false, error: `unknown flag: ${echoFlag(token)}` };
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, error: `flag ${echoFlag(token)} requires a value` };
    }
    if (flags.has(token)) {
      return { ok: false, error: `duplicate flag: ${echoFlag(token)}` };
    }
    flags.set(token, value);
    index += 1;
  }

  const classified = classifyCommand(positional);
  if (!classified.ok) {
    return classified;
  }
  const kind = classified.kind;
  let intentId: string | undefined;
  if (kind === 'intent-get' || kind === 'claims-list') {
    const rawIntentId = classified.intentId;
    // classifyCommand already verified that exactly one intent-id positional
    // follows; the schema gates the shape.
    const parsedIntentId = IdentifierSchema.safeParse(rawIntentId);
    if (!parsedIntentId.success) {
      return {
        ok: false,
        error: `invalid intentId: expected an identifier of 8-64 characters`,
      };
    }
    intentId = parsedIntentId.data;
  }

  const spec = COMMAND_SPEC[kind];
  for (const flag of flags.keys()) {
    if (CONNECTION_FLAGS.has(flag) || spec.flags.includes(flag)) {
      continue;
    }
    return { ok: false, error: `unsupported flag for command: ${echoFlag(flag)}` };
  }
  for (const required of spec.required) {
    if (!flags.has(required)) {
      return { ok: false, error: `missing required flag: ${required}` };
    }
  }

  const instance = flags.get('--instance') ?? DEFAULT_INSTANCE;
  if (instance === '') {
    return { ok: false, error: 'invalid --instance: expected a non-empty value' };
  }
  const operatorCredential = flags.get('--operator-credential');
  if (operatorCredential === undefined || operatorCredential === '') {
    return { ok: false, error: 'missing required flag: --operator-credential' };
  }
  const runtimeDir = flags.get('--runtime-dir');
  if (isPosix && (runtimeDir === undefined || runtimeDir === '')) {
    return { ok: false, error: 'missing required flag: --runtime-dir (required on POSIX)' };
  }

  let responseTimeoutMs: number | undefined;
  const rawTimeout = flags.get('--response-timeout-ms');
  if (rawTimeout !== undefined) {
    const parsed = parseDigitsInteger(rawTimeout);
    if (parsed === null || parsed <= 0) {
      return {
        ok: false,
        error: 'invalid --response-timeout-ms: expected a positive integer',
      };
    }
    responseTimeoutMs = parsed;
  }

  let timeoutMs: number | undefined;
  const rawTimeoutMs = flags.get('--timeout-ms');
  if (rawTimeoutMs !== undefined) {
    const parsed = parseDigitsInteger(rawTimeoutMs);
    if (parsed === null || parsed <= 0) {
      return {
        ok: false,
        error: 'invalid --timeout-ms: expected a positive integer',
      };
    }
    timeoutMs = parsed;
  }

  let recoveredAt: string | undefined;
  const rawRecoveredAt = flags.get('--recovered-at');
  if (rawRecoveredAt !== undefined) {
    const parsed = parseTimestampFlag('--recovered-at', rawRecoveredAt);
    if (!parsed.ok) {
      return parsed;
    }
    recoveredAt = parsed.value;
  }

  let retainedAt: string | undefined;
  const rawRetainedAt = flags.get('--retained-at');
  if (rawRetainedAt !== undefined) {
    const parsed = parseTimestampFlag('--retained-at', rawRetainedAt);
    if (!parsed.ok) {
      return parsed;
    }
    retainedAt = parsed.value;
  }

  let maxFailedSafeAgeDays: number | undefined;
  const rawMaxDays = flags.get('--max-failed-safe-age-days');
  if (rawMaxDays !== undefined) {
    const parsed = parseDigitsInteger(rawMaxDays);
    if (parsed === null) {
      return {
        ok: false,
        error: 'invalid --max-failed-safe-age-days: expected an integer >= 0',
      };
    }
    maxFailedSafeAgeDays = parsed;
  }

  let batchSize: number | undefined;
  const rawBatchSize = flags.get('--batch-size');
  if (rawBatchSize !== undefined) {
    const parsed = parseDigitsInteger(rawBatchSize);
    if (parsed === null || parsed < 1 || parsed > MAX_RETENTION_BATCH_SIZE) {
      return {
        ok: false,
        error: `invalid --batch-size: expected an integer between 1 and ${String(MAX_RETENTION_BATCH_SIZE)}`,
      };
    }
    batchSize = parsed;
  }

  const command = buildCommand(
    kind,
    intentId,
    recoveredAt,
    retainedAt,
    maxFailedSafeAgeDays,
    batchSize,
    timeoutMs,
  );
  if (!command.ok) {
    return command;
  }

  return {
    ok: true,
    options: {
      command: command.value,
      connection: {
        instance,
        operatorCredential,
        ...(runtimeDir === undefined ? {} : { runtimeDir }),
        ...(responseTimeoutMs === undefined ? {} : { responseTimeoutMs }),
      },
    },
  };
}

/**
 * Narrows the validated loose fields into the discriminated command union.
 * Each field is only present on the kinds that carry it, so callers get the
 * exact shape instead of a bag of optional properties. The per-kind branches
 * assert the field the validation layer already guaranteed; a missing one is a
 * construction invariant violation, returned as a bounded failure rather than
 * silently defaulted.
 */
function buildCommand(
  kind: CliCommandKind,
  intentId: string | undefined,
  recoveredAt: string | undefined,
  retainedAt: string | undefined,
  maxFailedSafeAgeDays: number | undefined,
  batchSize: number | undefined,
  timeoutMs: number | undefined,
): { ok: true; value: CliCommandOptions } | { ok: false; error: string } {
  switch (kind) {
    case 'status':
    case 'describe':
    case 'integrity-inspect':
    case 'resume':
    case 'reacquire':
      return { ok: true, value: { kind } };
    case 'intent-get':
    case 'claims-list':
      if (intentId === undefined) {
        return { ok: false, error: `invalid command: ${kind} requires an intentId` };
      }
      return { ok: true, value: { kind, intentId } };
    case 'recovery-run':
      if (recoveredAt === undefined) {
        return { ok: false, error: 'invalid command: recovery-run requires a recoveredAt' };
      }
      return { ok: true, value: { kind, recoveredAt } };
    case 'retention-run':
      if (
        retainedAt === undefined ||
        maxFailedSafeAgeDays === undefined ||
        batchSize === undefined
      ) {
        return { ok: false, error: 'invalid command: retention-run requires all retention flags' };
      }
      return { ok: true, value: { kind, retainedAt, maxFailedSafeAgeDays, batchSize } };
    case 'quiesce':
    case 'shutdown':
      return timeoutMs === undefined
        ? { ok: true, value: { kind } }
        : { ok: true, value: { kind, timeoutMs } };
  }
}

type CommandClass =
  { ok: true; kind: CliCommandKind; intentId?: string } | { ok: false; error: string };

function classifyCommand(positional: readonly string[]): CommandClass {
  const [first, second, third] = positional;
  if (first === undefined) {
    return { ok: false, error: 'no command given' };
  }
  if (
    first === 'status' ||
    first === 'describe' ||
    first === 'resume' ||
    first === 'reacquire' ||
    first === 'quiesce' ||
    first === 'shutdown'
  ) {
    if (second !== undefined) {
      return { ok: false, error: `unexpected argument: ${echoToken(second)}` };
    }
    return { ok: true, kind: first };
  }
  if (first === 'integrity') {
    if (second !== 'inspect') {
      return {
        ok: false,
        error: `unknown command: integrity${second !== undefined ? ` ${echoToken(second)}` : ''}`,
      };
    }
    if (third !== undefined) {
      return { ok: false, error: `unexpected argument: ${echoToken(third)}` };
    }
    return { ok: true, kind: 'integrity-inspect' };
  }
  if (first === 'intent') {
    if (second !== 'get') {
      return {
        ok: false,
        error: `unknown command: intent${second !== undefined ? ` ${echoToken(second)}` : ''}`,
      };
    }
    if (third === undefined) {
      return { ok: false, error: 'intent get requires an intentId' };
    }
    if (positional.length !== 3) {
      return { ok: false, error: 'unexpected argument' };
    }
    return { ok: true, kind: 'intent-get', intentId: third };
  }
  if (first === 'claims') {
    if (second !== 'list') {
      return {
        ok: false,
        error: `unknown command: claims${second !== undefined ? ` ${echoToken(second)}` : ''}`,
      };
    }
    if (third === undefined) {
      return { ok: false, error: 'claims list requires an intentId' };
    }
    if (positional.length !== 3) {
      return { ok: false, error: 'unexpected argument' };
    }
    return { ok: true, kind: 'claims-list', intentId: third };
  }
  if (first === 'recovery') {
    if (second !== 'run') {
      return {
        ok: false,
        error: `unknown command: recovery${second !== undefined ? ` ${echoToken(second)}` : ''}`,
      };
    }
    if (third !== undefined) {
      return { ok: false, error: `unexpected argument: ${echoToken(third)}` };
    }
    return { ok: true, kind: 'recovery-run' };
  }
  if (first === 'retention') {
    if (second !== 'run') {
      return {
        ok: false,
        error: `unknown command: retention${second !== undefined ? ` ${echoToken(second)}` : ''}`,
      };
    }
    if (third !== undefined) {
      return { ok: false, error: `unexpected argument: ${echoToken(third)}` };
    }
    return { ok: true, kind: 'retention-run' };
  }
  return { ok: false, error: `unknown command: ${echoToken(first)}` };
}
