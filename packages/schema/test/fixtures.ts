/**
 * Deterministic fixtures for the intent contract conformance suite.
 *
 * Every value here is fixed. No fixture reads the clock, generates randomness,
 * or performs I/O, so the same input always produces the same byte output and
 * the generated contract equality test stays meaningful.
 */

import { strict as assert } from 'node:assert';

import type { IntentRecord, StateReason } from '../src/records.js';
import { parseIntentRecord } from '../src/records.js';
import type { InconclusiveReason, IntentState } from '../src/constants.js';
import { INTENT_STATES } from '../src/constants.js';
import type { AbsenceEvidence, CommitEvidence, InconclusiveEvidence } from '../src/records.js';
import type { RetryAuthorization } from '../src/records.js';
import type { ResolutionRecord } from '../src/records.js';
import type { Target } from '../src/records.js';
import {
  commitDispatchedIntent,
  markDispatched,
  markFailedSafe,
  markUnknownOutcome,
  reconcileAbsent,
  reconcileCommit,
  requestHumanResolution,
  resolveHuman,
} from '../src/transitions.js';

/** Fixed instants, strictly increasing, in UTC RFC 3339 form. */
export const FIXTURE_INSTANTS = {
  created: '2026-01-05T09:00:00Z',
  dispatched: '2026-01-05T09:00:05Z',
  probe: '2026-01-05T09:00:11Z',
  unknown: '2026-01-05T09:00:30Z',
  resolved: '2026-01-05T09:01:00Z',
  aborted: '2026-01-05T09:02:00Z',
  retryCreated: '2026-01-05T09:03:00Z',
  later: '2026-01-05T09:04:00Z',
  stale: '2026-01-04T23:59:59Z',
} as const;

/** Fixed digest values. These are digests of fixtures, never raw payloads. */
export const FIXTURE_DIGESTS = {
  intent: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  targetA: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
  targetB: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
  commit: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  absence: '89abcdef89abcdef89abcdef89abcdef89abcdef89abcdef89abcdef89abcdef',
} as const;

/** Fixed identifiers. */
export const FIXTURE_IDS = {
  intent: 'intent-2026-01-05-0001',
  intentMulti: 'intent-2026-01-05-0002',
  retryIntent: 'intent-2026-01-05-0003',
  agent: 'agent-coding-01',
  operator: 'operator-oncall-1',
  operatorTwo: 'operator-oncall-2',
  authorization: 'retry-auth-0001',
  resolutionCommit: 'resolution-0001',
  resolutionAbort: 'resolution-0002',
} as const;

/** Fixed natural keys naming real-world objects, not argument text. */
export const FIXTURE_NATURAL_KEYS = {
  pullRequest: 'github:acme/widgets:pull-request',
  pushBranch: 'git:github.com:acme/widgets:refs/heads/nightly-2026-01-05',
  applyManifest: 'kubernetes:prod-east:apps/v1/deployment/widgets',
  applySecondManifest: 'kubernetes:prod-east:apps/v1/deployment/widgets-web',
} as const;

/** Fixed evidence and anchor references. */
export const FIXTURE_EVIDENCE_IDS = {
  commit: 'evidence-commit-0001',
  absence: 'evidence-absence-0001',
  inconclusive: 'evidence-inconclusive-0001',
  inconclusiveSecond: 'evidence-inconclusive-0002',
  anchor: 'anchor-preflight-0001',
} as const;

function targetFixture(
  targetId: string,
  naturalKey: string,
  targetState: IntentState = 'INTENT_PREPARED',
): Target {
  return {
    targetId,
    naturalKey,
    targetState,
    payloadSha256: naturalKey === FIXTURE_NATURAL_KEYS.pullRequest ? FIXTURE_DIGESTS.targetA : null,
    anchorRef: FIXTURE_EVIDENCE_IDS.anchor,
    evidenceRefs: [],
  };
}

