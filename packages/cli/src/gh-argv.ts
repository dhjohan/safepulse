/**
 * `safepulse-gh` pure parsing, natural-key derivation, config loading, and
 * child-environment sanitization.
 *
 * Zero Node built-in imports, zero filesystem access, zero clock reads, zero
 * randomness. Platform and environment maps are injected so every branch is
 * unit-testable without touching host state.
 *
 * Failure messages are static strings: raw argv values, titles, bodies, URLs,
 * paths, and credentials are never echoed.
 */

import { IdentifierSchema, NaturalKeySchema } from '@safepulse/schema';

import { DEFAULT_INSTANCE } from './argv.js';

export const DEFAULT_GH_AGENT_ID = 'agent-safepulse-gh';
export const DEFAULT_GH_EXEC_TIMEOUT_MS = 120_000;

export interface ParsedGhCreate {
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly naturalKey: string;
}

export type GhCreateParseResult =
  | { readonly ok: true; readonly value: ParsedGhCreate }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export interface GhShimConfig {
  readonly instance: string;
  readonly agentCredentialPath: string;
  readonly realGhPath: string;
  readonly runtimeDir?: string;
  readonly agentId: string;
  readonly responseTimeoutMs?: number;
  readonly execTimeoutMs: number;
  readonly githubReadToken?: string;
}

export type GhShimConfigResult =
  | { readonly ok: true; readonly config: GhShimConfig }
  | { readonly ok: false; readonly field: string; readonly message: string };

type ValueFlagKey = 'repo' | 'base' | 'head' | 'title' | 'body';
type BooleanFlagKey = 'draft' | 'fill' | 'fill-first' | 'fill-verbose' | 'no-maintainer-edit';

const LONG_VALUE_FLAGS: ReadonlyMap<string, ValueFlagKey> = new Map([
  ['repo', 'repo'],
  ['base', 'base'],
  ['head', 'head'],
  ['title', 'title'],
  ['body', 'body'],
]);

const SHORT_VALUE_FLAGS: ReadonlyMap<string, ValueFlagKey> = new Map([
  ['R', 'repo'],
  ['B', 'base'],
  ['H', 'head'],
  ['t', 'title'],
  ['b', 'body'],
]);

const LONG_BOOLEAN_FLAGS: ReadonlyMap<string, BooleanFlagKey> = new Map([
  ['draft', 'draft'],
  ['fill', 'fill'],
  ['fill-first', 'fill-first'],
  ['fill-verbose', 'fill-verbose'],
  ['no-maintainer-edit', 'no-maintainer-edit'],
]);

const SHORT_BOOLEAN_FLAGS: ReadonlyMap<string, BooleanFlagKey> = new Map([
  ['d', 'draft'],
  ['f', 'fill'],
]);

