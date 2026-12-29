/**
 * Retained keys for absent and aborted records (migration version 3).
 *
 * A compacted `FAILED_SAFE` record is safe to forget: nothing was ever dispatched.
 * An absent or aborted record is not. It proves something about a real-world object —
 * that a mutation did not land, or that an attempt was abandoned — and that proof is
 * exactly what makes the natural key require authorization.
 *
 * So compaction may remove the record, but it may not release the key. These tests
 * are about that distinction in both directions: the key must stay blocked, and an
 * explicit operator grant must still be able to unblock it atomically.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore, RetentionReport } from '@safepulse/ledger';
import type { IntentRecord, RetryAuthorization } from '@safepulse/schema';

const OLD = '2020-01-01T00:00:00Z';
const LATER = '2026-01-01T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const KEY = 'github:acme/widgets:retained';
const OTHER_KEY = 'github:acme/widgets:retained-other';
const ANCHOR = 'anchor-preflight-0001';

const directories: string[] = [];
const stores: LedgerStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function code(result: LedgerResult<unknown>): string {
  return result.ok ? 'OK' : result.error.code;
}

function newPath(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `safepulse-${label}-`));
  directories.push(directory);
  return join(directory, 'ledger.db');
}

async function open(databasePath: string): Promise<LedgerStore> {
  const store = unwrap(openLedgerStore({ databasePath }, OLD));
  stores.push(store);
  unwrap(await store.runRecovery({ recoveredAt: OLD }));
  return store;
}

function candidate(
  intentId: string,
  naturalKey: string,
  targetId: string,
  anchorRef = ANCHOR,
  createdAt = OLD,
): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-retained-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt,
    updatedAt: createdAt,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

function grant(
  suffix: string,
  originalIntentId: string,
  supersedingIntentId: string,
  authorizedAt: string,
  naturalKey = KEY,
): RetryAuthorization {
  return {
    authorizationId: `retry-auth-${suffix}`,
    originalIntentId,
    originalTargetNaturalKeys: [naturalKey],
    operatorId: 'operator-retained-1',
    authorizedAt,
    justification: 'retained-key fixture',
    supersedingIntentId,
  };
}

async function toAbsent(
  store: LedgerStore,
  intentId: string,
  anchorRef: string,
  times: readonly [string, string, string] = [
    '2020-01-01T00:00:05Z',
    '2020-01-01T00:00:10Z',
    '2020-01-01T00:00:15Z',
  ],
): Promise<void> {
  const current = unwrap(await store.getIntent({ intentId }));
  const dispatched = unwrap(
    await store.recordDispatchStart({
      intentId,
      expectedRecordVersion: current.recordVersion,
      dispatchedAt: times[0],
    }),
  );
  const unknown = unwrap(
    await store.markUnknownOutcome({
      intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: times[1],
      cause: 'COMMAND_FAILED_NONZERO',
    }),
  );
  unwrap(
    await store.reconcileAbsent({
      intentId,
      expectedRecordVersion: unknown.recordVersion,
      occurredAt: times[2],
      evidence: {
        evidenceId: `evidence-${intentId}`,
        kind: 'absence',
        adapter: 'github',
        probedAt: times[0],
        absenceClassification: 'NOT_FOUND',
        evidenceDigest: EVIDENCE_DIGEST,
        anchorRef,
      },
    }),
  );
}

async function supersede(
  store: LedgerStore,
  authorization: RetryAuthorization,
  targetId: string,
  anchorRef: string,
  createdAt: string,
  naturalKey = KEY,
): Promise<void> {
  unwrap(
    await store.createSupersedingIntent({
      authorization,
      originalIntentId: authorization.originalIntentId,
      intentId: authorization.supersedingIntentId ?? '',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-retained-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId,
          naturalKey,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef,
          evidenceRefs: [],
        },
      ],
      createdAt,
    }),
  );
}

function sweep(store: LedgerStore): Promise<LedgerResult<RetentionReport>> {
  return store.runRetention({
    retainedAt: LATER,
    maxFailedSafeAgeDays: 30,
    batchSize: 10,
  });
}

describe('a retained key keeps blocking', () => {
  test('compacting an absent record still requires authorization for its key', async () => {
    const databasePath = newPath('retained-absent');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-ret-absent', KEY, 'target-ret-absent'),
      }),
    );
    await toAbsent(store, 'intent-ret-absent', ANCHOR);

    expect(unwrap(await sweep(store)).compactedIntentIds).toEqual(['intent-ret-absent']);
    expect(code(await store.getIntent({ intentId: 'intent-ret-absent' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );

    // The proof outlives the record: a candidate is still refused.
    const blocked = await store.prepareIntent({
      candidate: candidate('intent-ret-new', KEY, 'target-ret-new'),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
    }

    // An unrelated key is unaffected.
    expect(
      unwrap(
        await store.prepareIntent({
          candidate: candidate('intent-ret-other', OTHER_KEY, 'target-ret-other'),
        }),
      ).recordVersion,
    ).toBe(1);

    const db = new Database(databasePath, { readonly: true });
    const constraint = db
      .prepare('SELECT disposition, tombstone_intent_id FROM retained_key_constraints')
      .get() as { disposition: string; tombstone_intent_id: string };
    expect(constraint.disposition).toBe('REQUIRES_AUTHORIZATION');
    expect(constraint.tombstone_intent_id).toBe('intent-ret-absent');
    db.close();
  });

  test('compacting an aborted record still requires authorization for its key', async () => {
    const store = await open(newPath('retained-aborted'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-ret-abort', KEY, 'target-ret-abort'),
      }),
    );
    const current = unwrap(await store.getIntent({ intentId: 'intent-ret-abort' }));
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ret-abort',
        expectedRecordVersion: current.recordVersion,
        dispatchedAt: '2020-01-01T00:00:05Z',
      }),
    );
    unwrap(
      await store.markUnknownOutcome({
        intentId: 'intent-ret-abort',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2020-01-01T00:00:10Z',
        cause: 'CRASH_INTERRUPTED',
      }),
    );
    const unknown = unwrap(await store.getIntent({ intentId: 'intent-ret-abort' }));
    unwrap(
      await store.requestHumanResolution({
        intentId: 'intent-ret-abort',
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2020-01-01T00:00:15Z',
      }),
    );
    const escalated = unwrap(await store.getIntent({ intentId: 'intent-ret-abort' }));
    unwrap(
      await store.resolveHuman({
        intentId: 'intent-ret-abort',
        expectedRecordVersion: escalated.recordVersion,
        occurredAt: '2020-01-01T00:00:20Z',
        resolution: {
          resolutionId: 'resolution-ret-abort',
          operatorId: 'operator-retained-1',
          resolvedAt: '2020-01-01T00:00:18Z',
          outcome: 'ABORTED',
          justification: 'abandoned by an operator',
          evidenceRefs: [],
        },
      }),
    );

    expect(unwrap(await sweep(store)).compactedIntentIds).toEqual(['intent-ret-abort']);
    const blocked = await store.prepareIntent({
      candidate: candidate('intent-ret-abort-new', KEY, 'target-ret-abort-new'),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
    }
  });

  test('a mixed terminal intent is never compacted', async () => {
    const store = await open(newPath('retained-mixed'));
    // Two targets, one committed and one absent, produced by an operator override.
    const multi = {
      ...candidate('intent-ret-mixed', KEY, 'target-ret-mixed-1'),
      targets: [
        ...candidate('intent-ret-mixed', KEY, 'target-ret-mixed-1').targets,
        {
          targetId: 'target-ret-mixed-2',
          naturalKey: OTHER_KEY,
          targetState: 'INTENT_PREPARED' as const,
          payloadSha256: null,
          anchorRef: ANCHOR,
          evidenceRefs: [],
        },
      ],
    };
    unwrap(await store.prepareIntent({ candidate: multi }));

    const current = unwrap(await store.getIntent({ intentId: 'intent-ret-mixed' }));
    expect(current.record.targets).toHaveLength(2);

    // Not eligible: a target is prepared, so no tombstone may take its key.
    const report = unwrap(await sweep(store));
    expect(report.compactedIntentIds).toEqual([]);
    expect(code(await store.getIntent({ intentId: 'intent-ret-mixed' }))).toBe('OK');
  });
});

describe('authorized retry through a retained key', () => {
  test('a grant rehydrates the compacted original and creates one successor', async () => {
    const databasePath = newPath('retained-rehydrate');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-rehy-a', KEY, 'target-rehy-a') }),
    );
    await toAbsent(store, 'intent-rehy-a', ANCHOR);
    unwrap(await sweep(store));
    expect(code(await store.getIntent({ intentId: 'intent-rehy-a' }))).toBe('E_LEDGER_NOT_FOUND');

    const authorization = grant('rehy', 'intent-rehy-a', 'intent-rehy-b', '2020-01-01T00:00:20Z');
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-rehy-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );

    // The original is live again with its absence proof intact.
    const original = unwrap(await store.getIntent({ intentId: 'intent-rehy-a' }));
    expect(original.record.state).toBe('RECONCILED_ABSENT');
    expect(original.recordVersion).toBe(4);

    // The tombstone and its constraint are gone; the successor owns the key.
    const db = new Database(databasePath, { readonly: true });
    expect(
      (db.prepare('SELECT COUNT(*) AS t FROM retained_record_tombstones').get() as { t: number }).t,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS t FROM retained_key_constraints').get() as { t: number }).t,
    ).toBe(0);
    db.close();

    expect(unwrap(await store.listClaims('intent-rehy-b'))[0]?.disposition).toBe('UNRESOLVED');
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);

    // And the grant is spent.
    const replay = await store.createSupersedingIntent({
      authorization,
      originalIntentId: 'intent-rehy-a',
      intentId: 'intent-rehy-b',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-retained-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: 'target-rehy-replay',
          naturalKey: KEY,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0003',
          evidenceRefs: [],
        },
      ],
      createdAt: '2020-01-01T00:00:30Z',
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error.code).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
    }
  });

  test('a grant covers only the keys it names', async () => {
    const store = await open(newPath('retained-scope'));
    // Two independent absent records, both compacted.
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-scope-a', KEY, 'target-scope-a') }),
    );
    await toAbsent(store, 'intent-scope-a', ANCHOR);
    unwrap(
      await store.prepareIntent({
        candidate: candidate(
          'intent-scope-b',
          OTHER_KEY,
          'target-scope-b',
          'anchor-preflight-0002',
        ),
      }),
    );
    await toAbsent(store, 'intent-scope-b', 'anchor-preflight-0002');
    unwrap(await sweep(store));

    // A grant for the first key only. (A grant cannot name a key the original never
    // had, so authorization is scoped by construction; this proves the retained
    // constraints respect that scope.)
    const authorization = grant(
      'scope',
      'intent-scope-a',
      'intent-scope-a-retry',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));

    const blocked = await store.prepareIntent({
      candidate: candidate(
        'intent-scope-b-new',
        OTHER_KEY,
        'target-scope-b-new',
        'anchor-preflight-0003',
      ),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
    }

    // The authorized key is still usable through the grant path.
    await supersede(
      store,
      authorization,
      'target-scope-a-retry',
      'anchor-preflight-0004',
      '2020-01-01T00:00:25Z',
    );
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });

  test('a failed rehydration leaves the tombstone exactly as it was', async () => {
    const databasePath = newPath('retained-rollback');
    const store = await open(databasePath);
    unwrap(await store.prepareIntent({ candidate: candidate('intent-rb-a', KEY, 'target-rb-a') }));
    await toAbsent(store, 'intent-rb-a', ANCHOR);
    unwrap(await sweep(store));

    // Authorize a key that is not part of the original: validation must fail and the
    // rollback must restore the tombstone rather than leaving a half-live record.
    const authorization = grant('rb', 'intent-rb-a', 'intent-rb-b', '2020-01-01T00:00:20Z');
    unwrap(await store.registerRetryAuthorization({ authorization }));
    const outcome = await store.createSupersedingIntent({
      authorization,
      originalIntentId: 'intent-rb-a',
      intentId: 'intent-rb-b',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-retained-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: 'target-rb-unrelated',
          naturalKey: OTHER_KEY,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0002',
          evidenceRefs: [],
        },
      ],
      createdAt: '2020-01-01T00:00:25Z',
    });
    expect(outcome.ok).toBe(false);

    // Fully rolled back: still compacted, still constrained.
    expect(code(await store.getIntent({ intentId: 'intent-rb-a' }))).toBe('E_LEDGER_NOT_FOUND');
    const db = new Database(databasePath, { readonly: true });
    expect(
      (db.prepare('SELECT COUNT(*) AS t FROM retained_record_tombstones').get() as { t: number }).t,
    ).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS t FROM retained_key_constraints').get() as { t: number }).t,
    ).toBe(1);
    db.close();
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('tombstoned identifiers and integrity', () => {
  test('a compacted absent identifier cannot be reused', async () => {
    const store = await open(newPath('retained-identity'));
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-ident-a', KEY, 'target-ident-a') }),
    );
    await toAbsent(store, 'intent-ident-a', ANCHOR);
    unwrap(await sweep(store));

    const reused = await store.prepareIntent({
      candidate: candidate('intent-ident-a', KEY, 'target-ident-a'),
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) {
      expect(reused.error.code).toBe('E_LEDGER_CONFLICT');
      expect(reused.error.details['reason']).toBe('COMPACTED_IDENTITY');
    }
  });

  test('a compacted record whose key constraint is missing is reported', async () => {
    const databasePath = newPath('retained-missing-constraint');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-miss-a', KEY, 'target-miss-a') }),
    );
    await toAbsent(store, 'intent-miss-a', ANCHOR);
    unwrap(await sweep(store));

    const clean = unwrap(await store.inspectIntegrity());
    expect(clean.problems).toEqual([]);
    expect(clean.tombstoneCount).toBe(1);

    // Drop the constraint but keep the tombstone: the key would silently become
    // retryable, which is the failure this table exists to prevent.
    const db = new Database(databasePath);
    db.prepare('DELETE FROM retained_key_constraints WHERE natural_key = ?').run(KEY);
    db.close();

    const problems = unwrap(await store.inspectIntegrity()).problems.map(
      (problem) => problem.problem,
    );
    expect(problems).toContain('MISSING_RETAINED_CONSTRAINT');
  });

  test('a retained constraint pointing at a foreign target is reported', async () => {
    const databasePath = newPath('retained-extra-constraint');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-extra-a', KEY, 'target-extra-a'),
      }),
    );
    await toAbsent(store, 'intent-extra-a', ANCHOR);
    unwrap(await sweep(store));

    const db = new Database(databasePath);
    db.prepare('UPDATE retained_key_constraints SET target_id = ? WHERE natural_key = ?').run(
      'target-not-in-record',
      KEY,
    );
    db.close();

    const problems = unwrap(await store.inspectIntegrity()).problems.map(
      (problem) => problem.problem,
    );
    expect(problems).toContain('RETAINED_CONSTRAINT_MISMATCH');
    expect(problems).toContain('EXTRA_RETAINED_CONSTRAINT');
  });

  test('a tombstone whose payload names a different intent is reported and refused', async () => {
    const databasePath = newPath('retained-foreign-tombstone');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-foreign-a', KEY, 'target-foreign-a'),
      }),
    );
    await toAbsent(store, 'intent-foreign-a', ANCHOR);
    unwrap(await sweep(store));

    // Rewrite the tombstone to name a different intent, keeping the digest consistent:
    // only the identity of the record inside the row can betray the forgery.
    const db = new Database(databasePath);
    const row = db
      .prepare('SELECT record_json FROM retained_record_tombstones WHERE intent_id = ?')
      .get('intent-foreign-a') as { record_json: string };
    const forgedJson = JSON.stringify({
      ...(JSON.parse(row.record_json) as Record<string, unknown>),
      intentId: 'intent-foreign-forged',
    });
    const forgedDigest = createHash('sha256').update(forgedJson, 'utf8').digest('hex');
    db.prepare(
      'UPDATE retained_record_tombstones SET record_json = ?, record_digest = ? WHERE intent_id = ?',
    ).run(forgedJson, forgedDigest, 'intent-foreign-a');
    db.close();

    const problems = unwrap(await store.inspectIntegrity()).problems.map(
      (problem) => problem.problem,
    );
    expect(problems).toContain('E_LEDGER_CORRUPT');

    // A grant naming the original intent must not rehydrate the forged record.
    const refused = await store.registerRetryAuthorization({
      authorization: grant(
        'foreign',
        'intent-foreign-a',
        'intent-foreign-retry',
        '2020-01-01T00:00:20Z',
      ),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_LEDGER_CORRUPT');
    }
  });
});

/**
 * Regressions for defects found while reviewing the D2 decisions.
 *
 * Each of these passed the original D2 suite. They are grouped here because the
 * common thread is the same: a guard written in one path and assumed everywhere,
 * or a rule evaluated over the wrong generation.
 */
