/**
 * Pure GitHub PR anchor encoding, natural-key parsing, URL building, and
 * conservative read-only probe classification (ADR 0011).
 *
 * Zero Node built-ins, zero clock reads, zero randomness, zero network, zero
 * console, zero environment access.
 */

import {
  AnchorReferenceSchema,
  EvidenceReferenceSchema,
  UpstreamResourceIdSchema,
  parseTimestampOrderingKey,
  type AbsenceClassification,
  type InconclusiveReason,
  type IntentRecord,
  type ReconciliationEvidence,
} from '@safepulse/schema';

export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_MIN_ABSENCE_DELAY_MS = 30_000;

const GITHUB_PR_KEY_PREFIX = 'github:';
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const HEAD_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*:)?[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const ANCHOR_PATTERN = /^ghpr1:m([0-9]+):t([0-9]+)$/u;
const DIGITS_ONLY = /^[0-9]+$/u;
const MAX_LINK_HEADER_LENGTH = 8192;

export interface ParsedGithubPrNaturalKey {
  readonly owner: string;
  readonly repoName: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  /** Always `owner:branch` as required by GitHub REST GET /pulls?head=... */
  readonly headQuery: string;
  readonly naturalKey: string;
}

export interface GithubPrAnchor {
  readonly maxPullNumber: number;
  readonly observedAtSec: number;
}

export interface GithubPrSummary {
  readonly number: number;
  readonly state: string;
}

export type GithubHttpProbeOutcome =
  | {
      readonly kind: 'response';
      readonly status: number;
      /** Lowercased header names only. */
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly bodyText: string;
    }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'network-error' }
  | { readonly kind: 'body-too-large' };

export interface GithubPrObservation {
  readonly adapter: 'github';
  readonly kind: 'commit' | 'absence';
  readonly naturalKey: string;
  readonly anchorRef: string;
  readonly probedAt: string;
  readonly matchedPullNumber: number | null;
  readonly matchedPullState: string | null;
  readonly totalMatchingPulls: number;
  readonly pageComplete: boolean;
}

export type GithubPrProbeDecision =
  | {
      readonly kind: 'commit';
      readonly anchorRef: string;
      readonly upstreamResourceId: string;
      readonly observation: GithubPrObservation;
      readonly buildEvidence: (
        evidenceId: string,
        observedAt: string,
        evidenceDigest: string,
      ) => ReconciliationEvidence;
    }
  | {
      readonly kind: 'absence';
      readonly anchorRef: string;
      readonly absenceClassification: AbsenceClassification;
      readonly observation: GithubPrObservation;
      readonly buildEvidence: (
        evidenceId: string,
        probedAt: string,
        evidenceDigest: string,
      ) => ReconciliationEvidence;
    }
  | {
      readonly kind: 'inconclusive';
      readonly reason: InconclusiveReason;
      readonly upstreamStatus: number | null;
      readonly anchorRef: string | null;
      readonly buildEvidence: (evidenceId: string, probedAt: string) => ReconciliationEvidence;
    };

function isValidBranch(value: string): boolean {
  return (
    BRANCH_PATTERN.test(value) &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.endsWith('/')
  );
}

function isValidHead(value: string): boolean {
  return (
    HEAD_PATTERN.test(value) &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.endsWith('/') &&
    !value.endsWith(':')
  );
}

/** Parses `github:<owner>/<repo>:pr:<base>:<head>` (inverse of `gh-argv.ts`). */
export function parseGithubPrNaturalKey(naturalKey: string): ParsedGithubPrNaturalKey | null {
  if (!naturalKey.startsWith(GITHUB_PR_KEY_PREFIX)) {
    return null;
  }
  const rest = naturalKey.slice(GITHUB_PR_KEY_PREFIX.length);
  const prMarker = ':pr:';
  const markerIndex = rest.indexOf(prMarker);
  if (markerIndex <= 0) {
    return null;
  }
  const repo = rest.slice(0, markerIndex).toLowerCase();
  if (!REPO_PATTERN.test(repo) || repo.includes('..') || repo.endsWith('.git')) {
    return null;
  }
  const [owner, repoName] = repo.split('/');
  if (owner === undefined || repoName === undefined) {
    return null;
  }
  const refsPart = rest.slice(markerIndex + prMarker.length);
  const baseColon = refsPart.indexOf(':');
  if (baseColon <= 0) {
    return null;
  }
  const base = refsPart.slice(0, baseColon);
  const head = refsPart.slice(baseColon + 1);
  if (!isValidBranch(base) || !isValidHead(head)) {
    return null;
  }
  const headQuery = head.includes(':') ? head : `${owner}:${head}`;
  return { owner, repoName, repo, base, head, headQuery, naturalKey };
}