const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const HEAD_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*:)?[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const DIGITS_ONLY = /^[0-9]+$/u;

function refuse(reason: string, message: string): GhCreateParseResult {
  return { ok: false, reason, message };
}

function isValidRepo(repo: string): boolean {
  return REPO_PATTERN.test(repo) && !repo.includes('..') && !repo.toLowerCase().endsWith('.git');
}

function isValidBase(base: string): boolean {
  return (
    BRANCH_PATTERN.test(base) && !base.includes('..') && !base.includes('//') && !base.endsWith('/')
  );
}

function isValidHead(head: string): boolean {
  return (
    HEAD_PATTERN.test(head) &&
    !head.includes('..') &&
    !head.includes('//') &&
    !head.endsWith('/') &&
    !head.endsWith(':')
  );
}

/**
 * Strictly parses a `gh pr create` invocation and derives its natural key.
 *
 * Only explicit, non-interactive invocations with `--repo`/`--base`/`--head`
 * and either (`--title` + `--body`) or a `--fill*` flag are accepted. Every
 * other command or flag fails closed (exit 3, nothing sent).
 */
export function parseGhCreateArgv(argv: readonly string[]): GhCreateParseResult {
  const [first, second] = argv;
  if (first !== 'pr' || second !== 'create') {
    return refuse(
      'unmodelled-command',
      'only modelled gh pr create commands are permitted; nothing was sent',
    );
  }

  const values = new Map<ValueFlagKey, string>();
  const booleans = new Set<BooleanFlagKey>();

  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (token === '--') {
      return refuse(
        'end-of-options-unsupported',
        'the end-of-options marker is not modelled for gh pr create; nothing was sent',
      );
    }
    if (!token.startsWith('-')) {
      return refuse(
        'unexpected-positional',
        'unexpected positional argument for gh pr create; nothing was sent',
      );
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const name = equals >= 0 ? token.slice(2, equals) : token.slice(2);
      const valueKey = LONG_VALUE_FLAGS.get(name);
      if (valueKey !== undefined) {
        if (values.has(valueKey)) {
          return refuse(
            'duplicate-flag',
            'duplicate value flag for gh pr create; nothing was sent',
          );
        }
        let value: string;
        if (equals >= 0) {
          value = token.slice(equals + 1);
          if (value.trim().length === 0) {
            return refuse(
              'empty-flag-value',
              'empty flag value is not supported for gh pr create; nothing was sent',
            );
          }
        } else {
          const next = argv[index + 1];
          if (next === undefined || next.startsWith('-') || next.trim().length === 0) {
            return refuse(
              'missing-flag-value',
              'missing or ambiguous flag value for gh pr create; nothing was sent',
            );
          }
          value = next;
          index += 1;
        }
        values.set(valueKey, value);
        continue;
      }
      const boolKey = LONG_BOOLEAN_FLAGS.get(name);
      if (boolKey !== undefined) {
        if (equals >= 0) {
          return refuse(
            'unexpected-flag-value',
            'boolean flag must not carry a value; nothing was sent',
          );
        }
        if (booleans.has(boolKey)) {
          return refuse(
            'duplicate-flag',
            'duplicate boolean flag for gh pr create; nothing was sent',
          );
        }
        booleans.add(boolKey);
        continue;
      }
      return refuse(
        'unsupported-flag',
        'unsupported or unmodelled flag for gh pr create; nothing was sent',
      );
    }

    // Short flag: exact single-character flags only (no clusters or inline values).
    if (token.length !== 2) {
      return refuse(
        'unsupported-short-flag',
        'short flag clusters and inline values are not modelled; nothing was sent',
      );
    }
    const shortName = token.slice(1);
    const shortValueKey = SHORT_VALUE_FLAGS.get(shortName);
    if (shortValueKey !== undefined) {
      if (values.has(shortValueKey)) {
        return refuse('duplicate-flag', 'duplicate value flag for gh pr create; nothing was sent');
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-') || next.trim().length === 0) {
        return refuse(
          'missing-flag-value',
          'missing or ambiguous flag value for gh pr create; nothing was sent',
        );
      }
      values.set(shortValueKey, next);
      index += 1;
      continue;
    }
    const shortBoolKey = SHORT_BOOLEAN_FLAGS.get(shortName);
    if (shortBoolKey !== undefined) {
      if (booleans.has(shortBoolKey)) {
        return refuse(
          'duplicate-flag',
          'duplicate boolean flag for gh pr create; nothing was sent',
        );
      }
      booleans.add(shortBoolKey);
      continue;
    }
    return refuse(
      'unsupported-flag',
      'unsupported or unmodelled flag for gh pr create; nothing was sent',
    );
  }

  const repo = values.get('repo');
  const base = values.get('base');
  const head = values.get('head');
  if (repo === undefined || base === undefined || head === undefined) {
    return refuse(
      'missing-target-flags',
      'gh pr create requires explicit --repo, --base, and --head; nothing was sent',
    );
  }

  const hasFill =
    booleans.has('fill') || booleans.has('fill-first') || booleans.has('fill-verbose');
  const hasExplicitText = values.has('title') && values.has('body');
  if (!hasExplicitText && !hasFill) {
    return refuse(
      'interactive-command-refused',
      'gh pr create requires --title and --body or a --fill flag; nothing was sent',
    );
  }

  if (!isValidRepo(repo)) {
    return refuse('invalid-repo', 'invalid --repo format; expected owner/repo; nothing was sent');
  }
  if (!isValidBase(base)) {
    return refuse('invalid-base', 'invalid --base branch name; nothing was sent');
  }
  if (!isValidHead(head)) {
    return refuse('invalid-head', 'invalid --head branch name; nothing was sent');
  }

  const naturalKey = `github:${repo.toLowerCase()}:pr:${base}:${head}`;
  const parsedKey = NaturalKeySchema.safeParse(naturalKey);
  if (!parsedKey.success) {
    return refuse(
      'invalid-natural-key',
      'derived natural key exceeds contract bounds; nothing was sent',
    );
  }

  return {
    ok: true,
    value: {
      repo: repo.toLowerCase(),
      base,
      head,
      naturalKey: parsedKey.data,
    },
  };
}

