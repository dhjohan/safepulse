/**
 * Built-package integration tests for `@safepulse/reconciler` and its
 * read-only Node HTTP adapter.
 *
 * Every HTTP interaction here is an injected fake `HttpGetFn`; no test reaches
 * the network.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  buildGithubPrListUrl,
  classifyGithubPrProbeResponse,
  parseGithubPrNaturalKey,
  type GithubHttpProbeOutcome,
} from '@safepulse/reconciler';
import {
  buildGithubHeaders,
  captureGithubPrPreDispatchAnchor,
  defaultHttpGet,
  probeGithubPrOutcome,
  type HttpGetFn,
} from '@safepulse/reconciler/node';
import {
  IntentRecordSchema,
  ReconciliationEvidenceSchema,
  type IntentRecord,
} from '@safepulse/schema';

const DISPATCHED_AT = '2026-01-01T00:00:01Z';
const PROBE_NOW_MS = Date.parse('2026-01-02T00:00:00Z');
const DIGEST = 'a'.repeat(64);
const TOKEN = 'integration-secret-token';

function response(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): GithubHttpProbeOutcome {
  return {
    kind: 'response',
    status,
    headers,
    bodyText: JSON.stringify(body),
  };
}

function makeIntent(anchorRef: string | null): IntentRecord {
  return IntentRecordSchema.parse({
    version: 1,
    intentId: 'intent-one',
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-one', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: 'target-one',
        naturalKey: 'github:acme/widgets:pr:main:feat/one',
        targetState: 'UNKNOWN_OUTCOME',
        payloadSha256: null,
        anchorRef,
        evidenceRefs: [],
      },
    ],
    state: 'UNKNOWN_OUTCOME',
    stateReason: { code: 'COMMAND_FAILED_NONZERO', detail: null },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: DISPATCHED_AT,
    dispatch: { dispatchedAt: DISPATCHED_AT, adapter: 'github', surface: 'cli' },
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  });
}

describe('built reconciler exports', () => {
  test('the built root export carries no Node built-in imports', () => {
    const root = readFileSync(
      fileURLToPath(new URL('../../dist/index.js', import.meta.url)),
      'utf8',
    );
    const core = readFileSync(
      fileURLToPath(new URL('../../dist/github-pr.js', import.meta.url)),
      'utf8',
    );
    const nodeImport = /(?:from\s*|import\s*\()\s*['"]node:/u;
    expect(nodeImport.test(root)).toBe(false);
    expect(nodeImport.test(core)).toBe(false);
    expect(typeof buildGithubPrListUrl).toBe('function');
    expect(typeof classifyGithubPrProbeResponse).toBe('function');
    expect(typeof parseGithubPrNaturalKey).toBe('function');
  });

  test('the Node adapter exports the read-only primitives', () => {
    expect(typeof defaultHttpGet).toBe('function');
    expect(typeof captureGithubPrPreDispatchAnchor).toBe('function');
    expect(typeof probeGithubPrOutcome).toBe('function');
    expect(buildGithubHeaders('redacted-token')).toEqual({
      authorization: 'Bearer redacted-token',
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'safepulse-reconciler/1',
    });
  });
});

describe('captureGithubPrPreDispatchAnchor', () => {
  test('sends one authenticated GET and derives the anchor without echoing the token', async () => {
    const parsed = parseGithubPrNaturalKey('github:acme/widgets:pr:main:feat/one');
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    const requests: {
      url: string;
      headers: Readonly<Record<string, string>>;
      timeoutMs: number;
    }[] = [];
    const httpGet: HttpGetFn = (url, headers, timeoutMs) => {
      requests.push({ url, headers, timeoutMs });
      return Promise.resolve(response(200, [{ number: 10, state: 'closed' }]));
    };

    const result = await captureGithubPrPreDispatchAnchor(parsed, {
      httpGet,
      token: TOKEN,
      nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    });

    expect(result).toEqual({ ok: true, anchorRef: 'ghpr1:m10:t1767225600' });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toBe(
      'https://api.github.com/repos/acme/widgets/pulls?state=all&base=main&head=acme%3Afeat%2Fone&sort=created&direction=desc&per_page=100',
    );
    expect(request?.timeoutMs).toBe(10_000);
    expect(request?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  test('fails closed on a 404 and never includes the token or body in the reason', async () => {
    const parsed = parseGithubPrNaturalKey('github:acme/widgets:pr:main:feat/one');
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve({
        kind: 'response',
        status: 404,
        headers: {},
        bodyText: '{"message":"raw-body-secret"}',
      });
    };

    const result = await captureGithubPrPreDispatchAnchor(parsed, {
      httpGet,
      token: TOKEN,
      nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    });

    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe('unexpected-status');
    expect(result.reason).not.toContain(TOKEN);
    expect(result.reason).not.toContain('raw-body-secret');
  });

  test('rejects non-https API bases before any HTTP request', async () => {
    const parsed = parseGithubPrNaturalKey('github:acme/widgets:pr:main:feat/one');
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve(response(200, []));
    };

    const result = await captureGithubPrPreDispatchAnchor(parsed, {
      httpGet,
      token: TOKEN,
      apiBaseUrl: 'http://api.github.com',
      nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    });

    expect(calls).toBe(0);
    expect(result).toEqual({ ok: false, reason: 'invalid-api-base-url' });
  });
});

describe('probeGithubPrOutcome', () => {
  test('commits with canonicalized observation digest and one GET', async () => {
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve(
        response(200, [
          { number: 11, state: 'open' },
          { number: 10, state: 'closed' },
        ]),
      );
    };
    const deps = {
      httpGet,
      token: TOKEN,
      evidenceId: 'evidence-one',
      nowMs: () => PROBE_NOW_MS,
    };

    const first = await probeGithubPrOutcome(makeIntent('ghpr1:m10:t1767225600'), deps);
    const second = await probeGithubPrOutcome(makeIntent('ghpr1:m10:t1767225600'), {
      ...deps,
      httpGet,
    });

    expect(calls).toBe(2);
    expect(first.kind).toBe('commit');
    if (first.kind !== 'commit') {
      return;
    }
    expect(first.evidence.kind).toBe('commit');
    expect(first.evidence.upstreamResourceId).toBe('pull/11');
    expect(first.evidence.anchorRef).toBe('ghpr1:m10:t1767225600');
    expect(first.evidence.evidenceDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.evidence.provenance).toBe('AUTOMATED_PROBE');
    expect(ReconciliationEvidenceSchema.safeParse(first.evidence).success).toBe(true);
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    expect(second.kind).toBe('commit');
    if (second.kind === 'commit') {
      expect(second.evidence.evidenceDigest).toBe(first.evidence.evidenceDigest);
    }
  });

  test('classifies absence after the injected delay with a digest', async () => {
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve(response(200, [{ number: 10, state: 'closed' }]));
    };

    const result = await probeGithubPrOutcome(makeIntent('ghpr1:m10:t1767225600'), {
      httpGet,
      token: TOKEN,
      evidenceId: 'evidence-one',
      nowMs: () => PROBE_NOW_MS,
      minAbsenceDelayMs: 0,
    });

    expect(calls).toBe(1);
    expect(result.kind).toBe('absence');
    if (result.kind !== 'absence') {
      return;
    }
    expect(result.evidence.absenceClassification).toBe('RESOURCE_ABSENT');
    expect(result.evidence.evidenceDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(ReconciliationEvidenceSchema.safeParse(result.evidence).success).toBe(true);
  });

  test('is inconclusive and never retries on a single 500 response', async () => {
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve({
        kind: 'response',
        status: 500,
        headers: {},
        bodyText: '{"message":"raw-body-secret"}',
      });
    };

    const result = await probeGithubPrOutcome(makeIntent('ghpr1:m10:t1767225600'), {
      httpGet,
      token: TOKEN,
      evidenceId: 'evidence-one',
      nowMs: () => PROBE_NOW_MS,
    });

    expect(calls).toBe(1);
    expect(result.kind).toBe('inconclusive');
    if (result.kind !== 'inconclusive') {
      return;
    }
    expect(result.evidence.reason).toBe('RECONCILER_FAILURE');
    expect(result.evidence.upstreamStatus).toBeNull();
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('raw-body-secret');
    expect(ReconciliationEvidenceSchema.safeParse(result.evidence).success).toBe(true);
  });

  test('a missing anchor is inconclusive, not absence or commit', async () => {
    let calls = 0;
    const httpGet: HttpGetFn = () => {
      calls += 1;
      return Promise.resolve(response(200, []));
    };

    const result = await probeGithubPrOutcome(makeIntent(null), {
      httpGet,
      token: TOKEN,
      evidenceId: 'evidence-one',
      nowMs: () => PROBE_NOW_MS,
      minAbsenceDelayMs: 0,
    });

    expect(calls).toBe(1);
    expect(result.kind).toBe('inconclusive');
    if (result.kind !== 'inconclusive') {
      return;
    }
    expect(result.evidence.reason).toBe('MISSING_REQUIRED_ANCHOR');
    expect(result.evidence.upstreamStatus).toBeNull();
  });
});
