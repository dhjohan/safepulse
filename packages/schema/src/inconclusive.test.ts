/**
 * Inconclusive probe conformance.
 *
 * A probe that cannot establish the outcome must never be reported as proof of
 * absence or of success. It either leaves the intent unknown or escalates it.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import {
  FIXTURE_INSTANTS,
  inconclusiveEvidenceFixture,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import { expectFailure, expectSuccess } from '../test/results.js';
import { INCONCLUSIVE_REASONS, type InconclusiveReason } from './constants.js';
import {
  escalateInconclusiveProbe,
  recordInconclusiveProbe,
  reconcileAbsent,
  reconcileCommit,
} from './transitions.js';
import { InconclusiveEvidenceSchema, parseIntentRecord } from './records.js';

function isInconclusiveEvidence(value: unknown): boolean {
  return InconclusiveEvidenceSchema.safeParse(value).success;
}

describe('inconclusive evidence', () => {
  test('every documented inconclusive reason is representable', () => {
    for (const reason of INCONCLUSIVE_REASONS) {
      assert.equal(
        isInconclusiveEvidence(inconclusiveEvidenceFixture(reason)),
        true,
        `reason ${reason} must be representable`,
      );
    }
  });

  test('an inconclusive probe keeps the intent unknown', () => {
    const result = expectSuccess(
      recordInconclusiveProbe(unknownSingleTargetIntent(), {
        evidence: inconclusiveEvidenceFixture('TIMEOUT'),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(result.state, 'UNKNOWN_OUTCOME');
    assert.equal(result.stateReason.code, 'RECONCILIATION_INCONCLUSIVE');
    assert.equal(result.evidence.length, 1);
    expect(result.targets.map((target) => target.targetState)).toEqual(['UNKNOWN_OUTCOME']);
  });

  test('an inconclusive probe never settles the intent', () => {
    const unknown = unknownSingleTargetIntent();
    for (const reason of INCONCLUSIVE_REASONS) {
      const result = recordInconclusiveProbe(unknown, {
        evidence: inconclusiveEvidenceFixture(reason),
        occurredAt: FIXTURE_INSTANTS.resolved,
      });
      if (result.ok) {
        assert.notEqual(result.value.state, 'COMMITTED');
        assert.notEqual(result.value.state, 'RECONCILED_ABSENT');
        assert.notEqual(result.value.state, 'RECONCILED_COMMIT');
        assert.notEqual(result.value.state, 'ABORTED');
      }
    }
  });

  test('an inconclusive escalation moves to human resolution', () => {
    const result = expectSuccess(
      escalateInconclusiveProbe(unknownSingleTargetIntent(), {
        evidence: inconclusiveEvidenceFixture('UNAUTHORIZED_OR_FORBIDDEN'),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(result.state, 'NEEDS_HUMAN_RESOLUTION');
    assert.equal(result.stateReason.code, 'RECONCILIATION_INCONCLUSIVE');
    expect(result.targets.map((target) => target.targetState)).toEqual(['NEEDS_HUMAN_RESOLUTION']);
  });

  test('inconclusive evidence cannot commit an intent', () => {
    const error = expectFailure(
      reconcileCommit(unknownSingleTargetIntent(), {
        evidence: inconclusiveEvidenceFixture('TIMEOUT'),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(error.code, 'E_SCHEMA_VALIDATION');
  });

  test('inconclusive evidence cannot prove absence', () => {
    const error = expectFailure(
      reconcileAbsent(unknownSingleTargetIntent(), {
        evidence: inconclusiveEvidenceFixture('TIMEOUT'),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    assert.equal(error.code, 'E_SCHEMA_VALIDATION');
  });

  test('a repeated probe appends evidence without replaying an identifier', () => {
    const first = expectSuccess(
      recordInconclusiveProbe(unknownSingleTargetIntent(), {
        evidence: inconclusiveEvidenceFixture('TIMEOUT'),
        occurredAt: FIXTURE_INSTANTS.resolved,
      }),
    );
    const second = expectSuccess(
      recordInconclusiveProbe(first, {
        evidence: {
          ...inconclusiveEvidenceFixture('TIMEOUT'),
          evidenceId: 'evidence-inconclusive-0002',
        },
        occurredAt: FIXTURE_INSTANTS.aborted,
      }),
    );
    assert.equal(second.evidence.length, 2);
    expectFailure(
      recordInconclusiveProbe(second, {
        evidence: {
          ...inconclusiveEvidenceFixture('TIMEOUT'),
          evidenceId: 'evidence-inconclusive-0003',
        },
        occurredAt: FIXTURE_INSTANTS.probe,
      }),
    );
  });

  test('a status code is only representable for reasons that carry a response', () => {
    assert.equal(
      isInconclusiveEvidence(inconclusiveEvidenceFixture('RATE_LIMITED_429', 429)),
      true,
    );
    const withoutStatus: readonly InconclusiveReason[] = [
      'TIMEOUT',
      'SOCKET_RESET',
      'STALE_RESPONSE',
      'MISSING_REQUIRED_ANCHOR',
      'RECONCILER_FAILURE',
    ];
    for (const reason of withoutStatus) {
      assert.equal(
        isInconclusiveEvidence(inconclusiveEvidenceFixture(reason, 429)),
        false,
        `${reason} carries no upstream status`,
      );
    }
  });

  test('an upstream status code stays bounded and numeric', () => {
    for (const value of [100, 429, 599]) {
      const evidence = { ...inconclusiveEvidenceFixture('UNAUTHORIZED_OR_FORBIDDEN', value) };
      assert.equal(isInconclusiveEvidence(evidence), true);
    }
    for (const value of [99, 600, '429']) {
      const evidence = {
        ...inconclusiveEvidenceFixture('UNAUTHORIZED_OR_FORBIDDEN'),
        upstreamStatus: value,
      };
      assert.equal(isInconclusiveEvidence(evidence), false);
    }
  });

  test('inconclusive evidence keeps no raw response body', () => {
    const evidence = {
      ...inconclusiveEvidenceFixture('RATE_LIMITED_429', 429),
      body: 'rate limit exceeded for user',
    };
    assert.equal(
      parseIntentRecord({ ...unknownSingleTargetIntent(), evidence: [evidence] }).ok,
      false,
    );
  });
});

describe('safety summary', () => {
  test('the documented safety-critical rejections all fail closed', () => {
    const unknown = unknownSingleTargetIntent();
    for (const reason of INCONCLUSIVE_REASONS) {
      const result = escalateInconclusiveProbe(unknown, {
        evidence: inconclusiveEvidenceFixture(reason),
        occurredAt: FIXTURE_INSTANTS.resolved,
      });
      if (result.ok) {
        assert.equal(result.value.state, 'NEEDS_HUMAN_RESOLUTION');
      }
    }
  });
});