function parsePositiveInteger(raw: string): number | null {
  if (!DIGITS_ONLY.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Loads shim configuration from an injected environment map. Never reads
 * `SAFEPULSE_OPERATOR_CREDENTIAL`, never touches `process.env` directly.
 */
export function loadGhShimConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly platform?: string } = {},
): GhShimConfigResult {
  const platform = options.platform ?? 'linux';
  const isPosix = platform !== 'win32';

  const rawInstance = env['SAFEPULSE_INSTANCE'];
  if (rawInstance === '') {
    return {
      ok: false,
      field: 'instance',
      message: 'SAFEPULSE_INSTANCE must not be empty',
    };
  }
  const instance = rawInstance ?? DEFAULT_INSTANCE;

  const agentCredentialPath = env['SAFEPULSE_AGENT_CREDENTIAL'];
  if (agentCredentialPath === undefined || agentCredentialPath === '') {
    return {
      ok: false,
      field: 'agentCredential',
      message: 'missing required env var: SAFEPULSE_AGENT_CREDENTIAL',
    };
  }

  const realGhPath = env['SAFEPULSE_REAL_GH'];
  if (realGhPath === undefined || realGhPath === '') {
    return {
      ok: false,
      field: 'realGhPath',
      message: 'missing required env var: SAFEPULSE_REAL_GH',
    };
  }

  const runtimeDir = env['SAFEPULSE_RUNTIME_DIR'];
  if (runtimeDir === '' || (isPosix && runtimeDir === undefined)) {
    return {
      ok: false,
      field: 'runtimeDir',
      message: 'missing required env var: SAFEPULSE_RUNTIME_DIR (required on POSIX)',
    };
  }

  const rawAgentId = env['SAFEPULSE_AGENT_ID'];
  let agentId = DEFAULT_GH_AGENT_ID;
  if (rawAgentId !== undefined) {
    const parsedAgentId = IdentifierSchema.safeParse(rawAgentId);
    if (!parsedAgentId.success) {
      return {
        ok: false,
        field: 'agentId',
        message: 'invalid SAFEPULSE_AGENT_ID: expected an identifier of 8-64 characters',
      };
    }
    agentId = parsedAgentId.data;
  }

  let responseTimeoutMs: number | undefined;
  const rawResponseTimeout = env['SAFEPULSE_RESPONSE_TIMEOUT_MS'];
  if (rawResponseTimeout !== undefined) {
    const parsed = parsePositiveInteger(rawResponseTimeout);
    if (parsed === null) {
      return {
        ok: false,
        field: 'responseTimeoutMs',
        message: 'invalid SAFEPULSE_RESPONSE_TIMEOUT_MS: expected a positive integer',
      };
    }
    responseTimeoutMs = parsed;
  }

  let execTimeoutMs = DEFAULT_GH_EXEC_TIMEOUT_MS;
  const rawExecTimeout = env['SAFEPULSE_EXEC_TIMEOUT_MS'];
  if (rawExecTimeout !== undefined) {
    const parsed = parsePositiveInteger(rawExecTimeout);
    if (parsed === null) {
      return {
        ok: false,
        field: 'execTimeoutMs',
        message: 'invalid SAFEPULSE_EXEC_TIMEOUT_MS: expected a positive integer',
      };
    }
    execTimeoutMs = parsed;
  }

  // Optional read-only GitHub token for pre-dispatch anchor capture. Never falls
  // back to GH_TOKEN or GITHUB_TOKEN; empty string is a configuration error.
  const rawGithubReadToken = env['SAFEPULSE_GITHUB_READ_TOKEN'];
  if (rawGithubReadToken === '') {
    return {
      ok: false,
      field: 'githubReadToken',
      message: 'SAFEPULSE_GITHUB_READ_TOKEN must not be empty when set',
    };
  }
  const githubReadToken = rawGithubReadToken;

  return {
    ok: true,
    config: {
      instance,
      agentCredentialPath,
      realGhPath,
      agentId,
      execTimeoutMs,
      ...(runtimeDir === undefined ? {} : { runtimeDir }),
      ...(responseTimeoutMs === undefined ? {} : { responseTimeoutMs }),
      ...(githubReadToken === undefined ? {} : { githubReadToken }),
    },
  };
}

/**
 * Strips all `SAFEPULSE_*` variables (case-insensitively for Windows) before
 * executing the real `gh` binary so shim paths or credentials never leak into
 * child processes.
 */
export function sanitizeChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (key.toUpperCase().startsWith('SAFEPULSE_')) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Returns a UTC RFC 3339 timestamp guaranteed not to precede `previousIso`,
 * protecting transition monotonicity against small backward wall-clock steps.
 */
export function monotonicIso(nowMs: number, previousIso?: string): string {
  const previousMs = previousIso === undefined ? 0 : Date.parse(previousIso);
  const effectiveMs = Number.isFinite(previousMs) ? Math.max(nowMs, previousMs) : nowMs;
  return new Date(effectiveMs).toISOString();
}
