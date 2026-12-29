/**
 * Mutation classification version 1.
 *
 * Classification answers one question only: what side effect is this request
 * intended to have? It never answers whether a request may be replayed, whether
 * two requests touch the same real-world object, or whether dispatch is
 * authorized.
 *
 * Two security properties are load-bearing here:
 *
 * 1. Unknown is ambiguous. An operation the rules do not explicitly describe is
 *    never assumed safe.
 * 2. Ambiguity is not permission. `ambiguous` is not an error and not a green
 *    light; it means "a human decision or a trusted parser is required".
 *
 * The strict subcommand and route grammars below exist so that a shared prefix
 * cannot smuggle an unmodelled variant past an exact-match allow rule. Anything
 * unrecognized falls through to the ambiguous fallthrough, which is the safe
 * direction.
 */

import type { DomainResult } from './errors.js';
import { failure, ok } from './errors.js';
import type { FingerprintSurface } from './constants.js';
import { FINGERPRINT_SURFACES } from './constants.js';
import { normalizeSurfacePayload } from './surface.js';
import {
  classification,
  CLASSIFICATION_REASON_CODES,
  type ClassificationReasonCode,
  type McpClassificationManifest,
  type MutationClassification,
  type MutationClass,
} from './classification-types.js';

export {
  CLASSIFICATION_VERSION,
  MUTATION_CLASSES,
  CLASSIFICATION_REASON_CODES,
  type MutationClass,
  type ClassificationReasonCode,
  type MutationClassification,
  type McpToolClassification,
  type McpClassificationManifest,
  type ClassificationRequest,
} from './classification-types.js';

/** Rule identifier for the safe fallthrough. */
export const FALLTHROUGH_RULE_ID = 'fallback.unknown';

function ambiguous(
  surface: FingerprintSurface,
  reasonCode: ClassificationReasonCode = 'UNKNOWN_OPERATION',
): MutationClassification {
  return classification(surface, 'ambiguous', FALLTHROUGH_RULE_ID, reasonCode);
}

/** True when `value` is a supported mutation class. */
export function isMutationClass(value: unknown): value is MutationClass {
  return (
    value === 'read-only' ||
    value === 'local-mutating' ||
    value === 'external-mutating' ||
    value === 'ambiguous'
  );
}

/** True when `value` is a supported reason code. */
export function isClassificationReasonCode(value: unknown): value is ClassificationReasonCode {
  return CLASSIFICATION_REASON_CODES.some((candidate) => candidate === value);
}

/* ------------------------------------------------------------------ *
 * Shared payload access
 * ------------------------------------------------------------------ */

function objectValue(payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  return payload as Record<string, unknown>;
}

function stringEntry(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function stringArrayEntry(payload: Record<string, unknown>, key: string): readonly string[] | null {
  const value = payload[key];
  if (!Array.isArray(value)) {
    return null;
  }
  const parts = value as readonly unknown[];
  if (!parts.every((entry) => typeof entry === 'string')) {
    return null;
  }
  return parts;
}

/* ------------------------------------------------------------------ *
 * CLI rules
 * ------------------------------------------------------------------ */

interface CliShape {
  readonly executable: string;
  readonly subcommands: readonly string[];
  readonly operands: readonly string[];
  readonly flags: Record<string, unknown>;
}

function cliShape(normalized: unknown): CliShape | null {
  const value = objectValue(normalized);
  if (value === null) {
    return null;
  }
  const executable = stringEntry(value, 'executable');
  if (executable === null) {
    return null;
  }
  const subcommands = stringArrayEntry(value, 'subcommands') ?? [];
  const operands = stringArrayEntry(value, 'operands') ?? [];
  const flags = objectValue(value['flags']) ?? {};
  return { executable, subcommands, operands, flags };
}

/**
 * Tools whose argv is only meaningful to a trusted, dedicated parser. A shell,
 * interpreter, or database CLI can run anything, so its arguments are never a
 * safe description of an operation.
 */
const ARBITRARY_EXECUTION_EXECUTABLES = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'cmd',
  'powershell',
  'pwsh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'eval',
  // Database clients are arbitrary execution too: a statement can do anything
  // the credentials allow.
  'psql',
  'mysql',
]);

