/**
 * `@safepulse/reconciler/node` — read-only Node HTTP adapter for the GitHub PR
 * reconciler (ADR 0011).
 *
 * This is the only module in the package that touches the network or host
 * clock. It performs exactly one GET per capture or probe, never follows
 * redirects, never retries, never mutates upstream, and never persists or
 * includes the read token or response body in errors or evidence digests.
 */

import { canonicalizeJson } from '@safepulse/fingerprint';
import { createNodeDigestProvider } from '@safepulse/fingerprint/node';
import {
  ReconciliationEvidenceSchema,
  type AbsenceEvidence,
  type CommitEvidence,
  type InconclusiveEvidence,
  type IntentRecord,
  type ReconciliationEvidence,
} from '@safepulse/schema';

import {
  buildGithubPrListUrl,
  classifyGithubPrProbeResponse,
  deriveAnchorFromPreDispatchResponse,
  parseGithubPrNaturalKey,
  type GithubHttpProbeOutcome,
  type ParsedGithubPrNaturalKey,
} from './github-pr.js';

export const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

const CONTENT_LENGTH_PATTERN = /^[0-9]+$/u;

export type HttpGetFn = (
  url: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
) => Promise<GithubHttpProbeOutcome>;

export interface GithubPrHttpDeps {
  readonly httpGet: HttpGetFn;
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly httpTimeoutMs?: number;
  readonly nowMs?: () => number;
}

export interface GithubPrProbeDeps extends GithubPrHttpDeps {
  readonly evidenceId: string;
  readonly minAbsenceDelayMs?: number;
}

export type CaptureGithubPrAnchorResult =
  | { readonly ok: true; readonly anchorRef: string }
  | { readonly ok: false; readonly reason: string };

export type GithubPrProbeResult =
  | { readonly kind: 'commit'; readonly evidence: CommitEvidence }
  | { readonly kind: 'absence'; readonly evidence: AbsenceEvidence }
  | { readonly kind: 'inconclusive'; readonly evidence: InconclusiveEvidence };

export function buildGithubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'safepulse-reconciler/1',
  };
}

function collectLowercaseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) {
    return;
  }
  try {
    await body.cancel();
  } catch {
    return;
  }
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    return;
  }
}

/** Read-only GET with manual redirects, a timeout, and a 1 MiB response cap. */
export async function defaultHttpGet(
  url: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<GithubHttpProbeOutcome> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) {
      const trimmed = contentLength.trim();
      if (CONTENT_LENGTH_PATTERN.test(trimmed)) {
        const declaredBytes = Number.parseInt(trimmed, 10);
        if (Number.isSafeInteger(declaredBytes) && declaredBytes > MAX_HTTP_RESPONSE_BYTES) {
          await cancelBody(response.body);
          return { kind: 'body-too-large' };
        }
      }
    }

    const responseHeaders = collectLowercaseHeaders(response.headers);
    const body = response.body;
    if (body === null) {
      return {
        kind: 'response',
        status: response.status,
        headers: responseHeaders,
        bodyText: '',
      };
    }

    const reader: ReadableStreamDefaultReader<Uint8Array> = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        const value = chunk.value;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
          await cancelReader(reader);
          return { kind: 'body-too-large' };
        }
        chunks.push(value);
      }
    } catch (error) {
      await cancelReader(reader);
      throw error;
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: 'response',
      status: response.status,
      headers: responseHeaders,
      bodyText: new TextDecoder().decode(merged),
    };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { kind: 'timeout' };
    }
    return { kind: 'network-error' };
  }
}

function currentMs(deps: GithubPrHttpDeps): number {
  const nowMs = deps.nowMs ?? (() => Date.now());
  return nowMs();
}

function formatFailureReason(outcome: GithubHttpProbeOutcome): string {
  if (outcome.kind === 'timeout') {
    return 'http-timeout';
  }
  if (outcome.kind === 'network-error') {
    return 'http-network-error';
  }
  if (outcome.kind === 'body-too-large') {
    return 'body-too-large';
  }
  if (outcome.status !== 200) {
    return 'unexpected-status';
  }
  return 'unsafe-response';
}

