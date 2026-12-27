/**
 * Integrity negative matrix.
 *
 * The healthy-path tests cannot show that integrity *detects* anything: a sweep
 * that always returned `ok: true` would pass them all. These cases tamper with a
 * real database and require a specific problem code for each corruption, so the
 * check has to actually disagree with the data.
 *
 * Direct file tampering is the right instrument here. These states cannot be
 * produced through the public API — which is the point: integrity exists to catch
 * what the API forbids, including a forged or partially restored database.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore, openLedgerStoreReadOnly } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';
import type { IntentRecord, RetryAuthorization } from '@safepulse/schema';

const BASE = '2020-01-01T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const CHAIN_KEY = 'github:acme/widgets:chain';
const ANCHOR_A = 'anchor-preflight-a';
const ANCHOR_B = 'anchor-preflight-b';
const ANCHOR_C = 'anchor-preflight-c';

interface Harness {
  readonly databasePath: string;
  readonly store: LedgerStore;
  cleanup(): void;
}

const harnesses: Harness[] = [];
const stores: LedgerStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const harness of harnesses.splice(0)) {
    harness.cleanup();
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function candidate(
  intentId: string,
  naturalKey: string,
  targetId: string,
  anchorRef: string,
): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-negative-01', identityKind: 'agent', displayName: null },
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
    createdAt: BASE,
    updatedAt: BASE,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

async function openHarness(label: string): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), `safepulse-${label}-`));
  const databasePath = join(directory, 'ledger.db');
  const store = unwrap(openLedgerStore({ databasePath }, BASE));
  stores.push(store);
  unwrap(await store.runRecovery({ recoveredAt: BASE }));
  const harness: Harness = {
    databasePath,
    store,
    cleanup: () => {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  harnesses.push(harness);
  return harness;
}

async function toReconciledAbsent(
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

function grant(
  suffix: string,
  originalIntentId: string,
  supersedingIntentId: string,
  authorizedAt: string,
): RetryAuthorization {
  return {
    authorizationId: `retry-auth-${suffix}`,
    originalIntentId,
    originalTargetNaturalKeys: [CHAIN_KEY],
    operatorId: 'operator-negative-1',
    authorizedAt,
    justification: 'negative matrix fixture',
    supersedingIntentId,
  };
}

async function supersede(
  store: LedgerStore,
  authorization: RetryAuthorization,
  targetId: string,
  anchorRef: string,
  createdAt: string,
): Promise<void> {
  unwrap(
    await store.createSupersedingIntent({
      authorization,
      originalIntentId: authorization.originalIntentId,
      intentId: authorization.supersedingIntentId ?? '',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-negative-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId,
          naturalKey: CHAIN_KEY,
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

/** Builds a healthy A(absent) -> B(absent) -> C(prepared) chain. */
async function buildChain(harness: Harness): Promise<void> {
  const { store } = harness;
  unwrap(
    await store.prepareIntent({
      candidate: candidate('intent-chain-a', CHAIN_KEY, 'target-chain-a', ANCHOR_A),
    }),
  );
  await toReconciledAbsent(store, 'intent-chain-a', ANCHOR_A, [
    '2020-01-01T00:00:05Z',
    '2020-01-01T00:00:10Z',
    '2020-01-01T00:00:15Z',
  ]);
  const ab = grant('ab', 'intent-chain-a', 'intent-chain-b', '2020-01-01T00:00:20Z');
  unwrap(await store.registerRetryAuthorization({ authorization: ab }));
  await supersede(store, ab, 'target-chain-b', ANCHOR_B, '2020-01-01T00:00:25Z');
  await toReconciledAbsent(store, 'intent-chain-b', ANCHOR_B, [
    '2020-01-01T00:00:30Z',
    '2020-01-01T00:00:35Z',
    '2020-01-01T00:00:40Z',
  ]);
  const bc = grant('bc', 'intent-chain-b', 'intent-chain-c', '2020-01-01T00:00:45Z');
  unwrap(await store.registerRetryAuthorization({ authorization: bc }));
  await supersede(store, bc, 'target-chain-c', ANCHOR_C, '2020-01-01T00:00:50Z');
}

/** Runs a raw statement against the database file, then closes the handle. */
function tamper(databasePath: string, work: (db: InstanceType<typeof Database>) => void): void {
  const db = new Database(databasePath);
  try {
    work(db);
  } finally {
    db.close();
  }
}