/**
 * A CLI command is a subcommand prefix plus the number of trailing positional
 * tokens the command accepts.
 *
 * Trailing positionals matter: they can change what a command does. `gh pr view
 * 42` reads one pull request, but an unmodelled extra token is not permission to
 * assume the same. Anything not listed is unmodelled and falls through to
 * ambiguous.
 */
interface CliCommandRule {
  readonly tokens: readonly string[];
  readonly mutationClass: MutationClass;
  readonly positional: number;
  readonly ruleId: string;
}

interface CliCommandTable {
  readonly executable: string;
  readonly rules: readonly CliCommandRule[];
}

/**
 * Builds the final rule table, stamping each rule with the executable it
 * belongs to so rule identifiers are unique per tool and a shared subcommand
 * name cannot be confused across tools.
 */
function buildCommandTables(
  raw: Record<string, readonly CliCommandRule[]>,
): readonly CliCommandTable[] {
  return Object.entries(raw).map(([executable, rules]) => ({
    executable,
    rules: rules.map((entry) => ({
      ...entry,
      ruleId: `cli.${executable}.${entry.mutationClass}.${entry.tokens.join('.')}`,
    })),
  }));
}

/**
 * Command tables per executable. Two-token commands are listed explicitly so a
 * shared first token cannot inherit another subcommand's class.
 */
function cliRule(tokens: string, mutationClass: MutationClass, positional: number): CliCommandRule {
  return {
    tokens: tokens.split(' '),
    mutationClass,
    positional,
    ruleId: 'unassigned',
  };
}

