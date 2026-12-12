/**
 * Lifecycle, crash recovery, cancellation, policy denial, and reconciliation
 * behaviour. These are the safety-critical cases: an ambiguous outcome must
 * never collapse into success or into an unproven absence.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import {
  FIXTURE_INSTANTS,
  absenceEvidenceFixture,
  buildIntentFixture,
  commitEvidenceFixture,
  dispatchedSingleTargetIntent,
  humanResolvedAbortIntent,
  preparedSingleTargetIntent,
  reconciledCommitIntent,
  reconciledAbsentIntent,
  retryAuthorizationFixture,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';
import {
  cancelInFlight,
  commitDispatchedIntent,
  evaluateIntentCollision,
  markDispatched,
  markFailedSafe,
  markUnknownOutcome,
  recoverFromCrash,
  reconcileAbsent,
  reconcileCommit,
} from './transitions.js';
import { AbsenceEvidenceSchema, parseIntentRecord } from './records.js';

describe('dispatch lifecycle', () => {
  test('a prepared intent dispatches and records the dispatch instant', () => {
    const result = expectSuccess(
      markDispatched(preparedSingleTargetIntent(), {
        dispatchedAt: FIXTURE_INSTANTS.dispatched,
      }),
    );
    assert.equal(result.state, 'DISPATCHED');
    assert.equal(result.dispatch?.dispatchedAt, FIXTURE_INSTANTS.dispatched);
    expect(result.targets.map((target) => target.targetState)).toEqual(['DISPATCHED']);
  });

  test('a dispatched intent commits directly against a successful response', () => {
    const result = expectSuccess(
      commitDispatchedIntent(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.probe,
      }),
    );
    assert.equal(result.state, 'COMMITTED');
  });

  test('a pre-dispatch policy denial fails safe and never dispatches', () => {
    const result = expectSuccess(
      markFailedSafe(preparedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.dispatched,
        detail: null,
      }),
    );
    assert.equal(result.state, 'FAILED_SAFE');
    assert.equal(result.dispatch, null);
    expect(result.targets.map((target) => target.targetState)).toEqual(['FAILED_SAFE']);
  });

  test('a post-dispatch nonzero command failure becomes unknown', () => {
    const result = expectSuccess(
      markUnknownOutcome(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.unknown,
        cause: 'COMMAND_FAILED_NONZERO',
        detail: null,
      }),
    );
    assert.equal(result.state, 'UNKNOWN_OUTCOME');
    assert.equal(result.dispatch?.dispatchedAt, FIXTURE_INSTANTS.dispatched);
    expect(result.targets.map((target) => target.targetState)).toEqual(['UNKNOWN_OUTCOME']);
  });
});

describe('crash recovery', () => {
  test('an interrupted prepared intent promotes to unknown, not unsent', () => {
    const result = expectSuccess(
      recoverFromCrash(buildIntentFixture(), {
        occurredAt: FIXTURE_INSTANTS.unknown,
        cause: 'CRASH_INTERRUPTED',
        detail: null,
      }),
    );
    assert.equal(result.state, 'UNKNOWN_OUTCOME');
    assert.equal(result.stateReason.code, 'CRASH_INTERRUPTED');
  });

  test('an interrupted dispatch promotes to unknown, not unsent', () => {
    const result = expectSuccess(
      recoverFromCrash(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.unknown,
        cause: 'CRASH_INTERRUPTED',
        detail: null,
      }),
    );
    assert.equal(result.state, 'UNKNOWN_OUTCOME');
  });

  test('recovery never invents a success or an absence', () => {
    const record = expectSuccess(
      recoverFromCrash(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.unknown,
        cause: 'CRASH_INTERRUPTED',
        detail: null,
      }),
    );
    assert.equal(record.state, 'UNKNOWN_OUTCOME');
    assert.notEqual(record.state, 'COMMITTED');
    assert.notEqual(record.state, 'RECONCILED_ABSENT');
    assert.notEqual(record.state, 'FAILED_SAFE');
    assert.equal(record.dispatch?.dispatchedAt, FIXTURE_INSTANTS.dispatched);
  });

  test('a terminal intent is never reopened by recovery', () => {
    const committed = expectSuccess(
      commitDispatchedIntent(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.probe,
      }),
    );
    const error = expectFailure(
      recoverFromCrash(committed, {
        occurredAt: FIXTURE_INSTANTS.later,
        cause: 'CRASH_INTERRUPTED',
        detail: null,
      }),
    );
    assert.equal(error.code, 'E_INVALID_STATE_TRANSITION');
  });
});

describe('cancellation', () => {
  test('cancelling an in-flight dispatch yields unknown, never aborted', () => {
    const result = expectSuccess(
      cancelInFlight(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.unknown,
        cause: 'CANCELLED_IN_FLIGHT',
        detail: null,
      }),
    );
    assert.equal(result.state, 'UNKNOWN_OUTCOME');
    assert.notEqual(result.state, 'ABORTED');
    assert.equal(result.stateReason.code, 'CANCELLED_IN_FLIGHT');
  });

  test('cancellation is refused once the intent is already terminal', () => {
    const committed = expectSuccess(
      commitDispatchedIntent(dispatchedSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.probe,
      }),
    );
    expectFailure(
      cancelInFlight(committed, {
        occurredAt: FIXTURE_INSTANTS.later,
        cause: 'CANCELLED_IN_FLIGHT',
        detail: null,
      }),
    );
  });

  test('cancellation after reconciliation is refused', () => {
    expectFailure(
      cancelInFlight(reconciledCommitIntent(), {
        occurredAt: FIXTURE_INSTANTS.aborted,
        cause: 'CANCELLED_IN_FLIGHT',
        detail: null,
      }),
    );
  });
});

describe('direct commit and dispatch rejections', () => {
  test('an unknown intent cannot jump straight to committed', () => {
    const error = expectFailure(
      commitDispatchedIntent(unknownSingleTargetIntent(), {
        occurredAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    assert.equal(error.code, 'E_INVALID_STATE_TRANSITION');
  });

  test('an unknown intent is never re-dispatched', () => {
    const error = expectFailure(
      markDispatched(unknownSingleTargetIntent(), {
        dispatchedAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    assert.equal(error.code, 'E_INVALID_STATE_TRANSITION');
  });

  test('abortion alone does not authorize a colliding retry', () => {
    const aborted = humanResolvedAbortIntent();
    const key = aborted.targets[0]?.naturalKey;
    assert.ok(key !== undefined);

    const blocked = expectFailure(evaluateIntentCollision(aborted, [key]));
    assert.equal(blocked.code, 'E_RETRY_NOT_AUTHORIZED');

    const authorization = {
      ...retryAuthorizationFixture(aborted),
      authorizedAt: FIXTURE_INSTANTS.retryCreated,
    };
    const authorized = evaluateIntentCollision(aborted, [key], authorization);
    expectSuccess(authorized);
  });
});

describe('verification evidence', () => {
  test('commit evidence reconciles an unknown intent as committed', () => {
    const result = expectSuccess(
      reconcileCommit(unknownSingleTargetIntent(), {
        evidence: commitEvidenceFixture(),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(result.state, 'RECONCILED_COMMIT');
    assert.equal(result.stateReason.code, 'RECONCILED_COMMIT_OBSERVED');
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0]?.evidenceId, commitEvidenceFixture().evidenceId);
  });

  test('absence evidence reconciles an unknown intent as absent', () => {
    const result = expectSuccess(
      reconcileAbsent(unknownSingleTargetIntent(), {
        evidence: absenceEvidenceFixture(),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(result.state, 'RECONCILED_ABSENT');
    assert.equal(result.stateReason.code, 'RECONCILED_ABSENT_OBSERVED');
  });

  test('absent evidence must be an absence classification, not a guess', () => {
    const guessed = {
      ...absenceEvidenceFixture(),
      absenceClassification: 'PROBABLY_GONE',
    };
    expectFailure(parseIntentRecord(guessed));
    // The record-level rejection alone is not enough: the evidence contract
    // itself must refuse a classification that is not in the frozen vocabulary,
    // otherwise any object could be smuggled in as proven absence.
    assert.equal(AbsenceEvidenceSchema.safeParse(guessed).success, false);
  });

  test('commit evidence without a matching target anchor is rejected', () => {
    const unknown = unknownSingleTargetIntent();
    const missing = expectFailure(
      reconcileCommit(unknown, {
        evidence: { ...commitEvidenceFixture(), anchorRef: null },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(missing.code, 'E_SCHEMA_VALIDATION');

    const mismatched = expectFailure(
      reconcileCommit(unknown, {
        evidence: { ...commitEvidenceFixture(), anchorRef: 'anchor-unrelated-0001' },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(mismatched.code, 'E_SCHEMA_VALIDATION');

    const target = unknown.targets[0];
    assert.ok(target !== undefined);
    const withoutTargetAnchor = {
      ...unknown,
      targets: [{ ...target, anchorRef: null }],
    };
    const missingTargetAnchor = expectFailure(
      reconcileCommit(withoutTargetAnchor, {
        evidence: commitEvidenceFixture(),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(missingTargetAnchor.code, 'E_SCHEMA_VALIDATION');
  });

  test('evidence from a different adapter is rejected', () => {
    expectFailure(
      reconcileCommit(unknownSingleTargetIntent(), {
        evidence: { ...commitEvidenceFixture(), adapter: 'kubernetes' },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
  });

  test('evidence observed before dispatch cannot prove absence', () => {
    const error = expectFailure(
      reconcileAbsent(unknownSingleTargetIntent(), {
        evidence: {
          ...absenceEvidenceFixture(),
          probedAt: '2026-01-05T09:00:01Z',
        },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(error.code, 'E_SCHEMA_VALIDATION');
  });

  test('evidence observed after the transition it supports is rejected', () => {
    const error = expectFailure(
      reconcileCommit(unknownSingleTargetIntent(), {
        evidence: { ...commitEvidenceFixture(), observedAt: FIXTURE_INSTANTS.later },
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(error.code, 'E_SCHEMA_VALIDATION');
  });

  test('reconciliation is refused for an intent that is not unknown', () => {
    const error = expectFailure(
      reconcileCommit(reconciledAbsentIntent(), {
        evidence: commitEvidenceFixture(),
        occurredAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    assert.equal(error.code, 'E_RECONCILIATION_REQUIRED');
  });
});
