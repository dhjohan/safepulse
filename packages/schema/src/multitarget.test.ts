/**
 * Multi-target aggregation and human retry authorization.
 *
 * A partial outcome must escalate, and an authorization must never reopen,
 * re-dispatch, or fabricate an absence for the original intent.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import {
  FIXTURE_INSTANTS,
  FIXTURE_IDS,
  FIXTURE_NATURAL_KEYS,
  absenceEvidenceFixture,
  commitEvidenceFixture,
  preparedMultiTargetIntent,
  resolutionCommitFixture,
  retryAuthorizationFixture,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';
import {
  applyTargetEvidence,
  buildSupersedingIntent,
  evaluatePartialTargetOutcome,
  isRetryAuthorizedFor,
  markDispatched,
  markUnknownOutcome,
  resolveHuman,
  validateRetryAuthorization,
} from './transitions.js';
import { targetStates } from './targets.js';

function unknownMultiTargetIntent(): ReturnType<typeof preparedMultiTargetIntent> {
  const dispatched = markDispatched(preparedMultiTargetIntent(), {
    dispatchedAt: FIXTURE_INSTANTS.dispatched,
  });
  if (!dispatched.ok) {
    throw new Error('multi-target fixture must be dispatchable');
  }

  const unknown = markUnknownOutcome(dispatched.value, {
    occurredAt: FIXTURE_INSTANTS.unknown,
    cause: 'CRASH_INTERRUPTED',
    detail: null,
  });
  if (!unknown.ok) {
    throw new Error('dispatched multi-target fixture must be promotable');
  }

  return unknown.value;
}

describe('multi-target outcomes', () => {
  test('mixed committed and absent target outcomes escalate for human review', () => {
    const unknown = unknownMultiTargetIntent();
    const commitEvidence = {
      ...commitEvidenceFixture(),
      evidenceId: 'evidence-multitarget-commit-0001',
      adapter: 'git',
      upstreamResourceId: 'github.com/acme/widgets/refs/heads/nightly-2026-01-05',
    } as const;

    const committedTarget = applyTargetEvidence(unknown, {
      naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
      evidence: commitEvidence,
      occurredAt: FIXTURE_INSTANTS.later,
    });
    if (!committedTarget.ok) {
      throw new Error(`commit evidence was rejected: ${committedTarget.error.code}`);
    }
    assert.equal(committedTarget.value.state, 'UNKNOWN_OUTCOME');

    const absenceEvidence = {
      ...absenceEvidenceFixture(),
      evidenceId: 'evidence-multitarget-absence-0001',
      adapter: 'git',
      absenceClassification: 'REF_NOT_FOUND',
    } as const;

    const partial = applyTargetEvidence(committedTarget.value, {
      naturalKey: FIXTURE_NATURAL_KEYS.applyManifest,
      evidence: absenceEvidence,
      occurredAt: FIXTURE_INSTANTS.later,
    });
    if (!partial.ok) {
      throw new Error(`absence evidence was rejected: ${partial.error.code}`);
    }

    assert.equal(partial.value.state, 'NEEDS_HUMAN_RESOLUTION');
    assert.equal(partial.value.stateReason.code, 'PARTIAL_TARGET_OUTCOME');
    expect(targetStates(partial.value)).toEqual(['RECONCILED_COMMIT', 'RECONCILED_ABSENT']);

    const partialCheck = expectFailure(evaluatePartialTargetOutcome(partial.value));
    assert.equal(partialCheck.code, 'E_PARTIAL_TARGET_OUTCOME');
  });

  test('an operator can resolve a partial outcome without claiming automated absence', () => {
    const unknown = unknownMultiTargetIntent();
    const commitEvidence = {
      ...commitEvidenceFixture(),
      evidenceId: 'evidence-multitarget-commit-0002',
      adapter: 'git',
      upstreamResourceId: 'github.com/acme/widgets/refs/heads/nightly-2026-01-05',
    } as const;

    const first = applyTargetEvidence(unknown, {
      naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
      evidence: commitEvidence,
      occurredAt: FIXTURE_INSTANTS.resolved,
    });
    const committed = expectSuccess(first);

    const partial = expectSuccess(
      applyTargetEvidence(committed, {
        naturalKey: FIXTURE_NATURAL_KEYS.applyManifest,
        evidence: {
          ...absenceEvidenceFixture(),
          evidenceId: 'evidence-multitarget-absence-0002',
          adapter: 'git',
          absenceClassification: 'REF_NOT_FOUND',
        },
        occurredAt: FIXTURE_INSTANTS.aborted,
      }),
    );

    const resolution = expectSuccess(
      resolveHuman(partial, {
        resolution: resolutionCommitFixture(),
        occurredAt: FIXTURE_INSTANTS.later,
      }),
    );
    // A proven absent target keeps its outcome: the operator decision settles
    // the intent, it does not rewrite an already-verified target state.
    expect(targetStates(resolution)).toEqual(['RECONCILED_COMMIT', 'RECONCILED_ABSENT']);
    expect(resolution.resolution.map((entry) => entry.outcome)).toEqual(['RECONCILED_COMMIT']);
    assert.equal(resolution.state, 'RECONCILED_COMMIT');
    assert.equal(resolution.stateReason.code, 'HUMAN_RESOLVED');
  });
});

describe('retry authorization', () => {
  test('an authorization licenses a new intent without reopening the original', () => {
    const original = unknownSingleTargetIntent();
    const authorization = retryAuthorizationFixture(original);

    expectSuccess(validateRetryAuthorization({ authorization, originalIntent: original }));

    expect(isRetryAuthorizedFor(authorization, original, FIXTURE_NATURAL_KEYS.pullRequest)).toBe(
      true,
    );
    expect(isRetryAuthorizedFor(authorization, original, FIXTURE_NATURAL_KEYS.pushBranch)).toBe(
      false,
    );

    buildSupersedingIntent({
      authorization,
      originalIntent: original,
      intentId: FIXTURE_IDS.retryIntent,
      operation: original.operation,
      surface: original.surface,
      agent: original.agent,
      payload: original.payload,
      targets: [
        {
          targetId: 'target-pr-retry-0001',
          naturalKey: FIXTURE_NATURAL_KEYS.pullRequest,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: null,
          evidenceRefs: [],
        },
      ],
      createdAt: FIXTURE_INSTANTS.retryCreated,
    });

    const supersedingIntent = expectSuccess(
      buildSupersedingIntent({
        authorization,
        originalIntent: original,
        intentId: FIXTURE_IDS.retryIntent,
        operation: original.operation,
        surface: original.surface,
        agent: original.agent,
        payload: original.payload,
        targets: [
          {
            targetId: 'target-pr-retry-0001',
            naturalKey: FIXTURE_NATURAL_KEYS.pullRequest,
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: null,
            evidenceRefs: [],
          },
        ],
        createdAt: FIXTURE_INSTANTS.retryCreated,
      }),
    );

    assert.equal(supersedingIntent.state, 'INTENT_PREPARED');
    assert.equal(supersedingIntent.supersedesIntentId, original.intentId);
    expect(targetStates(supersedingIntent)).toEqual(['INTENT_PREPARED']);
    assert.equal(original.state, 'UNKNOWN_OUTCOME');
    assert.equal(original.supersededByIntentId, null);
    assert.equal(original.retryAuthorization, null);
  });

  test('an invalid authorization cannot approve a retry or settle the original', () => {
    const original = unknownSingleTargetIntent();
    const invalidAuthorization = {
      ...retryAuthorizationFixture(original),
      originalIntentId: 'intent-not-the-original-0001',
    };

    const invalid = validateRetryAuthorization({
      authorization: invalidAuthorization,
      originalIntent: original,
    });
    assert.equal(expectFailure(invalid).code, 'E_RETRY_NOT_AUTHORIZED');
    expect(
      isRetryAuthorizedFor(invalidAuthorization, original, FIXTURE_NATURAL_KEYS.pullRequest),
    ).toBe(false);

    const unauthorized = buildSupersedingIntent({
      authorization: retryAuthorizationFixture(original),
      originalIntent: original,
      intentId: FIXTURE_IDS.retryIntent,
      operation: original.operation,
      surface: original.surface,
      agent: original.agent,
      payload: original.payload,
      targets: [
        {
          targetId: 'target-retry-unauthorized-0001',
          naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: null,
          evidenceRefs: [],
        },
      ],
      createdAt: FIXTURE_INSTANTS.retryCreated,
    });
    assert.equal(expectFailure(unauthorized).code, 'E_RETRY_NOT_AUTHORIZED');
    assert.equal(original.state, 'UNKNOWN_OUTCOME');
    assert.equal(original.supersededByIntentId, null);
  });
});