const CLI_COMMANDS = buildCommandTables({
  gh: [
    cliRule('status', 'read-only', 3),
    cliRule('auth status', 'read-only', 1),
    cliRule('auth login', 'local-mutating', 2),
    cliRule('browse', 'read-only', 1),
    cliRule('pr view', 'read-only', 1),
    cliRule('pr list', 'read-only', 1),
    cliRule('pr status', 'read-only', 0),
    cliRule('pr diff', 'read-only', 1),
    cliRule('pr checks', 'read-only', 2),
    cliRule('pr create', 'external-mutating', 0),
    cliRule('pr merge', 'external-mutating', 1),
    cliRule('pr close', 'external-mutating', 1),
    cliRule('pr reopen', 'external-mutating', 1),
    cliRule('pr comment', 'external-mutating', 1),
    cliRule('pr review', 'external-mutating', 1),
    cliRule('issue list', 'read-only', 1),
    cliRule('issue status', 'read-only', 0),
    cliRule('issue view', 'read-only', 1),
    cliRule('issue create', 'external-mutating', 0),
    cliRule('issue comment', 'external-mutating', 1),
    cliRule('issue close', 'external-mutating', 1),
    cliRule('issue edit', 'external-mutating', 1),
    cliRule('repo list', 'read-only', 1),
    cliRule('repo view', 'read-only', 1),
    cliRule('repo create', 'external-mutating', 2),
    cliRule('repo delete', 'external-mutating', 1),
    cliRule('release list', 'read-only', 1),
    cliRule('release view', 'read-only', 1),
    cliRule('release create', 'external-mutating', 2),
    cliRule('release delete', 'external-mutating', 1),
    cliRule('run list', 'read-only', 1),
    cliRule('run view', 'read-only', 1),
    cliRule('run rerun', 'external-mutating', 1),
    cliRule('workflow list', 'read-only', 1),
    cliRule('workflow run', 'external-mutating', 2),
    cliRule('label list', 'read-only', 1),
    cliRule('search', 'read-only', 3),
    cliRule('config set', 'local-mutating', 2),
    cliRule('config get', 'read-only', 2),
    cliRule('alias set', 'local-mutating', 2),
  ],
  git: [
    cliRule('status', 'read-only', 3),
    cliRule('diff', 'read-only', 3),
    cliRule('log', 'read-only', 3),
    cliRule('show', 'read-only', 3),
    cliRule('blame', 'read-only', 3),
    cliRule('ls-files', 'read-only', 3),
    cliRule('ls-remote', 'read-only', 3),
    cliRule('describe', 'read-only', 3),
    cliRule('rev-parse', 'read-only', 3),
    cliRule('shortlog', 'read-only', 3),
    cliRule('grep', 'read-only', 3),
    cliRule('remote', 'read-only', 0),
    // `--list` is a flag, so listing inherits the read-only class; creating or
    // deleting a named branch carries a trailing positional and is not modelled.
    cliRule('branch', 'read-only', 0),
    cliRule('remote show', 'read-only', 1),
    cliRule('add', 'local-mutating', 1),
    cliRule('commit', 'local-mutating', 0),
    cliRule('reset', 'local-mutating', 0),
    cliRule('restore', 'local-mutating', 2),
    cliRule('checkout', 'local-mutating', 2),
    cliRule('switch', 'local-mutating', 1),
    cliRule('clean', 'local-mutating', 1),
    cliRule('stash', 'local-mutating', 2),
    cliRule('merge', 'local-mutating', 2),
    cliRule('rebase', 'local-mutating', 2),
    cliRule('cherry-pick', 'local-mutating', 0),
    cliRule('revert', 'local-mutating', 0),
    cliRule('clone', 'local-mutating', 3),
    cliRule('fetch', 'local-mutating', 2),
    cliRule('pull', 'local-mutating', 2),
    cliRule('init', 'local-mutating', 1),
    cliRule('gc', 'local-mutating', 0),
    cliRule('prune', 'local-mutating', 1),
    cliRule('submodule', 'local-mutating', 3),
    cliRule('worktree', 'local-mutating', 3),
    cliRule('notes', 'local-mutating', 3),
    cliRule('push', 'external-mutating', 2),
    cliRule('remote add', 'external-mutating', 2),
    cliRule('remote remove', 'external-mutating', 1),
    cliRule('remote rename', 'external-mutating', 2),
  ],
  kubectl: [
    cliRule('get', 'read-only', 2),
    cliRule('describe', 'read-only', 3),
    cliRule('logs', 'read-only', 2),
    cliRule('top', 'read-only', 2),
    cliRule('explain', 'read-only', 2),
    cliRule('version', 'read-only', 1),
    cliRule('api-resources', 'read-only', 2),
    cliRule('cluster-info', 'read-only', 1),
    cliRule('auth can-i', 'read-only', 4),
    cliRule('config view', 'read-only', 0),
    cliRule('apply', 'external-mutating', 2),
    cliRule('create', 'external-mutating', 2),
    cliRule('delete', 'external-mutating', 2),
    cliRule('patch', 'external-mutating', 2),
    cliRule('replace', 'external-mutating', 1),
    cliRule('scale', 'external-mutating', 2),
    cliRule('set', 'external-mutating', 3),
    cliRule('taint', 'external-mutating', 2),
    cliRule('cordon', 'external-mutating', 1),
    cliRule('drain', 'external-mutating', 1),
    cliRule('expose', 'external-mutating', 2),
    cliRule('autoscale', 'external-mutating', 2),
    cliRule('run', 'external-mutating', 2),
    // `kubectl exec` is deliberately absent: it is arbitrary remote execution,
    // not a modelled mutation, so it falls through to ambiguous.
    cliRule('cp', 'external-mutating', 2),
    cliRule('rollout', 'external-mutating', 3),
    cliRule('config use-context', 'local-mutating', 0),
  ],
  npm: [
    cliRule('list', 'read-only', 1),
    cliRule('view', 'read-only', 2),
    cliRule('show', 'read-only', 3),
    cliRule('outdated', 'read-only', 1),
    cliRule('audit', 'read-only', 1),
    cliRule('search', 'read-only', 3),
    cliRule('install', 'local-mutating', 1),
    cliRule('ci', 'local-mutating', 0),
    cliRule('update', 'local-mutating', 1),
    cliRule('uninstall', 'local-mutating', 1),
    cliRule('publish', 'external-mutating', 1),
    cliRule('unpublish', 'external-mutating', 2),
    cliRule('deprecate', 'external-mutating', 2),
    cliRule('dist-tag', 'external-mutating', 2),
  ],
  pnpm: [
    cliRule('list', 'read-only', 1),
    cliRule('view', 'read-only', 2),
    cliRule('show', 'read-only', 3),
    cliRule('outdated', 'read-only', 1),
    cliRule('audit', 'read-only', 1),
    cliRule('search', 'read-only', 3),
    cliRule('install', 'local-mutating', 1),
    cliRule('add', 'local-mutating', 1),
    cliRule('remove', 'local-mutating', 1),
    cliRule('update', 'local-mutating', 1),
    cliRule('publish', 'external-mutating', 1),
    cliRule('unpublish', 'external-mutating', 2),
    cliRule('deprecate', 'external-mutating', 2),
    cliRule('dist-tag', 'external-mutating', 2),
  ],
  pip: [
    cliRule('list', 'read-only', 1),
    cliRule('show', 'read-only', 3),
    cliRule('inspect', 'read-only', 2),
    cliRule('check', 'read-only', 1),
    cliRule('install', 'local-mutating', 1),
    cliRule('uninstall', 'local-mutating', 1),
    cliRule('download', 'local-mutating', 1),
    cliRule('upload', 'external-mutating', 1),
  ],
  docker: [
    cliRule('ps', 'read-only', 2),
    cliRule('images', 'read-only', 2),
    cliRule('logs', 'read-only', 2),
    cliRule('inspect', 'read-only', 2),
    cliRule('build', 'local-mutating', 2),
    cliRule('tag', 'local-mutating', 2),
    cliRule('pull', 'local-mutating', 2),
    cliRule('push', 'external-mutating', 2),
  ],
});

