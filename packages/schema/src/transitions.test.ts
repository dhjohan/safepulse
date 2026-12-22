/**
 * The state-machine conformance suite.
 *
 * Matrix legality is necessary but never sufficient: every legal pair is
 * exercised through its semantic operation with dispatch metadata, evidence,
 * or operator resolution as appropriate. No generic outcome-setting API is
 * exposed by the package.
 */

import { strict as assert } from 'node:assert';
import { beforeEach, describe, test } from 'vitest';

import {
  LEGAL_TRANSITIONS,
  INTENT_STATES,
  TERMINAL_INTENT_STATES,
  type IntentState,
} from './constants.js';
import type { DomainResult } from './errors.js';
import type { IntentRecord } from './records.js';
import {
  commitDispatchedIntent,
  isTransitionLegal,
  legalTransitionsFrom,
  markDispatched,
  markFailedSafe,
  markUnknownOutcome,
  recoverFromCrash,
  reconcileAbsent,
  reconcileCommit,
  requestHumanResolution,
  resolveHuman,
} from './transitions.js';
import {
  FIXTURE_INSTANTS,
  FIXTURES_BY_STATE,
  absenceEvidenceFixture,
  commitEvidenceFixture,
  dispatchedSingleTargetIntent,
  humanResolutionIntent,
  preparedSingleTargetIntent,
  reconciledAbsentIntent,
  resolutionAbortFixture,
  resolutionCommitFixture,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';

const LATER_INSTANT = FIXTURE_INSTANTS.later;

let matrixSnapshot: string;

beforeEach(() => {
  matrixSnapshot = JSON.stringify({
    states: INTENT_STATES,
    matrix: LEGAL_TRANSITIONS,
    terminal: TERMINAL_INTENT_STATES,
  });
});

function executeLegalTransition(from: IntentState, to: IntentState): DomainResult<IntentRecord> {
  const pair = `${from}->${to}`;
  switch (pair) {
    case 'INTENT_PREPARED->DISPATCHED':
      return markDispatched(preparedSingleTargetIntent(), { dispatchedAt: LATER_INSTANT });
    case 'INTENT_PREPARED->FAILED_SAFE':
      return markFailedSafe(preparedSingleTargetIntent(), { occurredAt: LATER_INSTANT });
    case 'INTENT_PREPARED->UNKNOWN_OUTCOME':
      return recoverFromCrash(preparedSingleTargetIntent(), {
        occurredAt: LATER_INSTANT,
        cause: 'CRASH_INTERRUPTED',
      });
    case 'DISPATCHED->COMMITTED':
      return commitDispatchedIntent(dispatchedSingleTargetIntent(), {
        occurredAt: LATER_INSTANT,
      });
    case 'DISPATCHED->UNKNOWN_OUTCOME':
      return markUnknownOutcome(dispatchedSingleTargetIntent(), {
        occurredAt: LATER_INSTANT,
        cause: 'COMMAND_FAILED_NONZERO',
      });
    case 'UNKNOWN_OUTCOME->RECONCILED_COMMIT':
      return reconcileCommit(unknownSingleTargetIntent(), {
        evidence: commitEvidenceFixture(),
        occurredAt: LATER_INSTANT,
      });
    case 'UNKNOWN_OUTCOME->RECONCILED_ABSENT':
      return reconcileAbsent(unknownSingleTargetIntent(), {
        evidence: absenceEvidenceFixture(),
        occurredAt: LATER_INSTANT,
      });
    case 'UNKNOWN_OUTCOME->NEEDS_HUMAN_RESOLUTION':
      return requestHumanResolution(unknownSingleTargetIntent(), {
        occurredAt: LATER_INSTANT,
      });
    case 'NEEDS_HUMAN_RESOLUTION->RECONCILED_COMMIT':
      return resolveHuman(humanResolutionIntent(), {
        resolution: resolutionCommitFixture(),
        occurredAt: LATER_INSTANT,
      });
    case 'NEEDS_HUMAN_RESOLUTION->ABORTED':
      return resolveHuman(humanResolutionIntent(), {
        resolution: resolutionAbortFixture(),
        occurredAt: LATER_INSTANT,
      });
    default:
      throw new Error(`no semantic conformance operation registered for ${pair}`);
  }
}

describe('transition matrix', () => {
  test('declares every legal successor exactly once', () => {
    for (const from of INTENT_STATES) {
      const successors = legalTransitionsFrom(from);
      assert.equal(new Set(successors).size, successors.length);
      for (const to of successors) {
        assert.equal(isTransitionLegal(from, to), true);
      }
    }
  });

  test('terminal states have no successors', () => {
    for (const terminal of TERMINAL_INTENT_STATES) {
      assert.deepEqual(legalTransitionsFrom(terminal), []);
    }
  });

  test('every legal pair succeeds only through its semantic operation', () => {
    for (const from of INTENT_STATES) {
      for (const to of legalTransitionsFrom(from)) {
        const result = executeLegalTransition(from, to);
        const legalResult = expectSuccess(result);
        assert.equal(legalResult.state, to, `${from} -> ${to} should be legal`);
      }
    }
  });

  test('human escalation moves unresolved targets into the same aggregate state', () => {
    const escalated = expectSuccess(
      requestHumanResolution(unknownSingleTargetIntent(), { occurredAt: LATER_INSTANT }),
    );
    assert.equal(escalated.state, 'NEEDS_HUMAN_RESOLUTION');
    assert.deepEqual(
      escalated.targets.map((target) => target.targetState),
      ['NEEDS_HUMAN_RESOLUTION'],
    );
  });

  test('an operator justification longer than the reason detail bound still resolves', () => {
    const escalated = expectSuccess(
      requestHumanResolution(unknownSingleTargetIntent(), { occurredAt: LATER_INSTANT }),
    );
    const resolved = expectSuccess(
      resolveHuman(escalated, {
        resolution: {
          ...resolutionAbortFixture(),
          justification: 'x'.repeat(500),
        },
        occurredAt: LATER_INSTANT,
      }),
    );
    assert.equal(resolved.resolution.at(-1)?.justification?.length, 500);
    assert.equal(resolved.stateReason.detail, null);
  });
});

describe('frozen tables', () => {
  test('the matrix survives every legal and illegal pair evaluation', () => {
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        isTransitionLegal(from, to);
      }
    }
    const after = JSON.stringify({
      states: INTENT_STATES,
      matrix: LEGAL_TRANSITIONS,
      terminal: TERMINAL_INTENT_STATES,
    });
    assert.equal(after, matrixSnapshot);
  });

  test('semantic transitions do not mutate their input records', () => {
    const record = preparedSingleTargetIntent();
    const snapshot = JSON.stringify(record);
    expectSuccess(markDispatched(record, { dispatchedAt: LATER_INSTANT }));
    assert.equal(JSON.stringify(record), snapshot);
  });
});