/** Formats a self-contained anchor string matching `AnchorReferenceSchema`. */
export function formatGithubPrAnchorRef(anchor: GithubPrAnchor): string | null {
  if (
    !Number.isSafeInteger(anchor.maxPullNumber) ||
    anchor.maxPullNumber < 0 ||
    !Number.isSafeInteger(anchor.observedAtSec) ||
    anchor.observedAtSec < 0
  ) {
    return null;
  }
  const raw = `ghpr1:m${String(anchor.maxPullNumber)}:t${String(anchor.observedAtSec)}`;
  const parsed = AnchorReferenceSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseGithubPrAnchorRef(anchorRef: string): GithubPrAnchor | null {
  const match = ANCHOR_PATTERN.exec(anchorRef);
  if (match === null) {
    return null;
  }
  const maxStr = match[1];
  const timeStr = match[2];
  if (maxStr === undefined || timeStr === undefined) {
    return null;
  }
  const maxPullNumber = Number.parseInt(maxStr, 10);
  const observedAtSec = Number.parseInt(timeStr, 10);
  if (
    !Number.isSafeInteger(maxPullNumber) ||
    maxPullNumber < 0 ||
    !Number.isSafeInteger(observedAtSec) ||
    observedAtSec < 0
  ) {
    return null;
  }
  return { maxPullNumber, observedAtSec };
}

/**
 * Builds the read-only GitHub REST API URL for listing PRs matching `(base, head)`.
 * Strictly enforces HTTPS so credentials are never sent in plaintext.
 */
export function buildGithubPrListUrl(
  parsedKey: ParsedGithubPrNaturalKey,
  apiBaseUrl: string = DEFAULT_GITHUB_API_BASE_URL,
): string | null {
  let base: URL;
  try {
    base = new URL(apiBaseUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:') {
    return null;
  }
  const url = new URL(
    `/repos/${encodeURIComponent(parsedKey.owner)}/${encodeURIComponent(parsedKey.repoName)}/pulls`,
    base.origin,
  );
  url.searchParams.set('state', 'all');
  url.searchParams.set('base', parsedKey.base);
  url.searchParams.set('head', parsedKey.headQuery);
  url.searchParams.set('sort', 'created');
  url.searchParams.set('direction', 'desc');
  url.searchParams.set('per_page', '100');
  return url.toString();
}

function isWhitespace(value: string | undefined): boolean {
  return value === ' ' || value === '\t';
}

/** Linear scan for a Link header value carrying `rel="next"`; malformed input is conservative. */
function hasRelNext(link: string): boolean {
  if (link.length > MAX_LINK_HEADER_LENGTH) {
    return true;
  }
  const lower = link.toLowerCase();
  let index = 0;
  while (index < lower.length) {
    while (index < lower.length) {
      const separator = lower[index];
      if (separator !== ' ' && separator !== '\t' && separator !== ',') {
        break;
      }
      index += 1;
    }
    if (index >= lower.length) {
      return false;
    }
    if (lower[index] !== '<') {
      return true;
    }
    const close = lower.indexOf('>', index + 1);
    if (close === -1) {
      return true;
    }
    index = close + 1;
    while (index < lower.length) {
      while (isWhitespace(lower[index])) {
        index += 1;
      }
      const separator = lower[index];
      if (separator === undefined) {
        return false;
      }
      if (separator === ',') {
        index += 1;
        break;
      }
      if (separator !== ';') {
        return true;
      }
      index += 1;
      while (isWhitespace(lower[index])) {
        index += 1;
      }
      const nameStart = index;
      while (index < lower.length) {
        const char = lower[index];
        if (
          char === undefined ||
          char === '=' ||
          char === ';' ||
          char === ',' ||
          isWhitespace(char)
        ) {
          break;
        }
        index += 1;
      }
      const name = lower.slice(nameStart, index);
      while (isWhitespace(lower[index])) {
        index += 1;
      }
      if (lower[index] !== '=') {
        continue;
      }
      index += 1;
      while (isWhitespace(lower[index])) {
        index += 1;
      }
      let value: string;
      if (lower[index] === '"') {
        const quoteEnd = lower.indexOf('"', index + 1);
        if (quoteEnd === -1) {
          return true;
        }
        value = lower.slice(index + 1, quoteEnd);
        index = quoteEnd + 1;
      } else {
        const valueStart = index;
        while (index < lower.length) {
          const char = lower[index];
          if (char === undefined || char === ';' || char === ',') {
            break;
          }
          index += 1;
        }
        value = lower.slice(valueStart, index).trim();
      }
      if (name === 'rel' && value.split(/[ \t]+/u).includes('next')) {
        return true;
      }
    }
  }
  return false;
}

function hasNextPage(headers: Readonly<Record<string, string | undefined>>): boolean {
  const link = headers['link'];
  return link !== undefined && hasRelNext(link);
}

function isPositiveCacheAge(headers: Readonly<Record<string, string | undefined>>): boolean {
  const age = headers['age'];
  if (age === undefined) {
    return false;
  }
  const trimmed = age.trim();
  if (!DIGITS_ONLY.test(trimmed)) {
    return true;
  }
  return Number.parseInt(trimmed, 10) > 0;
}

function isRateLimited403(headers: Readonly<Record<string, string | undefined>>): boolean {
  const remaining = headers['x-ratelimit-remaining']?.trim();
  const retryAfter = headers['retry-after']?.trim();
  return remaining === '0' || (retryAfter !== undefined && retryAfter.length > 0);
}

function parsePullList(bodyText: string): readonly GithubPrSummary[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  const items: GithubPrSummary[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return null;
    }
    const record = entry as Record<string, unknown>;
    const number = record['number'];
    const state = record['state'];
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      typeof state !== 'string' ||
      state.length === 0
    ) {
      return null;
    }
    items.push({ number, state });
  }
  return items;
}