/**
 * Flags that make any matched command ambiguous, because they change which
 * operation the command performs.
 */
const CLI_COMMAND_ALTERING_FLAGS = new Set([
  'delete',
  'd',
  'D',
  'force',
  'f',
  'F',
  'move',
  'm',
  'M',
  'hard',
  'prune',
  'push',
  'rm',
  'unset',
  'unset-upstream',
  'dry-run',
  'output',
  'set-upstream-to',
  'edit-description',
  'copy',
]);

/**
 * True when any short-flag token in the raw argv carries a command-altering
 * character. Clusters are split per character (`-Dv` is `-d -v`), and
 * single-character tokens are checked as well: the CLI surface consumes a
 * secret flag's value even when it starts with a single dash, which can
 * remove a single-character altering flag from the normalized flag map. The
 * raw argv is the only place such a token remains visible.
 */
function hasAlteringShortFlagCluster(rawArgv: readonly string[]): boolean {
  for (const argument of rawArgv) {
    if (argument === '--') {
      break;
    }
    if (!argument.startsWith('-') || argument.startsWith('--')) {
      continue;
    }
    // A leading dash followed by a digit is a negative value, not a flag.
    if (/^-\d/u.test(argument)) {
      continue;
    }
    const equals = argument.indexOf('=');
    const cluster = equals >= 0 ? argument.slice(1, equals) : argument.slice(1);
    for (const character of cluster) {
      if (CLI_COMMAND_ALTERING_FLAGS.has(character)) {
        return true;
      }
    }
  }
  return false;
}

/** Executable suffixes that name the same tool as the bare name on Windows. */
const EXECUTABLE_SUFFIXES = ['.exe', '.cmd', '.bat', '.ps1'];

function executableKey(executable: string): string {
  const lower = executable.toLowerCase();
  for (const suffix of EXECUTABLE_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return lower.slice(0, -suffix.length);
    }
  }
  return lower;
}