describe('illegal state pairs', () => {
  test('every ordered pair the matrix forbids is rejected', () => {
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        assert.equal(
          isTransitionLegal(from, to),
          legalTransitionsFrom(from).includes(to),
          `${from} -> ${to} must match the frozen matrix`,
        );
      }
    }
  });

  test('safety-critical pairs are rejected by semantic operations', () => {
    const rejected = [
      markFailedSafe(dispatchedSingleTargetIntent(), { occurredAt: LATER_INSTANT }),
      markDispatched(unknownSingleTargetIntent(), { dispatchedAt: LATER_INSTANT }),
      commitDispatchedIntent(unknownSingleTargetIntent(), { occurredAt: LATER_INSTANT }),
      markDispatched(FIXTURES_BY_STATE.NEEDS_HUMAN_RESOLUTION(), {
        dispatchedAt: LATER_INSTANT,
      }),
      markDispatched(reconciledAbsentIntent(), { dispatchedAt: LATER_INSTANT }),
    ];
    for (const result of rejected) {
      assert.equal(expectFailure(result).code, 'E_INVALID_STATE_TRANSITION');
    }
  });

  test('every terminal state rejects every successor in the matrix', () => {
    for (const terminal of TERMINAL_INTENT_STATES) {
      for (const to of INTENT_STATES) {
        assert.equal(isTransitionLegal(terminal, to), false);
      }
    }
  });

  test('a backwards transition timestamp is rejected', () => {
    const backwards = commitDispatchedIntent(dispatchedSingleTargetIntent(), {
      occurredAt: '2020-01-01T00:00:00Z',
    });
    assert.equal(expectFailure(backwards).code, 'E_SCHEMA_VALIDATION');
  });

  test('an equal transition timestamp is accepted', () => {
    const record = dispatchedSingleTargetIntent();
    const result = commitDispatchedIntent(record, { occurredAt: record.updatedAt });
    assert.equal(result.ok, true);
  });
});