function problemsOf(store: LedgerStore): Promise<readonly string[]> {
  return store.inspectIntegrity().then((report) => {
    const value = unwrap(report);
    return value.problems.map((problem) => problem.problem);
  });
}

describe('integrity detects what the API forbids', () => {
  test('a healthy multi-generation chain is clean', async () => {
    const harness = await openHarness('negative-healthy');
    await buildChain(harness);
    expect(await problemsOf(harness.store)).toEqual([]);
  });

  test('target rows may be stored in a different order than the record declares', async () => {
    const harness = await openHarness('negative-target-order');
    const record: IntentRecord = {
      ...candidate(
        'intent-negative-order',
        'github:acme/widgets:first',
        'target-zzz-0001',
        ANCHOR_A,
      ),
      targets: [
        {
          targetId: 'target-zzz-0001',
          naturalKey: 'github:acme/widgets:first',
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: ANCHOR_A,
          evidenceRefs: [],
        },
        {
          targetId: 'target-aaa-0002',
          naturalKey: 'github:acme/widgets:second',
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: ANCHOR_B,
          evidenceRefs: [],
        },
      ],
    };
    unwrap(await harness.store.prepareIntent({ candidate: record }));

    expect(await problemsOf(harness.store)).toEqual([]);
    const recovery = await harness.store.runRecovery({ recoveredAt: '2020-01-01T00:00:01Z' });
    expect(recovery.ok).toBe(true);
  });

  test('a committed intermediate link is reported, not accepted as lineage', async () => {
    const harness = await openHarness('negative-committed');
    await buildChain(harness);

    // B handed the key to C, so B must have ended absent. Rewriting B to committed
    // models a restored or forged database claiming a committed transfer.
    tamper(harness.databasePath, (db) => {
      const row = db
        .prepare("SELECT record_json FROM intents WHERE intent_id = 'intent-chain-b'")
        .get() as { record_json: string };
      const record = JSON.parse(row.record_json) as IntentRecord;
      const rewritten: IntentRecord = {
        ...record,
        state: 'COMMITTED',
        stateReason: { code: 'DISPATCH_SUCCEEDED', detail: null },
        updatedAt: '2020-01-01T00:00:41Z',
        targets: record.targets.map((target) => ({ ...target, targetState: 'COMMITTED' })),
      };
      db.prepare(
        "UPDATE intents SET record_json = ?, state = 'COMMITTED', updated_at = ? WHERE intent_id = 'intent-chain-b'",
      ).run(JSON.stringify(rewritten), '2020-01-01T00:00:41Z');
      db.prepare(
        "UPDATE targets SET target_state = 'COMMITTED' WHERE intent_id = 'intent-chain-b'",
      ).run();
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('CLAIM_DISPOSITION_MISMATCH');
  });

  test('a claim owned by an unrelated intent is reported', async () => {
    const harness = await openHarness('negative-unrelated');
    await buildChain(harness);
    unwrap(
      await harness.store.prepareIntent({
        candidate: candidate(
          'chain-unrelated',
          'github:acme/widgets:other',
          'target-unrelated',
          ANCHOR_A,
        ),
      }),
    );

    // Repoint the key's claim at an intent that never superseded anything.
    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE natural_key_claims SET intent_id = 'chain-unrelated', target_id = 'target-unrelated' WHERE natural_key = ?",
      ).run(CHAIN_KEY);
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('CLAIM_OWNERSHIP_MISMATCH');
  });

  test('a dangling supersession link is reported', async () => {
    const harness = await openHarness('negative-dangling');
    await buildChain(harness);

    // Point C at an identifier that does not exist. The record's own invariant
    // requires its authorization to name the same original, so both move together:
    // this is a truncated restore, not merely an inconsistent row.
    tamper(harness.databasePath, (db) => {
      const row = db
        .prepare("SELECT record_json FROM intents WHERE intent_id = 'intent-chain-c'")
        .get() as { record_json: string };
      const record = JSON.parse(row.record_json) as IntentRecord;
      if (record.retryAuthorization === null) {
        throw new Error('expected chain-c to carry its authorization');
      }
      const rewritten: IntentRecord = {
        ...record,
        supersedesIntentId: 'intent-chain-zzz',
        retryAuthorization: {
          ...record.retryAuthorization,
          originalIntentId: 'intent-chain-zzz',
        },
      };
      db.prepare(
        'UPDATE intents SET record_json = ?, supersedes_intent_id = ? WHERE intent_id = ?',
      ).run(JSON.stringify(rewritten), 'intent-chain-zzz', 'intent-chain-c');
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('CLAIM_OWNER_MISSING');
  });

  test('a projection that disagrees with its record is reported', async () => {
    const harness = await openHarness('negative-invariant');
    await buildChain(harness);

    // Only the projection moves, so the record itself still parses. Integrity must
    // notice the column disagreeing with the authoritative record.
    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE intents SET supersedes_intent_id = 'intent-chain-zzz' WHERE intent_id = 'intent-chain-c'",
      ).run();
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('RECORD_PROJECTION_MISMATCH');
  });

  test('a tampered updated_at projection is reported', async () => {
    const harness = await openHarness('negative-updated-at');
    await buildChain(harness);

    // Retention evaluates age from this column, so a forged timestamp must not be
    // able to pass integrity while the authoritative record still carries the real one.
    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE intents SET updated_at = '2020-01-01T00:00:59Z' WHERE intent_id = 'intent-chain-a'",
      ).run();
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('RECORD_PROJECTION_MISMATCH');
  });

  test('a tampered dispatched_at projection is reported', async () => {
    const harness = await openHarness('negative-dispatched-at');
    await buildChain(harness);

    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE intents SET dispatched_at = '2020-01-01T00:00:31Z' WHERE intent_id = 'intent-chain-b'",
      ).run();
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('RECORD_PROJECTION_MISMATCH');
  });

  test('a tampered contract_version projection is reported', async () => {
    const harness = await openHarness('negative-contract-version');
    await buildChain(harness);

    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE intents SET contract_version = 2 WHERE intent_id = 'intent-chain-c'",
      ).run();
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('RECORD_PROJECTION_MISMATCH');
  });

  test('a retry authorization naming a compacted successor is refused', async () => {
    const harness = await openHarness('negative-grant-compacted');
    const oldFailed = '2020-01-01T00:00:05Z';

    // Compact a failed-safe record to retire its identifier.
    const prepared = unwrap(
      await harness.store.prepareIntent({
        candidate: candidate(
          'intent-compacted-succ',
          'github:acme/widgets:compacted',
          'target-compacted',
          ANCHOR_A,
        ),
      }),
    );
    unwrap(
      await harness.store.markFailedSafe({
        intentId: 'intent-compacted-succ',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: oldFailed,
      }),
    );
    const retention = unwrap(
      await harness.store.runRetention({
        retainedAt: '2021-01-01T00:00:00Z',
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    expect(retention.compactedIntentIds).toContain('intent-compacted-succ');

    // A fresh original that can legitimately be granted a retry.
    unwrap(
      await harness.store.prepareIntent({
        candidate: candidate(
          'intent-orig-absent',
          'github:acme/widgets:orig',
          'target-orig',
          ANCHOR_A,
        ),
      }),
    );
    await toReconciledAbsent(harness.store, 'intent-orig-absent', ANCHOR_A, [
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
      '2020-01-01T00:00:20Z',
    ]);
    const authorization: RetryAuthorization = {
      authorizationId: 'retry-auth-compacted',
      originalIntentId: 'intent-orig-absent',
      originalTargetNaturalKeys: ['github:acme/widgets:orig'],
      operatorId: 'operator-negative-1',
      authorizedAt: '2020-01-01T00:00:25Z',
      justification: 'negative matrix fixture',
      supersedingIntentId: 'intent-compacted-succ',
    };

    const result = await harness.store.registerRetryAuthorization({ authorization });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_CONFLICT');
      expect(result.error.details['reason']).toBe('COMPACTED_IDENTITY');
    }

    // The refused grant left no row behind and the healthy ledger is still clean.
    expect(await problemsOf(harness.store)).toEqual([]);
  });

  test('a supersession cycle is reported rather than looping', async () => {
    const harness = await openHarness('negative-cycle');
    await buildChain(harness);

    // Close B -> C, so the chain C -> B -> C never reaches A and loops instead.
    // A self-loop is not constructible: the record contract requires a superseding
    // intent's authorization to name a *different* original.
    tamper(harness.databasePath, (db) => {
      const row = db
        .prepare("SELECT record_json FROM intents WHERE intent_id = 'intent-chain-b'")
        .get() as { record_json: string };
      const record = JSON.parse(row.record_json) as IntentRecord;
      if (record.retryAuthorization === null) {
        throw new Error('expected chain-b to carry its authorization');
      }
      const rewritten: IntentRecord = {
        ...record,
        supersedesIntentId: 'intent-chain-c',
        retryAuthorization: {
          ...record.retryAuthorization,
          originalIntentId: 'intent-chain-c',
        },
      };
      db.prepare(
        'UPDATE intents SET record_json = ?, supersedes_intent_id = ? WHERE intent_id = ?',
      ).run(JSON.stringify(rewritten), 'intent-chain-c', 'intent-chain-b');
    });

    const problems = await problemsOf(harness.store);
    expect(problems).toContain('SUPERSESSION_CYCLE');
  });
});

describe('a corrupt ledger fails closed for recovery and retention', () => {
  test('recovery refuses and the mutation gate stays closed', async () => {
    const harness = await openHarness('negative-recovery');
    await buildChain(harness);
    tamper(harness.databasePath, (db) => {
      db.prepare(
        "UPDATE intents SET operation = 'push-git-refs' WHERE intent_id = 'intent-chain-a'",
      ).run();
    });

    unwrap(await harness.store.close());
    stores.length = 0;

    const reopened = unwrap(openLedgerStore({ databasePath: harness.databasePath }, BASE));
    stores.push(reopened);

    const recovery = await reopened.runRecovery({ recoveredAt: '2026-01-01T00:00:00Z' });
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) {
      expect(recovery.error.code).toBe('E_LEDGER_CORRUPT');
    }

    const gated = await reopened.prepareIntent({
      candidate: candidate('chain-gated', 'github:acme/widgets:gated', 'target-gated', ANCHOR_A),
    });
    expect(gated.ok).toBe(false);
    if (!gated.ok) {
      expect(gated.error.code).toBe('E_LEDGER_RECOVERY_REQUIRED');
    }
  });

  test('retention refuses and deletes nothing', async () => {
    const harness = await openHarness('negative-retention');
    const prepared = unwrap(
      await harness.store.prepareIntent({
        candidate: candidate(
          'retain-target',
          'github:acme/widgets:retain',
          'target-retain',
          ANCHOR_A,
        ),
      }),
    );
    unwrap(
      await harness.store.markFailedSafe({
        intentId: 'retain-target',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );
    tamper(harness.databasePath, (db) => {
      db.prepare("UPDATE intents SET adapter = 'git' WHERE intent_id = 'retain-target'").run();
    });

    const retention = await harness.store.runRetention({
      retainedAt: '2026-01-01T00:00:00Z',
      maxFailedSafeAgeDays: 30,
      batchSize: 10,
    });
    expect(retention.ok).toBe(false);
    if (!retention.ok) {
      expect(retention.error.code).toBe('E_LEDGER_CORRUPT');
    }

    const check = new Database(harness.databasePath, { readonly: true });
    const row = check.prepare('SELECT COUNT(*) AS t FROM intents').get() as { t: number };
    expect(row.t).toBe(1);
    check.close();
  });
});

describe('read-only open', () => {
  test('a read-only open and its reads write nothing to the database', async () => {
    const harness = await openHarness('negative-readonly');
    unwrap(
      await harness.store.prepareIntent({
        candidate: candidate(
          'intent-readonly',
          'github:acme/widgets:readonly',
          'target-readonly',
          ANCHOR_A,
        ),
      }),
    );
    unwrap(await harness.store.close());
    stores.length = 0;

    const digestOf = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');
    const before = digestOf(harness.databasePath);
    const walPath = `${harness.databasePath}-wal`;
    const hadWal = existsSync(walPath);

    const reader = unwrap(openLedgerStoreReadOnly({ databasePath: harness.databasePath }));
    try {
      expect(unwrap(await reader.getIntent({ intentId: 'intent-readonly' })).record.state).toBe(
        'INTENT_PREPARED',
      );
      expect(unwrap(await reader.inspectIntegrity()).ok).toBe(true);
    } finally {
      unwrap(await reader.close());
    }

    // The database file is byte-identical. SQLite may create WAL sidecars for a
    // read-only WAL connection (an empty -wal and its shared-memory index); a -wal
    // that did not exist before must carry no frames.
    expect(digestOf(harness.databasePath)).toBe(before);
    if (!hadWal && existsSync(walPath)) {
      expect(readFileSync(walPath).byteLength).toBe(0);
    }
    // No other file in the directory may have changed: only the database and the
    // empty WAL sidecar are permitted to exist.
    const unexpected = readdirSync(dirname(harness.databasePath)).filter(
      (name) => name !== 'ledger.db' && name !== 'ledger.db-wal' && name !== 'ledger.db-shm',
    );
    expect(unexpected).toEqual([]);
  });
});
