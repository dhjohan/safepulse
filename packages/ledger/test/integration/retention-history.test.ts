/**
 * Retention with immutable authorization history (migration version 2).
 *
 * Version 1 could not compact a grant-referenced record safely: `SET NULL` reset
 * the consumption marker, and `RESTRICT` wedged the sweep. Version 2 makes the
 * marker a historical fact rather than a foreign key, which allows the row to go
 * while the grant keeps recording that it was issued and spent.
 *
 * These tests are about the *new* guarantees, in both directions: what may be
 * compacted, and what must still refuse.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore, RetentionReport } from '@safepulse/ledger';
import type { IntentRecord, RetryAuthorization } from '@safepulse/schema';
import { LEDGER_MIGRATIONS } from '@safepulse/ledger/node';

const OLD = '2020-01-01T00:00:00Z';
const LATER = '2026-01-01T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const KEY = 'github:acme/widgets:retention';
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

function candidateRecord(
  intentId: string,
  naturalKey: string,
  targetId: string,
  createdAt = OLD,
): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-retention-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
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
    operatorId: 'operator-retention-1',
    authorizedAt,
    justification: 'retention fixture',
    supersedingIntentId,
  };
}

async function absent(
  store: LedgerStore,
  intentId: string,
  anchorRef: string,
  times: readonly [string, string, string],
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
      agent: { identityId: 'agent-retention-01', identityKind: 'agent', displayName: null },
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
  return store.runRetention({ retainedAt: LATER, maxFailedSafeAgeDays: 30, batchSize: 10 });
}

describe('what may be compacted', () => {
  test('a plain failed-safe record is compacted and leaves a verifiable tombstone', async () => {
    const databasePath = newPath('retain-plain');
    const store = await open(databasePath);
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-plain', KEY, 'target-plain'),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-plain',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    const report = unwrap(await sweep(store));
    expect(report.compactedIntentIds).toEqual(['intent-plain']);
    expect(report.remainingEligibleCount).toBe(0);

    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.tombstoneCount).toBe(1);
    expect(integrity.problems).toEqual([]);

    // The digest is over the exact stored bytes, so it can be re-verified.
    const db = new Database(databasePath, { readonly: true });
    const row = db
      .prepare('SELECT record_digest, record_version FROM failed_safe_tombstones')
      .get() as { record_digest: string; record_version: number };
    expect(row.record_digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(row.record_version).toBe(prepared.recordVersion + 1);
    db.close();
  });

  test('a compacted identifier cannot be resurrected', async () => {
    const store = await open(newPath('retain-identity'));
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-identity', KEY, 'target-identity'),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-identity',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );
    unwrap(await sweep(store));

    // Identical content, same identifier: still refused.
    const reused = await store.prepareIntent({
      candidate: candidateRecord('intent-identity', KEY, 'target-identity'),
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) {
      expect(reused.error.code).toBe('E_LEDGER_CONFLICT');
      expect(reused.error.details['reason']).toBe('COMPACTED_IDENTITY');
    }
  });
});

describe('authorization history survives compaction', () => {
  test('compacting a consumed successor keeps the grant spent', async () => {
    const store = await open(newPath('retain-consumed'));
    unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-consumed-a', KEY, 'target-consumed-a'),
      }),
    );
    await absent(store, 'intent-consumed-a', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);

    const authorization = grant(
      'consumed',
      'intent-consumed-a',
      'intent-consumed-b',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-consumed-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );

    const successor = unwrap(await store.getIntent({ intentId: 'intent-consumed-b' }));
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-consumed-b',
        expectedRecordVersion: successor.recordVersion,
        occurredAt: '2020-01-01T00:00:30Z',
      }),
    );

    // Both the absent original and its failed-safe successor are compactable.
    expect(new Set(unwrap(await sweep(store)).compactedIntentIds)).toEqual(
      new Set(['intent-consumed-a', 'intent-consumed-b']),
    );

    // The row is gone, the marker is not.
    expect(code(await store.getIntent({ intentId: 'intent-consumed-b' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
    const replay = await store.createSupersedingIntent({
      authorization,
      originalIntentId: authorization.originalIntentId,
      intentId: authorization.supersedingIntentId ?? '',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-retention-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: 'target-consumed-replay',
          naturalKey: KEY,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0003',
          evidenceRefs: [],
        },
      ],
      createdAt: '2020-01-01T00:00:35Z',
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error.code).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
    }
  });

  test('the original of an UNCONSUMED grant is never compacted', async () => {
    const store = await open(newPath('retain-unconsumed'));
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-unused', KEY, 'target-unused'),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-unused',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    // Operator authorized a retry that was never used. Compacting the original
    // would strand the grant: it references a record that no longer exists.
    const authorization = grant(
      'unused',
      'intent-unused',
      'intent-unused-retry',
      '2020-01-01T00:00:10Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));

    const report = unwrap(await sweep(store));
    expect(report.compactedIntentIds).toEqual([]);
    expect(report.remainingEligibleCount).toBe(0);

    // And the grant is still usable: nothing about it was invalidated.
    await supersede(
      store,
      authorization,
      'target-unused-retry',
      'anchor-preflight-0002',
      '2020-01-01T00:00:15Z',
    );
    expect(unwrap(await store.getIntent({ intentId: 'intent-unused-retry' })).record.state).toBe(
      'INTENT_PREPARED',
    );
  });

  test('an original with an unresolved direct successor is never compacted', async () => {
    const store = await open(newPath('retain-active-successor'));
    unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-active-a', KEY, 'target-active-a'),
      }),
    );
    await absent(store, 'intent-active-a', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);
    const authorization = grant(
      'active',
      'intent-active-a',
      'intent-active-b',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-active-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );

    // A prepared successor may still end FAILED_SAFE and hand its claim back, so
    // the original must remain readable.
    const report = unwrap(await sweep(store));
    expect(report.compactedIntentIds).toEqual([]);
    expect(code(await store.getIntent({ intentId: 'intent-active-a' }))).toBe('OK');
  });

  test('once the successor is terminal, the original becomes compactable', async () => {
    const store = await open(newPath('retain-terminal-successor'));
    unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-term-a', KEY, 'target-term-a'),
      }),
    );
    await absent(store, 'intent-term-a', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);
    const authorization = grant('term', 'intent-term-a', 'intent-term-b', '2020-01-01T00:00:20Z');
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-term-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );

    const successor = unwrap(await store.getIntent({ intentId: 'intent-term-b' }));
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-term-b',
        expectedRecordVersion: successor.recordVersion,
        occurredAt: '2020-01-01T00:00:30Z',
      }),
    );

    // The successor is FAILED_SAFE and compactable. The original is
    // RECONCILED_ABSENT, not FAILED_SAFE: it still holds an absence proof that must
    // keep blocking the key, so it belongs to the absent-retention scope (D2) and
    // must remain here.
    // The absent original is compacted too, but its proof is not lost: the key stays
    // constrained, which is the whole point of the retained-key table.
    const report = unwrap(await sweep(store));
    expect(new Set(report.compactedIntentIds)).toEqual(new Set(['intent-term-a', 'intent-term-b']));
    expect(code(await store.getIntent({ intentId: 'intent-term-a' }))).toBe('E_LEDGER_NOT_FOUND');
    const blocked = await store.prepareIntent({
      candidate: candidateRecord('intent-term-new', KEY, 'target-term-new'),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
    }
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('authorization rows are immutable history', () => {
  test('consumption cannot be cleared or rewritten', async () => {
    const databasePath = newPath('retain-immutable');
    const store = await open(databasePath);
    unwrap(
      await store.prepareIntent({
        candidate: candidateRecord('intent-immutable-a', KEY, 'target-immutable-a'),
      }),
    );
    await absent(store, 'intent-immutable-a', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);
    const authorization = grant(
      'immutable',
      'intent-immutable-a',
      'intent-immutable-b',
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      'target-immutable-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );
    unwrap(await store.close());
    stores.length = 0;

    const db = new Database(databasePath);
    // Clearing the marker is the exact operation that turned a spent grant back
    // into an unspent one. The engine now refuses it outright.
    expect(() =>
      db.prepare('UPDATE retry_authorizations SET consumed_by_intent_id = NULL').run(),
    ).toThrow(/immutable/u);
    expect(() => db.prepare('DELETE FROM retry_authorizations').run()).toThrow(/immutable/u);
    expect(() =>
      db.prepare("UPDATE retry_authorizations SET authorization_json = '{}'").run(),
    ).toThrow(/immutable/u);

    const row = db.prepare('SELECT consumed_by_intent_id FROM retry_authorizations').get() as {
      consumed_by_intent_id: string | null;
    };
    expect(row.consumed_by_intent_id).toBe('intent-immutable-b');
    db.close();
  });
});

describe('migration from version 1', () => {
  test('an existing version 1 database upgrades with every record and grant intact', async () => {
    const databasePath = newPath('retain-migrate');

    // Build a genuine version 1 database by applying only the first migration.
    const v1 = LEDGER_MIGRATIONS.find((migration) => migration.version === 1);
    if (v1 === undefined) {
      throw new Error('expected a version 1 migration');
    }
    const legacy = new Database(databasePath);
    legacy.pragma('journal_mode = WAL');
    legacy.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`,
    );
    for (const statement of v1.statements) {
      legacy.exec(statement);
    }
    legacy.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(OLD);

    // A genuine FAILED_SAFE record: the projection columns are written from it, so
    // a contradictory fixture would be rejected as corrupt before migration is
    // exercised at all.
    const legacyRecord = {
      ...candidateRecord('intent-legacy-a', KEY, 'target-legacy-a'),
      state: 'FAILED_SAFE',
      stateReason: { code: 'PRE_DISPATCH_POLICY_DENIED', detail: null },
      updatedAt: '2020-01-01T00:00:05Z',
      targets: [
        {
          ...candidateRecord('intent-legacy-a', KEY, 'target-legacy-a').targets[0],
          targetState: 'FAILED_SAFE',
        },
      ],
    };
    const recordJson = JSON.stringify(legacyRecord);
    legacy
      .prepare(
        `INSERT INTO intents (
           intent_id, contract_version, record_json, record_version, state, operation,
           adapter, surface, payload_storage, payload_sha256, supersedes_intent_id,
           superseded_by_intent_id, created_at, updated_at, dispatched_at
         ) VALUES (?, 1, ?, 1, 'FAILED_SAFE', 'create-pull-request', 'github', 'cli', 'none', ?, NULL, NULL, ?, ?, NULL)`,
      )
      .run('intent-legacy-a', recordJson, DIGEST, OLD, '2020-01-01T00:00:05Z');
    legacy
      .prepare(
        `INSERT INTO targets (intent_id, target_id, natural_key, target_state, anchor_ref)
         VALUES (?, ?, ?, 'FAILED_SAFE', ?)`,
      )
      .run('intent-legacy-a', 'target-legacy-a', KEY, ANCHOR);
    legacy
      .prepare(
        `INSERT INTO retry_authorizations (
           authorization_id, original_intent_id, superseding_intent_id,
           authorization_json, authorized_at, consumed_by_intent_id
         ) VALUES (?, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        'retry-auth-legacy',
        'intent-legacy-a',
        JSON.stringify(
          grant('legacy', 'intent-legacy-a', 'intent-legacy-b', '2020-01-01T00:00:10Z'),
        ),
        '2020-01-01T00:00:10Z',
      );
    legacy.close();

    const store = await open(databasePath);

    // The record and the grant survived the rebuild unchanged.
    const migrated = unwrap(await store.getIntent({ intentId: 'intent-legacy-a' }));
    expect(migrated.record.state).toBe('FAILED_SAFE');
    expect(migrated.recordVersion).toBe(1);

    const db = new Database(databasePath, { readonly: true });
    const grantRow = db
      .prepare('SELECT original_intent_id, consumed_by_intent_id FROM retry_authorizations')
      .get() as { original_intent_id: string; consumed_by_intent_id: string | null };
    expect(grantRow.original_intent_id).toBe('intent-legacy-a');
    expect(grantRow.consumed_by_intent_id).toBeNull();
    const version = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as {
      version: number;
    };
    expect(version.version).toBeGreaterThanOrEqual(2);
    const violations = db.pragma('foreign_key_check') as unknown[];
    expect(violations).toEqual([]);
    db.close();

    // The unconsumed grant still protects its original from compaction.
    expect(unwrap(await sweep(store)).compactedIntentIds).toEqual([]);
  });
});