export async function captureGithubPrPreDispatchAnchor(
  parsedKey: ParsedGithubPrNaturalKey,
  deps: GithubPrHttpDeps,
): Promise<CaptureGithubPrAnchorResult> {
  const url =
    deps.apiBaseUrl === undefined
      ? buildGithubPrListUrl(parsedKey)
      : buildGithubPrListUrl(parsedKey, deps.apiBaseUrl);
  if (url === null) {
    return { ok: false, reason: 'invalid-api-base-url' };
  }
  const observedAtMs = currentMs(deps);
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0) {
    return { ok: false, reason: 'invalid-clock' };
  }
  const observedAtSec = Math.floor(observedAtMs / 1000);

  let outcome: GithubHttpProbeOutcome;
  try {
    outcome = await deps.httpGet(
      url,
      buildGithubHeaders(deps.token),
      deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
  } catch {
    return { ok: false, reason: 'http-error' };
  }

  const anchorRef = deriveAnchorFromPreDispatchResponse(outcome, observedAtSec);
  if (anchorRef === null) {
    return { ok: false, reason: formatFailureReason(outcome) };
  }
  return { ok: true, anchorRef };
}

function failureInconclusive(
  evidenceId: string,
  probedAtIso: string,
  anchorRef: string | null,
): GithubPrProbeResult {
  return {
    kind: 'inconclusive',
    evidence: {
      evidenceId,
      kind: 'inconclusive',
      adapter: 'github',
      probedAt: probedAtIso,
      reason: 'RECONCILER_FAILURE',
      upstreamStatus: null,
      anchorRef,
    },
  };
}

function classifyBuiltEvidence(evidence: ReconciliationEvidence): GithubPrProbeResult | null {
  const parsed = ReconciliationEvidenceSchema.safeParse(evidence);
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.kind === 'commit') {
    return { kind: 'commit', evidence: parsed.data };
  }
  if (parsed.data.kind === 'absence') {
    return { kind: 'absence', evidence: parsed.data };
  }
  return { kind: 'inconclusive', evidence: parsed.data };
}

/**
 * Runs one read-only probe and maps it to schema-valid evidence. Canonicalization
 * or digest failure falls back closed to an inconclusive `RECONCILER_FAILURE`.
 */
export async function probeGithubPrOutcome(
  intent: IntentRecord,
  deps: GithubPrProbeDeps,
): Promise<GithubPrProbeResult> {
  const target = intent.targets[0];
  const nowMs = currentMs(deps);
  const baselineIso = intent.dispatch?.dispatchedAt ?? intent.updatedAt;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return failureInconclusive(deps.evidenceId, baselineIso, null);
  }
  const probedAtIso = new Date(nowMs).toISOString();

  if (target === undefined || intent.targets.length !== 1) {
    return failureInconclusive(deps.evidenceId, probedAtIso, null);
  }
  const parsedKey = parseGithubPrNaturalKey(target.naturalKey);
  if (parsedKey === null) {
    return failureInconclusive(deps.evidenceId, probedAtIso, null);
  }
  const url =
    deps.apiBaseUrl === undefined
      ? buildGithubPrListUrl(parsedKey)
      : buildGithubPrListUrl(parsedKey, deps.apiBaseUrl);
  if (url === null) {
    return failureInconclusive(deps.evidenceId, probedAtIso, null);
  }

  let outcome: GithubHttpProbeOutcome;
  try {
    outcome = await deps.httpGet(
      url,
      buildGithubHeaders(deps.token),
      deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
  } catch {
    outcome = { kind: 'network-error' };
  }

  const decision = classifyGithubPrProbeResponse({
    intent,
    outcome,
    probedAtIso,
    probedAtMs: nowMs,
    ...(deps.minAbsenceDelayMs === undefined ? {} : { minAbsenceDelayMs: deps.minAbsenceDelayMs }),
  });

  if (decision.kind === 'inconclusive') {
    const built = classifyBuiltEvidence(decision.buildEvidence(deps.evidenceId, probedAtIso));
    return built ?? failureInconclusive(deps.evidenceId, probedAtIso, decision.anchorRef);
  }

  const canonical = canonicalizeJson(decision.observation);
  if (!canonical.ok) {
    return failureInconclusive(deps.evidenceId, probedAtIso, decision.anchorRef);
  }
  let digest: string;
  try {
    const provider = createNodeDigestProvider();
    digest = await provider.sha256(new TextEncoder().encode(canonical.value));
  } catch {
    return failureInconclusive(deps.evidenceId, probedAtIso, decision.anchorRef);
  }
  const built = classifyBuiltEvidence(decision.buildEvidence(deps.evidenceId, probedAtIso, digest));
  if (built?.kind !== decision.kind) {
    return failureInconclusive(deps.evidenceId, probedAtIso, decision.anchorRef);
  }
  return built;
}
