/**
 * Conformance tests for the intent record contract.
 *
 * The suite is deterministic: every input is a fixed literal, so a failure names
 * the exact field that was rejected rather than a random value.
 */

import { strict as assert } from 'node:assert';
import { describe, expect, test } from 'vitest';

import {
  FIXTURE_DIGESTS,
  FIXTURE_INSTANTS,
  FIXTURE_NATURAL_KEYS,
  FIXTURES_BY_STATE,
  INTENT_STATES,
  buildIntentFixture,
  committedSingleTargetIntent,
  reconciledCommitIntent,
  preparedSingleTargetIntent,
  unknownSingleTargetIntent,
} from '../test/fixtures.js';
import type { DomainResult } from '../src/errors.js';
import { expectFailure, expectFailureCode } from '../test/results.js';
import {
  IntentRecordSchema,
  isIntentRecord,
  parseIntentRecord,
  scanForForbiddenFields,
} from './records.js';

describe('intent record validation', () => {
  test('accepts a lawful single-target record in every state', () => {
    for (const state of INTENT_STATES) {
      const record = FIXTURES_BY_STATE[state]();
      assert.equal(record.state, state);
      assert.equal(isIntentRecord(record), true);
    }
  });

  test('rejects a record whose version is not schema version 1', () => {
    expectFailureCode(
      parseIntentRecord({ ...preparedSingleTargetIntent(), version: 2 }),
      'E_SCHEMA_VALIDATION',
    );
  });

  test('accepts a record with no payload digest attachment', () => {
    const record = buildIntentFixture({
      payload: { storage: 'none', sha256: FIXTURE_DIGESTS.intent },
    });
    assert.equal(record.payload.storage, 'none');
  });

  test('rejects a payload with an unredacted storage policy', () => {
    expectFailure(
      parseIntentRecord({
        ...preparedSingleTargetIntent(),
        payload: { storage: 'plaintext', sha256: FIXTURE_DIGESTS.intent },
      }),
    );
  });

  test('rejects raw argv, environment, and header fields', () => {
    const forbidden = [
      'argv',
      'env',
      'headers',
      'cookie',
      'authorization',
      'body',
      'response',
      'connectionString',
      'stdout',
      'metadata',
      'tags',
      'labels',
    ];
    for (const field of forbidden) {
      expectFailureCode(
        parseIntentRecord({ ...preparedSingleTargetIntent(), [field]: 'secret-material' }),
        'E_SCHEMA_VALIDATION',
        `field ${field} must be rejected`,
      );
    }
  });

  test('rejects untracked top-level fields', () => {
    expectFailure(parseIntentRecord({ ...preparedSingleTargetIntent(), surprise: true }));
  });

  test('rejects an aggregate outcome unsupported by target states', () => {
    const unknown = unknownSingleTargetIntent();
    const error = expectFailure(
      parseIntentRecord({
        ...unknown,
        state: 'RECONCILED_ABSENT',
        stateReason: { code: 'RECONCILED_ABSENT_OBSERVED', detail: null },
      }),
    );
    expect(Object.keys(error.details)).toContain('$.state');
  });

  test('rejects reconciliation evidence that predates dispatch', () => {
    const unknown = unknownSingleTargetIntent();
    const error = expectFailure(
      parseIntentRecord({
        ...unknown,
        evidence: [
          {
            evidenceId: 'evidence-stale-0001',
            kind: 'absence',
            adapter: 'github',
            probedAt: '2026-01-05T09:00:01Z',
            absenceClassification: 'NOT_FOUND',
            evidenceDigest: FIXTURE_DIGESTS.absence,
            anchorRef: 'anchor-preflight-0001',
          },
        ],
      }),
    );
    expect(Object.keys(error.details)).toContain('$.evidence.0');
  });

  test('rejects reconciliation evidence dated after the record update', () => {
    const unknown = unknownSingleTargetIntent();
    // updatedAt is FIXTURE_INSTANTS.unknown (2026-01-05T09:00:30Z); evidence dated
    // after it can never have been attached by a transition, which clamps every
    // transition's updatedAt to its own occurredAt.
    const error = expectFailure(
      parseIntentRecord({
        ...unknown,
        evidence: [
          {
            evidenceId: 'evidence-future-0001',
            kind: 'absence',
            adapter: 'github',
            probedAt: '2026-01-05T09:01:30Z',
            absenceClassification: 'NOT_FOUND',
            evidenceDigest: FIXTURE_DIGESTS.absence,
            anchorRef: 'anchor-preflight-0001',
          },
        ],
      }),
    );
    expect(Object.keys(error.details)).toContain('$.evidence.0');
  });
});

