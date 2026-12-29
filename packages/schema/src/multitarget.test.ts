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
  dispatchedSingleTargetIntent,
  humanResolutionIntent,
  preparedMultiTargetIntent,
  reconciledAbsentIntent,
  resolutionAbortFixture,
  resolutionCommitFixture,
  retryAuthorizationFixture,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';
import {
  applyTargetEvidence,
  buildSupersedingIntent,
  evaluateIntentCollision,
  evaluatePartialTargetOutcome,
  isRetryAuthorizedFor,
  markDispatched,
  markUnknownOutcome,
  resolveHuman,
  validateRetryAuthorization,
} from './transitions.js';
import { targetNaturalKeys, targetStates } from './targets.js';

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
  test('a committed target stays blocked after an operator aborts a partial outcome', () => {
    const unknown = unknownMultiTargetIntent();
    const committed = expectSuccess(
      applyTargetEvidence(unknown, {
        naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
        evidence: {
          ...commitEvidenceFixture(),
          evidenceId: 'evidence-multitarget-commit-0003',
          adapter: 'git',
        },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    const partial = expectSuccess(
      applyTargetEvidence(committed, {
        naturalKey: FIXTURE_NATURAL_KEYS.applyManifest,
        evidence: {
          ...absenceEvidenceFixture(),
          evidenceId: 'evidence-multitarget-absence-0003',
          adapter: 'git',
          absenceClassification: 'REF_NOT_FOUND',
        },
        occurredAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    const aborted = expectSuccess(
      resolveHuman(partial, {
        resolution: resolutionAbortFixture(),
        occurredAt: FIXTURE_INSTANTS.later,
      }),
    );
    const authorization = {
      ...retryAuthorizationFixture(aborted),
      originalTargetNaturalKeys: [
        FIXTURE_NATURAL_KEYS.pushBranch,
        FIXTURE_NATURAL_KEYS.applyManifest,
      ],
      authorizedAt: FIXTURE_INSTANTS.later,
    };

    assert.equal(aborted.state, 'ABORTED');
    assert.equal(
      expectFailure(
        evaluateIntentCollision(aborted, [FIXTURE_NATURAL_KEYS.pushBranch], authorization),
      ).code,
      'E_ALREADY_COMMITTED',
    );
    assert.equal(
      expectFailure(evaluateIntentCollision(aborted, [FIXTURE_NATURAL_KEYS.applyManifest])).code,
      'E_RETRY_NOT_AUTHORIZED',
    );
    expectSuccess(
      evaluateIntentCollision(aborted, [FIXTURE_NATURAL_KEYS.applyManifest], authorization),
    );
  });

  test('an authorization licenses a new intent without reopening the original', () => {
    // A proven absence is the authorizable terminal state: the grant licenses a
    // retry of it, and the original is left byte-identical. An unknown outcome is
    // deliberately not used here - a grant can never cover it (see the fail-closed
    // test below).
    const original = reconciledAbsentIntent();
    const authorization = retryAuthorizationFixture(original);

    expectSuccess(validateRetryAuthorization({ authorization, originalIntent: original }));

    expect(isRetryAuthorizedFor(authorization, original, FIXTURE_NATURAL_KEYS.pullRequest)).toBe(
      true,
    );
    expect(isRetryAuthorizedFor(authorization, original, FIXTURE_NATURAL_KEYS.pushBranch)).toBe(
      false,
    );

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
    assert.equal(original.state, 'RECONCILED_ABSENT');
    assert.equal(original.supersededByIntentId, null);
    assert.equal(original.retryAuthorization, null);
  });

  test('an authorization can license a subset of the original targets', () => {
    // A partial outcome: one target reconciled to a proven absence (authorizable),
    // one still unknown (never authorizable). The grant licenses a retry of the
    // absent subset only; the unknown target is not a candidate and stays put.
    const partial = expectSuccess(
      applyTargetEvidence(unknownMultiTargetIntent(), {
        naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
        evidence: {
          ...absenceEvidenceFixture(),
          evidenceId: 'evidence-multitarget-absence-subset-0001',
          adapter: 'git',
          absenceClassification: 'REF_NOT_FOUND',
        },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    const authorization = {
      ...retryAuthorizationFixture(partial),
      originalTargetNaturalKeys: [
        FIXTURE_NATURAL_KEYS.pushBranch,
        FIXTURE_NATURAL_KEYS.applyManifest,
      ],
    };

    const superseding = expectSuccess(
      buildSupersedingIntent({
        authorization,
        originalIntent: partial,
        intentId: FIXTURE_IDS.retryIntent,
        operation: partial.operation,
        surface: partial.surface,
        agent: partial.agent,
        payload: partial.payload,
        targets: [
          {
            targetId: 'target-subset-retry-0001',
            naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: null,
            evidenceRefs: [],
          },
        ],
        createdAt: FIXTURE_INSTANTS.retryCreated,
      }),
    );

    expect(targetNaturalKeys(superseding)).toEqual([FIXTURE_NATURAL_KEYS.pushBranch]);
    // The still-unknown target was not retried and the partial original is intact.
    expect(targetStates(partial)).toContain('UNKNOWN_OUTCOME');
  });

  test('an authorization cannot cover an unknown-outcome or human-resolution target', () => {
    // Fail-closed collision semantics (D-1): retrying a mutation of unknown outcome
    // risks executing it twice, so even a valid grant naming the target cannot
    // license a retry. The operator must reconcile to a proven absence or commit
    // first; only then does an authorization cover the key.
    const unknown = unknownSingleTargetIntent();
    const authorization = retryAuthorizationFixture(unknown);

    // The grant is valid on its own terms...
    expectSuccess(validateRetryAuthorization({ authorization, originalIntent: unknown }));
    // ...but the collision gate refuses the unknown target however it is presented.
    assert.equal(
      expectFailure(
        evaluateIntentCollision(unknown, [FIXTURE_NATURAL_KEYS.pullRequest], authorization),
      ).code,
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );
    assert.equal(
      expectFailure(
        buildSupersedingIntent({
          authorization,
          originalIntent: unknown,
          intentId: FIXTURE_IDS.retryIntent,
          operation: unknown.operation,
          surface: unknown.surface,
          agent: unknown.agent,
          payload: unknown.payload,
          targets: [
            {
              targetId: 'target-pr-retry-0002',
              naturalKey: FIXTURE_NATURAL_KEYS.pullRequest,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: null,
              evidenceRefs: [],
            },
          ],
          createdAt: FIXTURE_INSTANTS.retryCreated,
        }),
      ).code,
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );

    // A human-resolution target is refused the same way.
    const escalated = humanResolutionIntent();
    assert.equal(
      expectFailure(
        evaluateIntentCollision(
          escalated,
          [FIXTURE_NATURAL_KEYS.pullRequest],
          retryAuthorizationFixture(escalated),
        ),
      ).code,
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );
  });

  test('a retry authorization must name the new intent', () => {
    const original = unknownSingleTargetIntent();
    const authorization = {
      ...retryAuthorizationFixture(original),
      supersedingIntentId: null,
    };
    const result = buildSupersedingIntent({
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
    assert.equal(expectFailure(result).code, 'E_RETRY_NOT_AUTHORIZED');
  });

  test('stale or in-flight retry authorization cannot bypass collision blocks', () => {
    const original = unknownSingleTargetIntent();
    const staleAuthorization = {
      ...retryAuthorizationFixture(original),
      authorizedAt: FIXTURE_INSTANTS.created,
    };
    assert.equal(
      expectFailure(
        validateRetryAuthorization({ authorization: staleAuthorization, originalIntent: original }),
      ).code,
      'E_RETRY_NOT_AUTHORIZED',
    );

    const dispatched = dispatchedSingleTargetIntent();
    const inFlightAuthorization = {
      ...retryAuthorizationFixture(dispatched),
      authorizedAt: FIXTURE_INSTANTS.later,
    };
    assert.equal(
      expectFailure(
        evaluateIntentCollision(
          dispatched,
          [FIXTURE_NATURAL_KEYS.pullRequest],
          inFlightAuthorization,
        ),
      ).code,
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );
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