function inconclusive(
  reason: InconclusiveReason,
  upstreamStatus: number | null,
  anchorRef: string | null,
): GithubPrProbeDecision {
  return {
    kind: 'inconclusive',
    reason,
    upstreamStatus,
    anchorRef,
    buildEvidence: (evidenceId, probedAt) => ({
      evidenceId,
      kind: 'inconclusive',
      adapter: 'github',
      probedAt,
      reason,
      upstreamStatus,
      anchorRef,
    }),
  };
}

/** Classifies a pre-dispatch HTTP GET outcome into an anchor string, or null if unsafe. */
export function deriveAnchorFromPreDispatchResponse(
  outcome: GithubHttpProbeOutcome,
  observedAtSec: number,
): string | null {
  if (outcome.kind !== 'response' || outcome.status !== 200) {
    return null;
  }
  if (hasNextPage(outcome.headers) || isPositiveCacheAge(outcome.headers)) {
    return null;
  }
  const pulls = parsePullList(outcome.bodyText);
  if (pulls === null) {
    return null;
  }
  const maxPullNumber = pulls.reduce((max, pr) => Math.max(max, pr.number), 0);
  return formatGithubPrAnchorRef({ maxPullNumber, observedAtSec });
}

export interface ClassifyGithubPrProbeInput {
  readonly intent: IntentRecord;
  readonly outcome: GithubHttpProbeOutcome;
  readonly probedAtIso: string;
  readonly probedAtMs: number;
  readonly minAbsenceDelayMs?: number;
}

/**
 * Maps an HTTP GET response into a conservative `commit`, `absence`, or
 * `inconclusive` evidence decision. Never emits `absence` on 404, redirects,
 * pagination, cached responses, malformed JSON, or missing anchors.
 */
