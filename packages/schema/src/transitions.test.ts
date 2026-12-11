/**
 * The state-machine conformance suite.
 *
 * Every ordered state pair is exercised through the frozen matrix, and every
 * illegal pair must return the expected error code and leave the record tables
 * untouched. Ambiguous outcomes must never resolve to success or absence.
 */

import { strict as assert } from 'node:assert';
import { beforeEach, describe, test } from 'vitest';

import {
  LEGAL_TRANSITIONS,
  INTENT_STATES,
  TERMINAL_INTENT_STATES,
  type IntentState,
} from './constants.js';
import { applyTransition, isTransitionLegal, legalTransitionsFrom } from './transitions.js';
import { FIXTURE_INSTANTS, FIXTURES_BY_STATE } from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';

const LATER_INSTANT = FIXTURE_INSTANTS.later;

const INCONCLUSIVE_REASON = { code: 'RECONCILIATION_INCONCLUSIVE', detail: null } as const;

let matrixSnapshot: string;

beforeEach(() => {
  matrixSnapshot = JSON.stringify({
    states: INTENT_STATES,
    matrix: LEGAL_TRANSITIONS,
    terminal: TERMINAL_INTENT_STATES,
  });
});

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

  test('every legal pair is accepted by the full transition path', () => {
    for (const from of INTENT_STATES) {
      for (const to of legalTransitionsFrom(from)) {
        const result = applyTransition({
          intent: FIXTURES_BY_STATE[from](),
          nextState: to,
          occurredAt: LATER_INSTANT,
          stateReason: INCONCLUSIVE_REASON,
        });
        const legalResult = expectSuccess(result);
        assert.equal(legalResult.state, to, `${from} -> ${to} should be legal`);
      }
    }
  });
});

describe('frozen tables', () => {
  test('the matrix survives every legal and illegal transition attempt', () => {
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        applyTransition({
          intent: FIXTURES_BY_STATE[from](),
          nextState: to,
          occurredAt: LATER_INSTANT,
          stateReason: INCONCLUSIVE_REASON,
        });
      }
    }
    const after = JSON.stringify({
      states: INTENT_STATES,
      matrix: LEGAL_TRANSITIONS,
      terminal: TERMINAL_INTENT_STATES,
    });
    assert.equal(after, matrixSnapshot);
  });

  test('the fixtures themselves are unmutated by repeated transitions', () => {
    const record = FIXTURES_BY_STATE.INTENT_PREPARED();
    const snapshot = JSON.stringify(record);
    applyTransition({
      intent: record,
      nextState: 'DISPATCHED',
      occurredAt: LATER_INSTANT,
      stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
      changes: { targets: record.targets },
    });
    assert.equal(JSON.stringify(record), snapshot);
  });
});

describe('illegal state pairs', () => {
  test('every ordered pair the matrix forbids is rejected', () => {
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        const legal = isTransitionLegal(from, to);
        const result = applyTransition({
          intent: FIXTURES_BY_STATE[from](),
          nextState: to,
          occurredAt: LATER_INSTANT,
          stateReason: INCONCLUSIVE_REASON,
        });
        if (!legal) {
          const illegalError = expectFailure(result);
          assert.equal(illegalError.code, 'E_INVALID_STATE_TRANSITION');
          assert.equal(illegalError.details['fromState'], from);
          assert.equal(illegalError.details['toState'], to);
          continue;
        }
        const legalResult = expectSuccess(result);
        assert.equal(legalResult.state, to, `${from} -> ${to} should be legal`);
      }
    }
  });

  test('safety-critical pairs are individually rejected', () => {
    const critical: readonly (readonly [IntentState, IntentState])[] = [
      ['DISPATCHED', 'FAILED_SAFE'],
      ['UNKNOWN_OUTCOME', 'DISPATCHED'],
      ['UNKNOWN_OUTCOME', 'COMMITTED'],
      ['NEEDS_HUMAN_RESOLUTION', 'DISPATCHED'],
      ['RECONCILED_ABSENT', 'DISPATCHED'],
    ];
    for (const [from, to] of critical) {
      const result = applyTransition({
        intent: FIXTURES_BY_STATE[from](),
        nextState: to,
        occurredAt: LATER_INSTANT,
        stateReason: INCONCLUSIVE_REASON,
      });
      assert.equal(expectFailure(result).code, 'E_INVALID_STATE_TRANSITION');
    }
  });

  test('every terminal state rejects every successor', () => {
    for (const terminal of TERMINAL_INTENT_STATES) {
      for (const to of INTENT_STATES) {
        const result = applyTransition({
          intent: FIXTURES_BY_STATE[terminal](),
          nextState: to,
          occurredAt: LATER_INSTANT,
          stateReason: INCONCLUSIVE_REASON,
        });
        assert.equal(expectFailure(result).code, 'E_INVALID_STATE_TRANSITION');
      }
    }
  });

  test('a backwards transition timestamp is rejected', () => {
    const record = FIXTURES_BY_STATE.DISPATCHED();
    const backwards = applyTransition({
      intent: record,
      nextState: 'COMMITTED',
      occurredAt: '2020-01-01T00:00:00Z',
      stateReason: { code: 'DISPATCH_SUCCEEDED', detail: null },
    });
    assert.equal(expectFailure(backwards).code, 'E_SCHEMA_VALIDATION');
  });

  test('an equal transition timestamp is accepted', () => {
    const record = FIXTURES_BY_STATE.DISPATCHED();
    const result = applyTransition({
      intent: record,
      nextState: 'COMMITTED',
      occurredAt: record.updatedAt,
      stateReason: { code: 'DISPATCH_SUCCEEDED', detail: null },
    });
    assert.equal(result.ok, true);
  });
});
