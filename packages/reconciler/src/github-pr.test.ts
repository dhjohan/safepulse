/**
 * Unit tests for the pure GitHub PR reconciler core.
 *
 * Imports only relative modules and `@safepulse/schema` (aliased to source by
 * vitest.config.ts) so `pnpm test` runs on a clean checkout before build.
 */

import { describe, expect, test } from 'vitest';

import {
  IntentRecordSchema,
  ReconciliationEvidenceSchema,
  type IntentRecord,
  type ReconciliationEvidence,
} from '@safepulse/schema';

import {
  buildGithubPrListUrl,
  classifyGithubPrProbeResponse,
  DEFAULT_MIN_ABSENCE_DELAY_MS,
  deriveAnchorFromPreDispatchResponse,
  formatGithubPrAnchorRef,
  parseGithubPrAnchorRef,
  parseGithubPrNaturalKey,
  type GithubHttpProbeOutcome,
  type GithubPrProbeDecision,
} from './github-pr.js';

const CREATED_AT = '2026-01-01T00:00:00Z';
const DISPATCHED_AT = '2026-01-01T00:00:01Z';
const PROBED_AT = '2026-01-02T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_ID = 'evidence-one';
const NATURAL_KEY = 'github:acme/widgets:pr:main:feat/one';

function makeIntent(anchorRef: string | null, naturalKey = NATURAL_KEY): IntentRecord {
  return IntentRecordSchema.parse({
    version: 1,
    intentId: 'intent-one',
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: {
      identityId: 'agent-one',
      identityKind: 'agent',
      displayName: null,
    },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: 'target-one',
        naturalKey,
        targetState: 'UNKNOWN_OUTCOME',
        payloadSha256: null,
        anchorRef,
        evidenceRefs: [],
      },
    ],
    state: 'UNKNOWN_OUTCOME',
    stateReason: { code: 'COMMAND_FAILED_NONZERO', detail: null },
    createdAt: CREATED_AT,
    updatedAt: DISPATCHED_AT,
    dispatch: {
      dispatchedAt: DISPATCHED_AT,
      adapter: 'github',
      surface: 'cli',
    },
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  });
}