export function classifyGithubPrProbeResponse(
  input: ClassifyGithubPrProbeInput,
): GithubPrProbeDecision {
  const target = input.intent.targets[0];
  if (target === undefined || input.intent.targets.length !== 1) {
    return inconclusive('RECONCILER_FAILURE', null, null);
  }
  const parsedKey = parseGithubPrNaturalKey(target.naturalKey);
  if (parsedKey === null) {
    return inconclusive('RECONCILER_FAILURE', null, null);
  }
  if (target.anchorRef === null || !EvidenceReferenceSchema.safeParse(target.anchorRef).success) {
    return inconclusive('MISSING_REQUIRED_ANCHOR', null, null);
  }
  const anchorRef = target.anchorRef;
  const anchor = parseGithubPrAnchorRef(anchorRef);
  if (anchor === null) {
    return inconclusive('MISSING_REQUIRED_ANCHOR', null, anchorRef);
  }

  const baselineIso = input.intent.dispatch?.dispatchedAt ?? input.intent.updatedAt;
  const baselineNanos = parseTimestampOrderingKey(baselineIso);
  const probedNanos = parseTimestampOrderingKey(input.probedAtIso);
  if (baselineNanos === null || probedNanos === null || probedNanos < baselineNanos) {
    return inconclusive('STALE_RESPONSE', null, anchorRef);
  }

  const outcome = input.outcome;
  if (outcome.kind === 'timeout') {
    return inconclusive('TIMEOUT', null, anchorRef);
  }
  if (outcome.kind === 'network-error') {
    return inconclusive('SOCKET_RESET', null, anchorRef);
  }
  if (outcome.kind === 'body-too-large') {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }

  const status = outcome.status;
  if (status === 429) {
    return inconclusive('RATE_LIMITED_429', 429, anchorRef);
  }
  if (status === 401) {
    return inconclusive('UNAUTHORIZED_OR_FORBIDDEN', 401, anchorRef);
  }
  if (status === 403) {
    return isRateLimited403(outcome.headers)
      ? inconclusive('RATE_LIMITED_429', 403, anchorRef)
      : inconclusive('PERMISSION_DENIED', 403, anchorRef);
  }
  // GitHub returns 404 for private repos when the token lacks read scope.
  // Never treat 404 on /pulls as proof of absence.
  if (status === 404) {
    return inconclusive('UNAUTHORIZED_OR_FORBIDDEN', 404, anchorRef);
  }
  if (status !== 200) {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }
  if (isPositiveCacheAge(outcome.headers)) {
    return inconclusive('STALE_RESPONSE', null, anchorRef);
  }
  if (hasNextPage(outcome.headers)) {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }

  const pulls = parsePullList(outcome.bodyText);
  if (pulls === null) {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }

  const newMatches = pulls.filter((pr) => pr.number > anchor.maxPullNumber);
  if (newMatches.length > 1) {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }

  if (newMatches.length === 1) {
    const matched = newMatches[0];
    if (matched === undefined) {
      return inconclusive('RECONCILER_FAILURE', null, anchorRef);
    }
    // Adapter-owned bounded id: a URL-style github.com/<owner>/<repo>/pull/<n>
    // can exceed the 96-character UpstreamResourceIdSchema limit for long
    // repository names. The target natural key already carries the repository.
    const candidateResourceId = `pull/${String(matched.number)}`;
    const parsedResourceId = UpstreamResourceIdSchema.safeParse(candidateResourceId);
    if (!parsedResourceId.success) {
      return inconclusive('RECONCILER_FAILURE', null, anchorRef);
    }
    const observation: GithubPrObservation = {
      adapter: 'github',
      kind: 'commit',
      naturalKey: parsedKey.naturalKey,
      anchorRef,
      probedAt: input.probedAtIso,
      matchedPullNumber: matched.number,
      matchedPullState: matched.state,
      totalMatchingPulls: pulls.length,
      pageComplete: true,
    };
    return {
      kind: 'commit',
      anchorRef,
      upstreamResourceId: parsedResourceId.data,
      observation,
      buildEvidence: (evidenceId, observedAt, evidenceDigest) => ({
        evidenceId,
        kind: 'commit',
        adapter: 'github',
        observedAt,
        evidenceDigest,
        upstreamResourceId: parsedResourceId.data,
        provenance: 'AUTOMATED_PROBE',
        anchorRef,
      }),
    };
  }

  const minDelayMs = input.minAbsenceDelayMs ?? DEFAULT_MIN_ABSENCE_DELAY_MS;
  if (
    !Number.isSafeInteger(input.probedAtMs) ||
    input.probedAtMs < 0 ||
    !Number.isSafeInteger(minDelayMs) ||
    minDelayMs < 0
  ) {
    return inconclusive('RECONCILER_FAILURE', null, anchorRef);
  }
  const baselineMs = Number(baselineNanos / 1_000_000n);
  if (input.probedAtMs < baselineMs + minDelayMs) {
    return inconclusive('STALE_RESPONSE', null, anchorRef);
  }

  const absenceClassification: AbsenceClassification =
    pulls.length === 0 ? 'EMPTY_LIST' : 'RESOURCE_ABSENT';
  const observation: GithubPrObservation = {
    adapter: 'github',
    kind: 'absence',
    naturalKey: parsedKey.naturalKey,
    anchorRef,
    probedAt: input.probedAtIso,
    matchedPullNumber: null,
    matchedPullState: null,
    totalMatchingPulls: pulls.length,
    pageComplete: true,
  };
  return {
    kind: 'absence',
    anchorRef,
    absenceClassification,
    observation,
    buildEvidence: (evidenceId, probedAt, evidenceDigest) => ({
      evidenceId,
      kind: 'absence',
      adapter: 'github',
      probedAt,
      absenceClassification,
      evidenceDigest,
      anchorRef,
    }),
  };
}