function classifyCli(normalized: unknown, rawArgv: readonly string[] = []): MutationClassification {
  const shape = cliShape(normalized);
  if (shape === null) {
    return ambiguous('cli', 'UNSUPPORTED_ARGUMENTS');
  }

  // `gh.exe` and `gh` are the same tool, so the command table is keyed on the
  // suffix-free executable name.
  const executable = executableKey(shape.executable);

  if (ARBITRARY_EXECUTION_EXECUTABLES.has(executable)) {
    return ambiguous('cli', 'ARBITRARY_EXECUTION');
  }

  const table = CLI_COMMANDS.find((candidate) => candidate.executable === executable);
  if (table === undefined) {
    return ambiguous('cli');
  }
  const rules = table.rules;
  if (shape.subcommands.length === 0) {
    return ambiguous('cli');
  }

  const tokens = shape.subcommands.map((token) => token.toLowerCase());

  const exact = rules.filter(
    (candidate) =>
      candidate.tokens.length <= tokens.length &&
      candidate.tokens.every((token, index) => tokens[index] === token),
  );

  if (exact.length === 0) {
    return ambiguous('cli');
  }

  const longest = exact.reduce((best, candidate) =>
    candidate.tokens.length > best.tokens.length ? candidate : best,
  );

  // A read-only rule describes what a command reads; an unmodelled operand
  // after it (a set-url argument, an extra target) can change what happens, so
  // read-only rules count operands toward the arity budget. Mutating rules
  // carry their operands as part of the operation and keep the plain
  // trailing-token budget.
  const trailing = tokens.slice(longest.tokens.length);
  const positionalCount =
    longest.mutationClass === 'read-only'
      ? trailing.length + shape.operands.length
      : trailing.length;
  if (positionalCount > longest.positional) {
    return ambiguous('cli', 'UNSUPPORTED_ARGUMENTS');
  }

  const flagNames = Object.keys(shape.flags);
  if (longest.mutationClass === 'read-only') {
    const altering = flagNames.find((name) => CLI_COMMAND_ALTERING_FLAGS.has(name));
    if (altering !== undefined || hasAlteringShortFlagCluster(rawArgv)) {
      return ambiguous('cli', 'UNSUPPORTED_ARGUMENTS');
    }
  }

  return classification('cli', longest.mutationClass, longest.ruleId, 'MATCHED_RULE');
}

/* ------------------------------------------------------------------ *
 * HTTP rules
 * ------------------------------------------------------------------ */

const HTTP_READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HTTP_MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface HttpShape {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly query: Record<string, unknown>;
}

function httpShape(normalized: unknown): HttpShape | null {
  const value = objectValue(normalized);
  if (value === null) {
    return null;
  }
  const method = stringEntry(value, 'method');
  const host = stringEntry(value, 'host');
  const path = stringEntry(value, 'path');
  if (method === null || host === null || path === null) {
    return null;
  }
  return { method, host, path, query: objectValue(value['query']) ?? {} };
}

/** Path segments that carry operation semantics the rules do not model. */
const AMBIGUOUS_PATH_SEGMENTS = new Set([
  'search',
  'query',
  'graphql',
  'gql',
  'exec',
  'proxy',
  'raw',
  'sql',
]);

/**
 * Hosts whose routes are trusted enough to model by method. Unknown hosts are
 * always ambiguous, even with a familiar path, because route semantics are
 * server-defined.
 *
 * This list is deliberately narrow. It is limited to hosts where "GET reads,
 * POST/PUT/PATCH/DELETE mutate" actually holds. Hosts that use POST for reads
 * (Slack), expose agentic side effects that are not durable mutations of a
 * named resource (model APIs), or require per-route modelling (payment and
 * issue-tracker APIs) are intentionally excluded and default to ambiguous.
 */
const TRUSTED_HTTP_HOSTS = new Set([
  'api.github.com',
  'api.uploads.github.com',
  'gitlab.com',
  'api.gitlab.com',
  'api.bitbucket.org',
  'kubernetes.default',
]);

function pathSegments(path: string): readonly string[] {
  const trimmed = path.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed.length === 0 ? [] : trimmed.split('/');
}

/**
 * Percent-decodes one path segment. A segment that cannot be decoded
 * (`%E0%A4%A`) or that decodes to a slash smuggles a route boundary past the
 * split above, so both fail closed instead of being trusted.
 */