describe('identifier and natural-key bounds', () => {
  test('rejects an identifier shorter than the minimum', () => {
    expectFailure(parseIntentRecord({ ...preparedSingleTargetIntent(), intentId: 'short' }));
  });

  test('rejects an identifier longer than the maximum', () => {
    expectFailure(
      parseIntentRecord({ ...preparedSingleTargetIntent(), intentId: `x${'a'.repeat(64)}` }),
    );
  });

  test('rejects a natural key with a traversal sequence', () => {
    const record = preparedSingleTargetIntent();
    const target = record.targets[0];
    assert.ok(target !== undefined);
    expectFailure(
      parseIntentRecord({
        ...record,
        targets: [{ ...target, naturalKey: 'github:acme/../widgets:pull-request' }],
      }),
    );
  });

  test('rejects a target count above the contract bound', () => {
    const targets = Array.from({ length: 33 }, (_unused, index) => ({
      targetId: `target-${String(index).padStart(4, '0')}`,
      naturalKey: `github:acme/widgets:pull-request-${String(index).padStart(4, '0')}`,
      targetState: 'INTENT_PREPARED',
      payloadSha256: null,
      anchorRef: null,
      evidenceRefs: [],
    }));
    expectFailure(parseIntentRecord({ ...preparedSingleTargetIntent(), targets }));
  });
});

describe('timestamp rules', () => {
  test('requires UTC RFC 3339 timestamps', () => {
    const rejected = [
      '2026-01-05T09:00:00',
      '2026-01-05T09:00:00+01:00',
      '2026-01-05 09:00:00Z',
      '2026-13-05T09:00:00Z',
      '2026-01-32T09:00:00Z',
      '2026-02-29T09:00:00Z',
    ];
    for (const value of rejected) {
      expectFailure(
        parseIntentRecord({
          ...preparedSingleTargetIntent(),
          createdAt: value,
          updatedAt: value,
        }),
      );
    }
  });

  test('accepts a leap day in a leap year', () => {
    const parsed = parseIntentRecord({
      ...preparedSingleTargetIntent(),
      createdAt: '2024-02-29T23:59:59Z',
      updatedAt: '2024-02-29T23:59:59Z',
    });
    expectSuccessFixture(parsed);
  });

  test('rejects updatedAt preceding createdAt', () => {
    const error = expectFailure(
      parseIntentRecord({
        ...preparedSingleTargetIntent(),
        createdAt: FIXTURE_INSTANTS.created,
        updatedAt: FIXTURE_INSTANTS.stale,
      }),
    );
    expect(Object.keys(error.details)).toContain('$.updatedAt');
    expect(error.details['$.updatedAt']).toBe('custom');
  });
});

describe('referential integrity', () => {
  test('rejects a target evidence reference that does not resolve', () => {
    const record = committedSingleTargetIntent();
    const target = record.targets[0];
    assert.ok(target !== undefined);
    expectFailure(
      parseIntentRecord({
        ...record,
        targets: [{ ...target, evidenceRefs: ['evidence-does-not-exist'] }],
      }),
    );
  });

  test('rejects duplicate natural keys within one intent', () => {
    const record = preparedSingleTargetIntent();
    const target = record.targets[0];
    assert.ok(target !== undefined);
    expectFailure(
      parseIntentRecord({
        ...record,
        targets: [target, { ...target, targetId: 'target-pr-0002' }],
      }),
    );
  });

  test('rejects duplicate target identifiers', () => {
    const record = preparedSingleTargetIntent();
    const target = record.targets[0];
    assert.ok(target !== undefined);
    expectFailure(
      parseIntentRecord({
        ...record,
        targets: [target, { ...target, naturalKey: `${FIXTURE_NATURAL_KEYS.pullRequest}-two` }],
      }),
    );
  });

  test('rejects duplicate evidence identifiers', () => {
    const committed = reconciledCommitIntent();
    const evidence = committed.evidence[0];
    assert.ok(evidence !== undefined);
    expectFailure(parseIntentRecord({ ...committed, evidence: [evidence, evidence] }));
  });
});

describe('forbidden field scanning', () => {
  test('finds a forbidden key at any depth', () => {
    const scan = scanForForbiddenFields({ a: { b: [{ Authorization: 'x' }] } });
    assert.equal(scan.key, 'Authorization');
  });

  test('reports a clean input with no findings', () => {
    const scan = scanForForbiddenFields({ list: Array.from({ length: 40 }, () => ({ good: 1 })) });
    assert.equal(scan.key, null);
    assert.equal(scan.exceededDepth, false);
  });

  test('keeps scanning array entries after the old collection bound', () => {
    const entries: Record<string, string>[] = Array.from({ length: 40 }, () => ({
      good: 'value',
    }));
    entries[39] = { password: 'secret' };
    const scan = scanForForbiddenFields({ list: entries });
    assert.equal(scan.key, 'password');
  });

  test('reports excessive nesting as an error rather than recursing', () => {
    let deep: Record<string, unknown> = { leaf: 'value' };
    for (let depth = 0; depth < 40; depth += 1) {
      deep = { nested: deep };
    }
    const scan = scanForForbiddenFields(deep);
    assert.equal(scan.exceededDepth, true);
  });
});

describe('zod schema strictness', () => {
  test('the record schema rejects extra fields', () => {
    const parsed = IntentRecordSchema.safeParse({ ...preparedSingleTargetIntent(), extra: 1 });
    assert.equal(parsed.success, false);
  });

  test('a valid fixture round-trips through parse', () => {
    const record = preparedSingleTargetIntent();
    const parsed = parseIntentRecord(JSON.parse(JSON.stringify(record)) as unknown);
    expectSuccessFixture(parsed);
    if (parsed.ok) {
      expect(parsed.value).toEqual(record);
    }
  });
});

function expectSuccessFixture<T>(result: DomainResult<T>): void {
  if (result.ok) {
    return;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}