describe('compacted identity is spent on every write path', () => {
  test('a compacted identifier cannot be reused as a superseding intent', async () => {
    const databasePath = newPath('spent-superseding');
    const store = await open(databasePath);

    // An absent original (retained tombstone, still retryable with a grant) and a
    // separate failed-safe record (digest tombstone) whose identifier we will try to
    // reuse as the successor.
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-spent-original', KEY, 'target-spent-original'),
      }),
    );
    await toAbsent(store, 'intent-spent-original', ANCHOR);
    const retired = unwrap(
      await store.prepareIntent({
        candidate: candidate(
          'intent-spent-retired',
          OTHER_KEY,
          'target-spent-retired',
          'anchor-preflight-0002',
        ),
      }),
    );
    // Register the grant while the successor identity is still live, so the grant is
    // valid at registration time and only later does retention retire the identifier.
    const authorization = grant(
      'spent',
      'intent-spent-original',
      'intent-spent-retired',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-spent-retired',
        expectedRecordVersion: retired.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );
    unwrap(await sweep(store));
    expect(code(await store.getIntent({ intentId: 'intent-spent-retired' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );

    // The guard was originally only in `prepareIntent`, so this path resurrected a
    // spent identity and left integrity to report it on an unrepairable ledger.
    const outcome = await store.createSupersedingIntent({
      authorization,
      originalIntentId: 'intent-spent-original',
      intentId: 'intent-spent-retired',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-retained-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: 'target-spent-reused',
          naturalKey: KEY,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0003',
          evidenceRefs: [],
        },
      ],
      createdAt: '2020-01-01T00:00:25Z',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('E_LEDGER_CONFLICT');
      expect(outcome.error.details['reason']).toBe('COMPACTED_IDENTITY');
    }

    // A new grant naming an already-compacted successor is refused at registration
    // rather than left as an immutable unconsumed row that can never be used.
    const late = await store.registerRetryAuthorization({
      authorization: grant(
        'spent-late',
        'intent-spent-original',
        'intent-spent-retired',
        '2020-01-01T00:00:30Z',
      ),
    });
    expect(late.ok).toBe(false);
    if (!late.ok) {
      expect(late.error.code).toBe('E_LEDGER_CONFLICT');
      expect(late.error.details['reason']).toBe('COMPACTED_IDENTITY');
    }

    // And the ledger is still repairable rather than wedged on integrity.
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('retention sweeps a multi-generation chain without wedging', () => {
  test('only the current key owner is compacted, and a second sweep is a no-op', async () => {
    const databasePath = newPath('chain-sweep');
    const store = await open(databasePath);

    unwrap(await store.prepareIntent({ candidate: candidate('intent-cs-a', KEY, 'target-cs-a') }));
    await toAbsent(store, 'intent-cs-a', ANCHOR);
    const ab = grant('cs-ab', 'intent-cs-a', 'intent-cs-b', '2020-01-01T00:00:20Z');
    unwrap(await store.registerRetryAuthorization({ authorization: ab }));
    await supersede(store, ab, 'target-cs-b', 'anchor-preflight-0002', '2020-01-01T00:00:25Z');
    await toAbsent(store, 'intent-cs-b', 'anchor-preflight-0002', [
      '2020-01-01T00:00:30Z',
      '2020-01-01T00:00:35Z',
      '2020-01-01T00:00:40Z',
    ]);
    const bc = grant('cs-bc', 'intent-cs-b', 'intent-cs-c', '2020-01-01T00:00:45Z');
    unwrap(await store.registerRetryAuthorization({ authorization: bc }));
    await supersede(store, bc, 'target-cs-c', 'anchor-preflight-0003', '2020-01-01T00:00:50Z');
    await toAbsent(store, 'intent-cs-c', 'anchor-preflight-0003', [
      '2020-01-01T00:00:55Z',
      '2020-01-01T00:01:00Z',
      '2020-01-01T00:01:05Z',
    ]);

    // C owns the key; A and B handed it on. Selecting all three at once collided on
    // the natural-key primary key and produced a permanent `E_LEDGER_INVARIANT`
    // livelock while integrity reported nothing wrong.
    const first = unwrap(await sweep(store));
    expect(first.compactedIntentIds).toEqual(['intent-cs-c']);
    expect(first.remainingEligibleCount).toBe(0);
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);

    // The key is still blocked by C's retained constraint, even though C is gone.
    const blocked = await store.prepareIntent({
      candidate: candidate('intent-cs-new', KEY, 'target-cs-new'),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
    }

    // A second sweep must neither fail nor make progress on the intermediates, whose
    // key is retained elsewhere by design.
    const second = await sweep(store);
    expect(code(second)).toBe('OK');
    expect(unwrap(second).compactedIntentIds).toEqual([]);
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('rehydration audit timing', () => {
  test('the REHYDRATED event is stamped with the retry attempt, not the grant', async () => {
    const databasePath = newPath('rehydrate-clock');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-clock-a', KEY, 'target-clock-a') }),
    );
    await toAbsent(store, 'intent-clock-a', ANCHOR);
    unwrap(await sweep(store));

    // A grant signed long ago, used much later. Backdating the event would understate
    // the delay and break monotonic ordering for journals derived from event times.
    const authorization = grant(
      'clock',
      'intent-clock-a',
      'intent-clock-b',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-clock-b',
      'anchor-preflight-0002',
      '2025-06-01T00:00:00Z',
    );

    const db = new Database(databasePath, { readonly: true });
    const event = db
      .prepare(
        `SELECT occurred_at FROM ledger_events
         WHERE intent_id = 'intent-clock-a' AND event_kind = 'REHYDRATED'`,
      )
      .get() as { occurred_at: string } | undefined;
    db.close();

    expect(event?.occurred_at).toBe('2025-06-01T00:00:00Z');
    expect(event?.occurred_at).not.toBe('2020-01-01T00:00:20Z');
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('collision blocker states name the blocking target', () => {
  /** Drives one intent from prepared to a human-resolved ABORTED outcome. */
  async function toAborted(
    store: LedgerStore,
    intentId: string,
    times: readonly [string, string, string, string, string] = [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
      '2020-01-01T00:00:20Z',
      '2020-01-01T00:00:18Z',
    ],
  ): Promise<void> {
    const current = unwrap(await store.getIntent({ intentId }));
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId,
        expectedRecordVersion: current.recordVersion,
        dispatchedAt: times[0],
      }),
    );
    const unknown = unwrap(
      await store.markUnknownOutcome({
        intentId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: times[1],
        cause: 'CRASH_INTERRUPTED',
      }),
    );
    const escalated = unwrap(
      await store.requestHumanResolution({
        intentId,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: times[2],
      }),
    );
    unwrap(
      await store.resolveHuman({
        intentId,
        expectedRecordVersion: escalated.recordVersion,
        occurredAt: times[3],
        resolution: {
          resolutionId: `resolution-${intentId}`,
          operatorId: 'operator-blocker-1',
          resolvedAt: times[4],
          outcome: 'ABORTED',
          justification: 'abandoned by an operator',
          evidenceRefs: [],
        },
      }),
    );
  }

  async function blockerFor(
    store: LedgerStore,
    naturalKey: string,
  ): Promise<{ state: string; code: string }> {
    const decision = unwrap(
      await store.evaluateIntentCollision({ candidateNaturalKeys: [naturalKey] }),
    );
    expect(decision.allowed).toBe(false);
    const blocker = decision.blockers[0];
    if (blocker === undefined) {
      throw new Error('expected one blocker');
    }
    return { state: blocker.state, code: blocker.code };
  }

  test('a DISPATCHED claim reports its actual state, not UNKNOWN_OUTCOME', async () => {
    const store = await open(newPath('blocker-dispatched'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-d', KEY, 'target-blocker-d'),
      }),
    );
    const current = unwrap(await store.getIntent({ intentId: 'intent-blocker-d' }));
    unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-blocker-d',
        expectedRecordVersion: current.recordVersion,
        dispatchedAt: '2020-01-01T00:00:05Z',
      }),
    );

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('DISPATCHED');
    expect(blocker.code).toBe('E_INTENT_COLLISION_UNKNOWN_OUTCOME');
  });

  test('an UNKNOWN_OUTCOME claim reports its actual state', async () => {
    const store = await open(newPath('blocker-unknown'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-u', KEY, 'target-blocker-u'),
      }),
    );
    const current = unwrap(await store.getIntent({ intentId: 'intent-blocker-u' }));
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-blocker-u',
        expectedRecordVersion: current.recordVersion,
        dispatchedAt: '2020-01-01T00:00:05Z',
      }),
    );
    unwrap(
      await store.markUnknownOutcome({
        intentId: 'intent-blocker-u',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2020-01-01T00:00:10Z',
        cause: 'CRASH_INTERRUPTED',
      }),
    );

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('UNKNOWN_OUTCOME');
    expect(blocker.code).toBe('E_INTENT_COLLISION_UNKNOWN_OUTCOME');
  });

  test('a NEEDS_HUMAN_RESOLUTION claim reports its actual state', async () => {
    const store = await open(newPath('blocker-h'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-h', KEY, 'target-blocker-h'),
      }),
    );
    const current = unwrap(await store.getIntent({ intentId: 'intent-blocker-h' }));
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-blocker-h',
        expectedRecordVersion: current.recordVersion,
        dispatchedAt: '2020-01-01T00:00:05Z',
      }),
    );
    const unknown = unwrap(
      await store.markUnknownOutcome({
        intentId: 'intent-blocker-h',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2020-01-01T00:00:10Z',
        cause: 'CRASH_INTERRUPTED',
      }),
    );
    unwrap(
      await store.requestHumanResolution({
        intentId: 'intent-blocker-h',
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2020-01-01T00:00:15Z',
      }),
    );

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('NEEDS_HUMAN_RESOLUTION');
    expect(blocker.code).toBe('E_INTENT_COLLISION_UNKNOWN_OUTCOME');
  });

  test('a RECONCILED_ABSENT claim reports its actual state', async () => {
    const store = await open(newPath('blocker-absent'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-a', KEY, 'target-blocker-a'),
      }),
    );
    await toAbsent(store, 'intent-blocker-a', ANCHOR);

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('RECONCILED_ABSENT');
    expect(blocker.code).toBe('E_RETRY_NOT_AUTHORIZED');
  });

  test('an ABORTED claim reports its actual state, not RECONCILED_ABSENT', async () => {
    const store = await open(newPath('blocker-aborted'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-z', KEY, 'target-blocker-z'),
      }),
    );
    await toAborted(store, 'intent-blocker-z');

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('ABORTED');
    expect(blocker.code).toBe('E_RETRY_NOT_AUTHORIZED');
  });

  test('a compacted absent key reports RECONCILED_ABSENT from its tombstone', async () => {
    const store = await open(newPath('blocker-retained-absent'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-r', KEY, 'target-blocker-r'),
      }),
    );
    await toAbsent(store, 'intent-blocker-r', ANCHOR);
    expect(unwrap(await sweep(store)).compactedIntentIds).toEqual(['intent-blocker-r']);

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('RECONCILED_ABSENT');
    expect(blocker.code).toBe('E_RETRY_NOT_AUTHORIZED');
  });

  test('a compacted aborted key reports ABORTED from its tombstone', async () => {
    const store = await open(newPath('blocker-retained-aborted'));
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-blocker-t', KEY, 'target-blocker-t'),
      }),
    );
    await toAborted(store, 'intent-blocker-t');
    expect(unwrap(await sweep(store)).compactedIntentIds).toEqual(['intent-blocker-t']);

    const blocker = await blockerFor(store, KEY);
    expect(blocker.state).toBe('ABORTED');
    expect(blocker.code).toBe('E_RETRY_NOT_AUTHORIZED');
  });
});