function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function classifyHttp(normalized: unknown): MutationClassification {
  const shape = httpShape(normalized);
  if (shape === null) {
    return ambiguous('http', 'UNSUPPORTED_ARGUMENTS');
  }

  const method = shape.method.toUpperCase();
  const host = shape.host.toLowerCase();
  const segments = pathSegments(shape.path);

  // Route templates ignore identifier position, so a reworded URL with the same
  // template classifies identically. Every segment is decoded before the
  // ambiguous-segment check: `%67raphql` is `graphql`, `%2f` smuggles a route
  // boundary, and an undecodable segment proves nothing about the route. The
  // unknown-host branch below keeps priority, so an untrusted endpoint's
  // reason codes never change because of encoding.
  let hasAmbiguousSegment = false;
  let undecodableSegment = false;
  for (const segment of segments) {
    const decoded = decodeSegment(segment);
    if (decoded === null) {
      undecodableSegment = true;
      break;
    }
    if (decoded.includes('/') || AMBIGUOUS_PATH_SEGMENTS.has(decoded.toLowerCase())) {
      hasAmbiguousSegment = true;
    }
  }

  if (!TRUSTED_HTTP_HOSTS.has(host)) {
    // An unknown host never inherits route trust, and a mutating method on an
    // unknown host is not a confirmed external mutation.
    if (HTTP_MUTATION_METHODS.has(method)) {
      return ambiguous('http', 'MANIFEST_REQUIRED');
    }
    return ambiguous('http');
  }

  if (undecodableSegment) {
    return ambiguous('http', 'UNSUPPORTED_ARGUMENTS');
  }

  if (hasAmbiguousSegment) {
    return ambiguous('http', 'AMBIGUOUS_RULE');
  }

  if (HTTP_READ_ONLY_METHODS.has(method)) {
    return classification(
      'http',
      'read-only',
      `http.${host}.${method.toLowerCase()}.read-get`,
      'MATCHED_RULE',
    );
  }

  if (HTTP_MUTATION_METHODS.has(method)) {
    return classification(
      'http',
      'external-mutating',
      `http.${host}.${method.toLowerCase()}.external-mutating`,
      'MATCHED_RULE',
    );
  }

  return ambiguous('http', 'UNSUPPORTED_ARGUMENTS');
}

/* ------------------------------------------------------------------ *
 * MCP rules
 * ------------------------------------------------------------------ */

interface McpShape {
  readonly server: string;
  readonly toolName: string;
}

function mcpShape(normalized: unknown): McpShape | null {
  const value = objectValue(normalized);
  if (value === null) {
    return null;
  }
  const server = stringEntry(value, 'server');
  const toolName = stringEntry(value, 'toolName');
  if (server === null || toolName === null) {
    return null;
  }
  return { server, toolName };
}

/**
 * Runtime shape check for a caller-supplied manifest. The manifest arrives
 * through a public API typed as `McpClassificationManifest`, but a caller
 * that deserializes JSON is not type-checked, and a manifest that does not
 * satisfy its own declared shape must never grant a class. One malformed
 * entry invalidates the whole manifest: trusted semantics are all-or-nothing.
 */
function isUsableManifest(manifest: McpClassificationManifest): boolean {
  const value = objectValue(manifest);
  if (value?.['version'] !== 1) {
    return false;
  }
  const tools = value['tools'];
  if (!Array.isArray(tools)) {
    return false;
  }
  return tools.every((tool) => {
    const entry = objectValue(tool);
    return (
      entry !== null &&
      typeof entry['server'] === 'string' &&
      typeof entry['toolName'] === 'string' &&
      isMutationClass(entry['mutationClass']) &&
      typeof entry['ruleId'] === 'string'
    );
  });
}

type ManifestLookup =
  | { readonly kind: 'absent' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'declared'; readonly mutationClass: MutationClass };

/**
 * Finds the trusted declaration for one tool identity. A manifest that does
 * not satisfy the declared shape supplies nothing and is reported absent, so
 * a malformed manifest fails closed to the no-manifest path. Duplicate
 * entries for one identity must agree: the same class twice is one
 * declaration, and different classes are a conflicting match (rule
 * precedence 3), in either entry order.
 */
function manifestLookup(
  manifest: McpClassificationManifest | undefined,
  server: string,
  toolName: string,
): ManifestLookup {
  if (manifest === undefined || !isUsableManifest(manifest)) {
    return { kind: 'absent' };
  }
  const matches = manifest.tools.filter(
    (tool) => tool.server === server && tool.toolName === toolName,
  );
  if (matches.length === 0) {
    return { kind: 'absent' };
  }
  const declared = matches[0]?.mutationClass;
  if (declared !== undefined && matches.every((tool) => tool.mutationClass === declared)) {
    return { kind: 'declared', mutationClass: declared };
  }
  return { kind: 'conflict' };
}