function baseRecord(): IntentRecord {
  return {
    version: 1,
    intentId: FIXTURE_IDS.intent,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: FIXTURE_IDS.agent, identityKind: 'agent', displayName: 'coding agent' },
    payload: { storage: 'redacted', sha256: FIXTURE_DIGESTS.intent, redactionPolicyVersion: 1 },
    targets: [targetFixture('target-pr-0001', FIXTURE_NATURAL_KEYS.pullRequest)],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: FIXTURE_INSTANTS.created,
    updatedAt: FIXTURE_INSTANTS.created,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

function finalize(record: IntentRecord): IntentRecord {
  const parsed = parseIntentRecord(record);
  assert.ok(
    parsed.ok,
    `fixture record must satisfy the intent contract: ${JSON.stringify(parsed)}`,
  );
  return parsed.value;
}

/** Builds a fixture record with selective top-level overrides. */
export function buildIntentFixture(overrides: Partial<IntentRecord> = {}): IntentRecord {
  return finalize({ ...baseRecord(), ...overrides });
}

/** Explicit reason codes reused across the conformance suite. */
export const FIXTURE_REASONS = {
  dispatch: { code: 'DISPATCH_REQUESTED', detail: null },
  crash: { code: 'CRASH_INTERRUPTED', detail: null },
  cancel: { code: 'CANCELLED_IN_FLIGHT', detail: null },
  commandFailed: { code: 'COMMAND_FAILED_NONZERO', detail: null },
  policyDenied: { code: 'PRE_DISPATCH_POLICY_DENIED', detail: null },
} satisfies Record<string, StateReason>;

/** Single-target pull-request creation fixture in prepared state. */
export function preparedSingleTargetIntent(): IntentRecord {
  return buildIntentFixture();
}

/** Multi-target fixture: one Git push touching two refs. */
export function preparedMultiTargetIntent(): IntentRecord {
  return buildIntentFixture({
    intentId: FIXTURE_IDS.intentMulti,
    operation: 'push-git-refs',
    adapter: 'git',
    targets: [
      targetFixture('target-ref-0001', FIXTURE_NATURAL_KEYS.pushBranch, 'INTENT_PREPARED'),
      targetFixture('target-ref-0002', FIXTURE_NATURAL_KEYS.applyManifest, 'INTENT_PREPARED'),
    ],
  });
}

/** Complete evidence object for a commit probe. */
export function commitEvidenceFixture(): CommitEvidence {
  return {
    evidenceId: FIXTURE_EVIDENCE_IDS.commit,
    kind: 'commit',
    adapter: 'github',
    observedAt: FIXTURE_INSTANTS.probe,
    evidenceDigest: FIXTURE_DIGESTS.commit,
    upstreamResourceId: 'github.com/acme/widgets/pull/42',
    provenance: 'AUTOMATED_PROBE',
    anchorRef: FIXTURE_EVIDENCE_IDS.anchor,
  };
}

/** Complete evidence object for an absence probe. */
export function absenceEvidenceFixture(): AbsenceEvidence {
  return {
    evidenceId: FIXTURE_EVIDENCE_IDS.absence,
    kind: 'absence',
    adapter: 'github',
    probedAt: FIXTURE_INSTANTS.probe,
    absenceClassification: 'NOT_FOUND',
    evidenceDigest: FIXTURE_DIGESTS.absence,
    anchorRef: FIXTURE_EVIDENCE_IDS.anchor,
  };
}

/** Inconclusive probe evidence. Never proves absence or commit. */
export function inconclusiveEvidenceFixture(
  reason: InconclusiveReason = 'RATE_LIMITED_429',
  upstreamStatus: number | null = null,
): InconclusiveEvidence {
  return {
    evidenceId: FIXTURE_EVIDENCE_IDS.inconclusive,
    kind: 'inconclusive',
    adapter: 'github',
    probedAt: FIXTURE_INSTANTS.probe,
    reason,
    upstreamStatus,
    anchorRef: FIXTURE_EVIDENCE_IDS.anchor,
  };
}

/** Operator decision that preserves a commit. */
export function resolutionCommitFixture(): ResolutionRecord {
  return {
    resolutionId: FIXTURE_IDS.resolutionCommit,
    operatorId: FIXTURE_IDS.operator,
    resolvedAt: FIXTURE_INSTANTS.resolved,
    outcome: 'RECONCILED_COMMIT',
    justification: 'operator confirmed the pull request exists upstream',
    evidenceRefs: [],
  };
}

/** Operator decision that ends an intent without claiming absence. */
export function resolutionAbortFixture(): ResolutionRecord {
  return {
    resolutionId: FIXTURE_IDS.resolutionAbort,
    operatorId: FIXTURE_IDS.operator,
    resolvedAt: FIXTURE_INSTANTS.aborted,
    outcome: 'ABORTED',
    justification: 'operator abandoned the intent after review',
    evidenceRefs: [],
  };
}

/** Operator authorization permitting a superseding intent. */
export function retryAuthorizationFixture(
  reference: import('../src/records.js').IntentRecord = preparedSingleTargetIntent(),
): RetryAuthorization {
  return {
    authorizationId: FIXTURE_IDS.authorization,
    originalIntentId: reference.intentId,
    originalTargetNaturalKeys: [FIXTURE_NATURAL_KEYS.pullRequest],
    operatorId: FIXTURE_IDS.operator,
    authorizedAt: FIXTURE_INSTANTS.resolved,
    justification: 'verified absent by an operator; a new intent may be created',
    supersedingIntentId: 'intent-2026-01-05-0003',
  };
}

/** Applies the prepared to dispatched transition. */
export function dispatchedSingleTargetIntent(): IntentRecord {
  const prepared = preparedSingleTargetIntent();
  const dispatched = markDispatched(prepared, { dispatchedAt: FIXTURE_INSTANTS.dispatched });
  assert.ok(dispatched.ok, 'prepared fixture must be dispatchable');
  return dispatched.value;
}

/** Applies the prepared to failed-safe transition. */
export function failedSafeIntent(): IntentRecord {
  const prepared = preparedSingleTargetIntent();
  const failedSafe = markFailedSafe(prepared, {
    occurredAt: FIXTURE_INSTANTS.dispatched,
    detail: null,
  });
  assert.ok(failedSafe.ok, 'prepared fixture must be refusable');
  return failedSafe.value;
}

/** Applies the prepared to dispatched to unknown transition. */
export function unknownSingleTargetIntent(): IntentRecord {
  const dispatched = dispatchedSingleTargetIntent();
  const unknown = markUnknownOutcome(dispatched, {
    occurredAt: FIXTURE_INSTANTS.unknown,
    cause: 'CRASH_INTERRUPTED',
    detail: null,
  });
  assert.ok(unknown.ok, 'dispatched fixture must be promotable to unknown');
  return unknown.value;
}

/** Applies the prepared to dispatched to committed transition. */
export function committedSingleTargetIntent(): IntentRecord {
  const dispatched = dispatchedSingleTargetIntent();
  const committed = commitDispatchedIntent(dispatched, {
    occurredAt: FIXTURE_INSTANTS.probe,
  });
  assert.ok(committed.ok, 'dispatched fixture must be committable');
  return committed.value;
}

/** Reconciles an unknown single-target intent as committed. */
export function reconciledCommitIntent(): IntentRecord {
  const unknown = unknownSingleTargetIntent();
  const reconciled = reconcileCommit(unknown, {
    evidence: commitEvidenceFixture(),
    occurredAt: FIXTURE_INSTANTS.resolved,
  });
  assert.ok(reconciled.ok, 'unknown fixture must be reconcilable as committed');
  return reconciled.value;
}

/** Reconciles an unknown single-target intent as absent. */
export function reconciledAbsentIntent(): IntentRecord {
  const unknown = unknownSingleTargetIntent();
  const reconciled = reconcileAbsent(unknown, {
    evidence: absenceEvidenceFixture(),
    occurredAt: FIXTURE_INSTANTS.resolved,
  });
  assert.ok(reconciled.ok, 'unknown fixture must be reconcilable as absent');
  return reconciled.value;
}

/** Escalates an unknown single-target intent to human resolution. */
export function humanResolutionIntent(): IntentRecord {
  const unknown = unknownSingleTargetIntent();
  const escalated = requestHumanResolution(unknown, {
    occurredAt: FIXTURE_INSTANTS.resolved,
  });
  assert.ok(escalated.ok, 'unknown fixture must be escalatable');
  return escalated.value;
}

/** Resolves a human-escalated intent as committed. */
export function humanResolvedCommitIntent(): IntentRecord {
  const escalated = humanResolutionIntent();
  const resolved = resolveHuman(escalated, {
    resolution: resolutionCommitFixture(),
    occurredAt: FIXTURE_INSTANTS.aborted,
  });
  assert.ok(resolved.ok, 'escalated fixture must be resolvable as committed');
  return resolved.value;
}

/** Resolves a human-escalated intent by aborting it. */
export function humanResolvedAbortIntent(): IntentRecord {
  const escalated = humanResolutionIntent();
  const resolved = resolveHuman(escalated, {
    resolution: resolutionAbortFixture(),
    occurredAt: FIXTURE_INSTANTS.aborted,
  });
  assert.ok(resolved.ok, 'escalated fixture must be resolvable as aborted');
  return resolved.value;
}

/** Every state, with the fixture a conformance suite starts from. */
export const FIXTURES_BY_STATE: Readonly<Record<IntentState, () => IntentRecord>> = {
  INTENT_PREPARED: preparedSingleTargetIntent,
  DISPATCHED: dispatchedSingleTargetIntent,
  FAILED_SAFE: failedSafeIntent,
  COMMITTED: committedSingleTargetIntent,
  UNKNOWN_OUTCOME: unknownSingleTargetIntent,
  RECONCILED_COMMIT: reconciledCommitIntent,
  RECONCILED_ABSENT: reconciledAbsentIntent,
  NEEDS_HUMAN_RESOLUTION: humanResolutionIntent,
  ABORTED: humanResolvedAbortIntent,
};

export { INTENT_STATES };