function response(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string | undefined>> = {},
): GithubHttpProbeOutcome {
  return {
    kind: 'response',
    status,
    headers,
    bodyText: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function classify(
  intent: IntentRecord,
  outcome: GithubHttpProbeOutcome,
  overrides: {
    readonly probedAtIso?: string;
    readonly probedAtMs?: number;
    readonly minAbsenceDelayMs?: number;
  } = {},
): GithubPrProbeDecision {
  const probedAtIso = overrides.probedAtIso ?? PROBED_AT;
  const probedAtMs = overrides.probedAtMs ?? Date.parse(probedAtIso);
  return classifyGithubPrProbeResponse({
    intent,
    outcome,
    probedAtIso,
    probedAtMs,
    ...(overrides.minAbsenceDelayMs === undefined
      ? {}
      : { minAbsenceDelayMs: overrides.minAbsenceDelayMs }),
  });
}

function evidenceFor(
  decision: GithubPrProbeDecision,
  probedAt = PROBED_AT,
): ReconciliationEvidence {
  if (decision.kind === 'commit') {
    return decision.buildEvidence(EVIDENCE_ID, probedAt, DIGEST);
  }
  if (decision.kind === 'absence') {
    return decision.buildEvidence(EVIDENCE_ID, probedAt, DIGEST);
  }
  return decision.buildEvidence(EVIDENCE_ID, probedAt);
}

function expectValidEvidence(evidence: ReconciliationEvidence): void {
  expect(ReconciliationEvidenceSchema.safeParse(evidence).success).toBe(true);
}

describe('parseGithubPrNaturalKey', () => {
  test('parses a same-repository key and prefixes the head owner', () => {
    const parsed = parseGithubPrNaturalKey('github:Acme/Widgets:pr:main:feat/one');

    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    expect(parsed.owner).toBe('acme');
    expect(parsed.repoName).toBe('widgets');
    expect(parsed.repo).toBe('acme/widgets');
    expect(parsed.base).toBe('main');
    expect(parsed.head).toBe('feat/one');
    expect(parsed.headQuery).toBe('acme:feat/one');
    expect(parsed.naturalKey).toBe('github:Acme/Widgets:pr:main:feat/one');
  });

  test('parses a cross-fork key and preserves the explicit head owner', () => {
    const parsed = parseGithubPrNaturalKey('github:acme/widgets:pr:main:fork-owner:feat/one');

    expect(parsed).not.toBeNull();
    expect(parsed?.head).toBe('fork-owner:feat/one');
    expect(parsed?.headQuery).toBe('fork-owner:feat/one');
  });

  test.each([
    'https://github.com/acme/widgets/pull/1',
    'github:acme/widgets:pr:main:../evil',
    'github:acme/widgets:pr:main:feat/../evil',
    'github:acme/widgets:pr:main:feat//evil',
    'github:acme/widgets.git:pr:main:feat/one',
    'github:acme/widgets:pr:main:',
    'github:acme/widgets:pr::feat/one',
    'github:acme/widgets:main:feat/one',
  ])('rejects invalid natural key %s', (naturalKey) => {
    expect(parseGithubPrNaturalKey(naturalKey)).toBeNull();
  });
});

describe('anchor formatting', () => {
  test('round-trips a valid anchor', () => {
    const formatted = formatGithubPrAnchorRef({ maxPullNumber: 10, observedAtSec: 1767225600 });

    expect(formatted).toBe('ghpr1:m10:t1767225600');
    if (formatted === null) {
      return;
    }
    expect(parseGithubPrAnchorRef(formatted)).toEqual({
      maxPullNumber: 10,
      observedAtSec: 1767225600,
    });
  });

  test('formats an empty baseline as zero', () => {
    expect(formatGithubPrAnchorRef({ maxPullNumber: 0, observedAtSec: 0 })).toBe('ghpr1:m0:t0');
  });

  test.each([
    { maxPullNumber: -1, observedAtSec: 1 },
    { maxPullNumber: 1.5, observedAtSec: 1 },
    { maxPullNumber: 1, observedAtSec: -1 },
    { maxPullNumber: Number.MAX_SAFE_INTEGER + 1, observedAtSec: 1 },
  ])('rejects invalid anchor input %o', (anchor) => {
    expect(formatGithubPrAnchorRef(anchor)).toBeNull();
  });

  test.each([
    'ghpr1:m10',
    'ghpr1:m-1:t1',
    'ghpr1:m1:t1.5',
    'ghpr2:m1:t1',
    'GHPR1:m1:t1',
    'ghpr1:m1:t1:extra',
    'ghpr1:m9007199254740992:t1',
  ])('rejects malformed anchor %s', (anchor) => {
    expect(parseGithubPrAnchorRef(anchor)).toBeNull();
  });
});

describe('buildGithubPrListUrl', () => {
  const parsed = parseGithubPrNaturalKey('github:acme/widgets:pr:main:feat/one');

  test('builds a conservative https list URL with owner-prefixed head', () => {
    if (parsed === null) {
      throw new Error('fixture natural key must parse');
    }
    const url = buildGithubPrListUrl(parsed);

    expect(url).not.toBeNull();
    if (url === null) {
      return;
    }
    const result = new URL(url);
    expect(result.protocol).toBe('https:');
    expect(result.origin).toBe('https://api.github.com');
    expect(result.pathname).toBe('/repos/acme/widgets/pulls');
    expect(result.searchParams.get('state')).toBe('all');
    expect(result.searchParams.get('base')).toBe('main');
    expect(result.searchParams.get('head')).toBe('acme:feat/one');
    expect(result.searchParams.get('sort')).toBe('created');
    expect(result.searchParams.get('direction')).toBe('desc');
    expect(result.searchParams.get('per_page')).toBe('100');
    expect(url).toContain('head=acme%3Afeat%2Fone');
  });

  test('rejects non-https and malformed base URLs', () => {
    if (parsed === null) {
      throw new Error('fixture natural key must parse');
    }
    expect(buildGithubPrListUrl(parsed, 'http://api.github.com')).toBeNull();
    expect(buildGithubPrListUrl(parsed, 'not a url')).toBeNull();
  });
});

describe('deriveAnchorFromPreDispatchResponse', () => {
  test('empty list yields a zero baseline', () => {
    expect(deriveAnchorFromPreDispatchResponse(response(200, []), 1767225600)).toBe(
      'ghpr1:m0:t1767225600',
    );
  });

  test('existing closed PR #10 yields a baseline of 10', () => {
    expect(
      deriveAnchorFromPreDispatchResponse(
        response(200, [
          { number: 10, state: 'closed' },
          { number: 2, state: 'open' },
        ]),
        1767225600,
      ),
    ).toBe('ghpr1:m10:t1767225600');
  });

  test.each([
    ['404', response(404, { message: 'not found' })],
    ['401', response(401, { message: 'bad credentials' })],
    ['500', response(500, { message: 'boom' })],
    [
      'next link',
      response(200, [{ number: 10, state: 'open' }], {
        link: '<https://api.github.com/repos/acme/widgets/pulls?page=2>; rel="next"',
      }),
    ],
    ['positive Age', response(200, [{ number: 10, state: 'open' }], { age: '5' })],
    ['bad JSON', response(200, 'not-json')],
    ['malformed body', response(200, [{ number: '10', state: 'open' }])],
    ['timeout', { kind: 'timeout' }],
    ['network error', { kind: 'network-error' }],
    ['body too large', { kind: 'body-too-large' }],
  ] as const)('rejects unsafe response: %s', (_label, outcome) => {
    expect(deriveAnchorFromPreDispatchResponse(outcome, 1767225600)).toBeNull();
  });

  test('rejects an invalid observation instant', () => {
    expect(deriveAnchorFromPreDispatchResponse(response(200, []), -1)).toBeNull();
  });
});

describe('classifyGithubPrProbeResponse', () => {
  const intent = makeIntent('ghpr1:m10:t1767225600');

  test('missing or unparseable anchors are inconclusive and carry no upstream status', () => {
    const missing = classify(makeIntent(null), response(200, []));
    expect(missing.kind).toBe('inconclusive');
    if (missing.kind === 'inconclusive') {
      expect(missing.reason).toBe('MISSING_REQUIRED_ANCHOR');
      expect(missing.upstreamStatus).toBeNull();
      expectValidEvidence(missing.buildEvidence(EVIDENCE_ID, PROBED_AT));
    }

    const malformed = classify(makeIntent('not-a-ghpr-anchor'), response(200, []));
    expect(malformed.kind).toBe('inconclusive');
    if (malformed.kind === 'inconclusive') {
      expect(malformed.reason).toBe('MISSING_REQUIRED_ANCHOR');
      expect(malformed.upstreamStatus).toBeNull();
      expectValidEvidence(malformed.buildEvidence(EVIDENCE_ID, PROBED_AT));
    }
  });

  test.each([
    ['429', response(429, {}), 'RATE_LIMITED_429', 429],
    [
      '403 rate limit remaining zero',
      response(403, {}, { 'x-ratelimit-remaining': '0' }),
      'RATE_LIMITED_429',
      403,
    ],
    ['403 retry-after', response(403, {}, { 'retry-after': '60' }), 'RATE_LIMITED_429', 403],
    ['403 forbidden', response(403, {}), 'PERMISSION_DENIED', 403],
    ['401', response(401, {}), 'UNAUTHORIZED_OR_FORBIDDEN', 401],
    ['404 private repo', response(404, {}), 'UNAUTHORIZED_OR_FORBIDDEN', 404],
    [
      '302 redirect',
      response(302, {}, { location: 'https://evil.example' }),
      'RECONCILER_FAILURE',
      null,
    ],
    ['500', response(500, {}), 'RECONCILER_FAILURE', null],
    ['503', response(503, {}), 'RECONCILER_FAILURE', null],
    [
      'next link',
      response(200, [], { link: '<https://api.github.com/pulls?page=2>; rel="next"' }),
      'RECONCILER_FAILURE',
      null,
    ],
    ['positive Age', response(200, [], { age: '5' }), 'STALE_RESPONSE', null],
    ['non-numeric Age', response(200, [], { age: 'soon' }), 'STALE_RESPONSE', null],
    ['timeout', { kind: 'timeout' }, 'TIMEOUT', null],
    ['network error', { kind: 'network-error' }, 'SOCKET_RESET', null],
    ['body too large', { kind: 'body-too-large' }, 'RECONCILER_FAILURE', null],
    ['malformed JSON', response(200, 'not-json'), 'RECONCILER_FAILURE', null],
  ] as const)('maps %s to %s with status %s', (_label, outcome, expectedReason, expectedStatus) => {
    const decision = classify(intent, outcome);
    expect(decision.kind).toBe('inconclusive');
    if (decision.kind !== 'inconclusive') {
      return;
    }
    expect(decision.reason).toBe(expectedReason);
    expect(decision.upstreamStatus).toBe(expectedStatus);
    const evidence = decision.buildEvidence(EVIDENCE_ID, PROBED_AT);
    expectValidEvidence(evidence);
    expect(evidence.kind).toBe('inconclusive');
    if (evidence.kind === 'inconclusive') {
      expect(evidence.reason).toBe(expectedReason);
      expect(evidence.upstreamStatus).toBe(expectedStatus);
    }
  });

  test('probe before dispatch is stale and never absence', () => {
    const decision = classify(intent, response(200, []), {
      probedAtIso: '2025-12-31T23:59:59Z',
      probedAtMs: Date.parse('2025-12-31T23:59:59Z'),
      minAbsenceDelayMs: 0,
    });
    expect(decision.kind).toBe('inconclusive');
    if (decision.kind === 'inconclusive') {
      expect(decision.reason).toBe('STALE_RESPONSE');
      expect(decision.upstreamStatus).toBeNull();
    }
  });

  test('multiple new matching pulls are ambiguous and inconclusive', () => {
    const decision = classify(
      intent,
      response(200, [
        { number: 10, state: 'closed' },
        { number: 11, state: 'open' },
        { number: 12, state: 'open' },
      ]),
    );
    expect(decision.kind).toBe('inconclusive');
    if (decision.kind === 'inconclusive') {
      expect(decision.reason).toBe('RECONCILER_FAILURE');
      expect(decision.upstreamStatus).toBeNull();
    }
  });

  test('one new matching pull is a commit with a bounded adapter-owned resource id', () => {
    const decision = classify(
      intent,
      response(200, [
        { number: 11, state: 'open' },
        { number: 10, state: 'closed' },
      ]),
    );
    expect(decision.kind).toBe('commit');
    if (decision.kind !== 'commit') {
      return;
    }
    expect(decision.upstreamResourceId).toBe('pull/11');
    expect(decision.observation.matchedPullNumber).toBe(11);
    expect(decision.observation.matchedPullState).toBe('open');
    expect(decision.observation.totalMatchingPulls).toBe(2);
    const evidence = decision.buildEvidence(EVIDENCE_ID, PROBED_AT, DIGEST);
    expectValidEvidence(evidence);
    expect(evidence.kind).toBe('commit');
    if (evidence.kind === 'commit') {
      expect(evidence.upstreamResourceId).toBe('pull/11');
      expect(evidence.anchorRef).toBe('ghpr1:m10:t1767225600');
      expect(evidence.provenance).toBe('AUTOMATED_PROBE');
    }
  });

  test('no new matching pull before the absence delay is stale, not absence', () => {
    const outcome = response(200, [{ number: 10, state: 'closed' }]);
    const decision = classify(intent, outcome, {
      probedAtIso: '2026-01-01T00:00:10Z',
      probedAtMs: Date.parse('2026-01-01T00:00:10Z'),
      minAbsenceDelayMs: DEFAULT_MIN_ABSENCE_DELAY_MS,
    });
    expect(decision.kind).toBe('inconclusive');
    if (decision.kind === 'inconclusive') {
      expect(decision.reason).toBe('STALE_RESPONSE');
      expect(decision.upstreamStatus).toBeNull();
    }
  });

  test('empty list after the absence delay is EMPTY_LIST absence', () => {
    const decision = classify(intent, response(200, []));
    expect(decision.kind).toBe('absence');
    if (decision.kind !== 'absence') {
      return;
    }
    expect(decision.absenceClassification).toBe('EMPTY_LIST');
    const evidence = decision.buildEvidence(EVIDENCE_ID, PROBED_AT, DIGEST);
    expectValidEvidence(evidence);
    expect(evidence.kind).toBe('absence');
    if (evidence.kind === 'absence') {
      expect(evidence.absenceClassification).toBe('EMPTY_LIST');
      expect(evidence.anchorRef).toBe('ghpr1:m10:t1767225600');
    }
  });

  test('only pre-existing PRs after the absence delay is RESOURCE_ABSENT absence', () => {
    const decision = classify(intent, response(200, [{ number: 10, state: 'closed' }]));
    expect(decision.kind).toBe('absence');
    if (decision.kind !== 'absence') {
      return;
    }
    expect(decision.absenceClassification).toBe('RESOURCE_ABSENT');
    expect(decision.observation.totalMatchingPulls).toBe(1);
    const evidence = evidenceFor(decision);
    expectValidEvidence(evidence);
    expect(evidence.kind).toBe('absence');
    if (evidence.kind === 'absence') {
      expect(evidence.absenceClassification).toBe('RESOURCE_ABSENT');
    }
  });

  test('link header parsing only rejects rel=next and treats malformed links conservatively', () => {
    const prevOnly = classify(
      intent,
      response(200, [], {
        link: '<https://api.github.com/repos/acme/widgets/pulls?page=0>; rel="prev"',
      }),
    );
    expect(prevOnly.kind).toBe('absence');

    const malformed = classify(
      intent,
      response(200, [], { link: '<https://api.github.com/unclosed' }),
    );
    expect(malformed.kind).toBe('inconclusive');
    if (malformed.kind === 'inconclusive') {
      expect(malformed.reason).toBe('RECONCILER_FAILURE');
      expect(malformed.upstreamStatus).toBeNull();
    }
  });

  test('non-single-target and non-github natural keys are inconclusive', () => {
    const otherKey = makeIntent('ghpr1:m10:t1767225600', 'git:acme/widgets:main:abc');
    const decision = classify(otherKey, response(200, []));
    expect(decision.kind).toBe('inconclusive');
    if (decision.kind === 'inconclusive') {
      expect(decision.reason).toBe('RECONCILER_FAILURE');
      expect(decision.upstreamStatus).toBeNull();
      expectValidEvidence(decision.buildEvidence(EVIDENCE_ID, PROBED_AT));
    }
  });
});