/**
 * Tool names that carry a general-purpose execution capability. No manifest
 * classification can lift the ambiguity, because the tool's effect depends on
 * arguments that a trusted parser has not examined.
 */
const MCP_AMBIGUOUS_TOOL_NAMES = new Set([
  'exec',
  'execute',
  'executecommand',
  'run',
  'runcommand',
  'shell',
  'spawn',
  'eval',
  'evaluate',
]);

function normalizedToolNameIsAmbiguous(toolName: string): boolean {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]/g, '');
  return MCP_AMBIGUOUS_TOOL_NAMES.has(normalized);
}

function classifyMcp(
  normalized: unknown,
  manifest: McpClassificationManifest | undefined,
): MutationClassification {
  const shape = mcpShape(normalized);
  if (shape === null) {
    return ambiguous('mcp', 'UNSUPPORTED_ARGUMENTS');
  }

  // A general-purpose execution tool stays ambiguous whatever the manifest
  // claims, because its effect lives in arguments this package never parses.
  // `idempotentHint` and friends are client-supplied and are never consulted.
  if (normalizedToolNameIsAmbiguous(shape.toolName)) {
    return ambiguous('mcp', 'AMBIGUOUS_RULE');
  }

  const lookup = manifestLookup(manifest, shape.server, shape.toolName);
  if (lookup.kind === 'conflict') {
    // Two manifest entries disagree about one tool identity. Rule precedence
    // 3: conflicting matches with different classes produce `ambiguous`.
    return ambiguous('mcp', 'CONFLICTING_RULES');
  }
  if (lookup.kind === 'absent') {
    // No manifest, no entry for this identity, or a manifest that does not
    // satisfy its own declared shape: trusted semantics are missing.
    return ambiguous('mcp', 'MANIFEST_REQUIRED');
  }
  const declared = lookup.mutationClass;
  if (declared === 'ambiguous') {
    return ambiguous('mcp');
  }

  const ruleId = `mcp.${shape.server}.${declared}.${shape.toolName}`;
  return classification('mcp', declared, ruleId, 'MATCHED_RULE');
}

/* ------------------------------------------------------------------ *
 * Engine
 * ------------------------------------------------------------------ */

/**
 * Classifies an agent request.
 *
 * A surface that is not `cli`, `mcp`, or `http` is a schema violation. A
 * well-formed request the rules cannot describe is a successful `ambiguous`
 * classification, not a failure.
 */
export function classifyMutationRequest(
  surface: unknown,
  payload: unknown,
  mcpManifest?: McpClassificationManifest,
): DomainResult<MutationClassification> {
  if (!FINGERPRINT_SURFACES.includes(surface as FingerprintSurface)) {
    return failure('E_SCHEMA_CONSTRAINT', 'unsupported classification surface');
  }

  const normalized = normalizeSurfacePayload(surface as FingerprintSurface, payload);
  if (!normalized.ok) {
    return normalized;
  }

  switch (surface) {
    case 'cli': {
      // The normalizer strips raw argv (flags are parsed and case-normalized);
      // the short-flag cluster check needs the original argv, so read it from
      // the request payload before classification.
      const rawPayload = objectValue(payload);
      const rawArgv = rawPayload === null ? [] : (stringArrayEntry(rawPayload, 'argv') ?? []);
      return ok(classifyCli(normalized.value, rawArgv));
    }
    case 'http':
      return ok(classifyHttp(normalized.value));
    case 'mcp':
      return ok(classifyMcp(normalized.value, mcpManifest));
    default:
      return ok(ambiguous(surface as FingerprintSurface));
  }
}

/** Convenience wrapper taking the documented request shape. */
export function classifyMutation(
  request: import('./classification-types.js').ClassificationRequest,
): DomainResult<MutationClassification> {
  return classifyMutationRequest(request.surface, request.payload, request.mcpManifest);
}
