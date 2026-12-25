/**
 * Multi-target rules: natural-key uniqueness, target predicates, and the
 * aggregate derivation that decides an intent's state from its targets.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import {
  FIXTURE_INSTANTS,
  FIXTURE_NATURAL_KEYS,
  absenceEvidenceFixture,
  buildIntentFixture,
  commitEvidenceFixture,
  inconclusiveEvidenceFixture,
} from '../test/fixtures.js';
import {
  deriveIntentStateFromTargets,
  findTarget,
  hasTarget,
  intentEvidenceIds,
  isMultiTargetIntent,
  isSingleTargetIntent,
  replaceTarget,
  targetNaturalKeys,
  targetStates,
  targetStateForEvidence,
  type IntentStateOutcome,
} from './targets.js';
import type { DomainResult } from './errors.js';
import type { Target } from './records.js';

function firstTarget(record: { readonly targets: readonly Target[] }): Target {
  const target = record.targets[0];
  if (target === undefined) {
    throw new Error('fixture must have at least one target');
  }
  return target;
}

function expectOutcome(result: DomainResult<IntentStateOutcome>): IntentStateOutcome {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a derived outcome, received ${result.error.code}`);
}

describe('target selection', () => {
  test('finds a target by natural key', () => {
    const record = buildIntentFixture();
    const target = findTarget(record, FIXTURE_NATURAL_KEYS.pullRequest);
    assert.notEqual(target, null);
    assert.equal(target?.naturalKey, FIXTURE_NATURAL_KEYS.pullRequest);
  });

  test('reports an absent target key', () => {
    const record = buildIntentFixture();
    assert.equal(hasTarget(record, FIXTURE_NATURAL_KEYS.pushBranch), false);
  });

  test('classifies single and multi target intents', () => {
    const single = buildIntentFixture();
    assert.equal(isSingleTargetIntent(single), true);
    assert.equal(isMultiTargetIntent(single), false);
  });

  test('lists natural keys in declaration order', () => {
    const record = buildIntentFixture({
      targets: [
        {
          targetId: 'target-a-0001',
          naturalKey: FIXTURE_NATURAL_KEYS.pushBranch,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: null,
          evidenceRefs: [],
        },
        {
          targetId: 'target-b-0001',
          naturalKey: FIXTURE_NATURAL_KEYS.applyManifest,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: null,
          evidenceRefs: [],
        },
      ],
    });
    expect(targetNaturalKeys(record)).toEqual([
      FIXTURE_NATURAL_KEYS.pushBranch,
      FIXTURE_NATURAL_KEYS.applyManifest,
    ]);
    expect(targetStates(record)).toEqual(['INTENT_PREPARED', 'INTENT_PREPARED']);
    assert.equal(isMultiTargetIntent(record), true);
  });
});

describe('aggregate derivation', () => {
  test('any unknown target dominates', () => {
    const outcome = expectOutcome(
      deriveIntentStateFromTargets(['INTENT_PREPARED', 'UNKNOWN_OUTCOME', 'COMMITTED']),
    );
    assert.equal(outcome.state, 'UNKNOWN_OUTCOME');
    assert.equal(outcome.stateReason.code, 'RECONCILIATION_INCONCLUSIVE');
  });

  test('any dispatched target dominates prepared', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['INTENT_PREPARED', 'DISPATCHED']));
    assert.equal(outcome.state, 'DISPATCHED');
  });

  test('all directly committed targets derive committed', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['COMMITTED', 'COMMITTED']));
    assert.equal(outcome.state, 'COMMITTED');
  });

  test('a reconciled commit among commits derives reconciled commit', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['COMMITTED', 'RECONCILED_COMMIT']));
    assert.equal(outcome.state, 'RECONCILED_COMMIT');
  });

  test('all reconciled absent targets derive reconciled absent', () => {
    const outcome = expectOutcome(
      deriveIntentStateFromTargets(['RECONCILED_ABSENT', 'RECONCILED_ABSENT']),
    );
    assert.equal(outcome.state, 'RECONCILED_ABSENT');
  });

  test('all failed safe targets derive failed safe', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['FAILED_SAFE']));
    assert.equal(outcome.state, 'FAILED_SAFE');
  });

  test('all aborted targets derive aborted', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['ABORTED', 'ABORTED']));
    assert.equal(outcome.state, 'ABORTED');
  });

  test('a mixed committed and absent terminal outcome escalates', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['COMMITTED', 'RECONCILED_ABSENT']));
    assert.equal(outcome.state, 'NEEDS_HUMAN_RESOLUTION');
    assert.equal(outcome.stateReason.code, 'PARTIAL_TARGET_OUTCOME');
  });

  test('a committed and failed safe mixture also escalates', () => {
    const outcome = expectOutcome(deriveIntentStateFromTargets(['COMMITTED', 'FAILED_SAFE']));
    assert.equal(outcome.state, 'NEEDS_HUMAN_RESOLUTION');
  });

  test('a human resolution target dominates every other outcome', () => {
    const outcome = expectOutcome(
      deriveIntentStateFromTargets(['COMMITTED', 'NEEDS_HUMAN_RESOLUTION', 'RECONCILED_ABSENT']),
    );
    assert.equal(outcome.state, 'NEEDS_HUMAN_RESOLUTION');
    assert.equal(outcome.stateReason.code, 'HUMAN_RESOLUTION_REQUIRED');
  });

  test('an empty target list is a contract violation', () => {
    assert.equal(deriveIntentStateFromTargets([]).ok, false);
  });
});

describe('evidence to target state mapping', () => {
  test('commit evidence maps to reconciled commit', () => {
    assert.equal(targetStateForEvidence(commitEvidenceFixture()), 'RECONCILED_COMMIT');
  });

  test('absence evidence maps to reconciled absent', () => {
    assert.equal(targetStateForEvidence(absenceEvidenceFixture()), 'RECONCILED_ABSENT');
  });

  test('inconclusive evidence never maps to a settled state', () => {
    const reasons = ['RATE_LIMITED_429', 'TIMEOUT', 'SOCKET_RESET', 'RECONCILER_FAILURE'] as const;
    for (const reason of reasons) {
      assert.equal(targetStateForEvidence(inconclusiveEvidenceFixture(reason)), 'UNKNOWN_OUTCOME');
    }
  });
});

describe('immutability helpers', () => {
  test('replaceTarget returns a new record and never mutates the input', () => {
    const record = buildIntentFixture();
    const original = structuredClone(record);
    const replaced = replaceTarget(record, FIXTURE_NATURAL_KEYS.pullRequest, {
      ...firstTarget(record),
      targetState: 'DISPATCHED',
    });
    expect(record).toEqual(original);
    assert.equal(replaced.targets[0]?.targetState, 'DISPATCHED');
    assert.equal(record.targets[0]?.targetState, 'INTENT_PREPARED');
  });

  test('replaceTarget ignores an unknown natural key', () => {
    const record = buildIntentFixture();
    const replaced = replaceTarget(record, FIXTURE_NATURAL_KEYS.pushBranch, {
      ...firstTarget(record),
      targetState: 'COMMITTED',
    });
    assert.equal(replaced, record);
  });

  test('intentEvidenceIds lists attached evidence identifiers', () => {
    const record = buildIntentFixture();
    expect(intentEvidenceIds(record)).toEqual([]);
    // Evidence observed at probe time cannot outrun the record's update time:
    // the contract now rejects records whose evidence postdates their update.
    const withEvidence = buildIntentFixture({
      evidence: [commitEvidenceFixture()],
      updatedAt: FIXTURE_INSTANTS.probe,
    });
    expect(intentEvidenceIds(withEvidence)).toEqual([commitEvidenceFixture().evidenceId]);
  });
});

describe('instant fixture usage', () => {
  test('fixtures share a monotonic instant ladder', () => {
    const ladder = [
      FIXTURE_INSTANTS.created,
      FIXTURE_INSTANTS.dispatched,
      FIXTURE_INSTANTS.probe,
      FIXTURE_INSTANTS.unknown,
      FIXTURE_INSTANTS.resolved,
      FIXTURE_INSTANTS.aborted,
      FIXTURE_INSTANTS.retryCreated,
      FIXTURE_INSTANTS.later,
    ];
    const sorted = [...ladder].sort();
    expect(ladder).toEqual(sorted);
  });
});
