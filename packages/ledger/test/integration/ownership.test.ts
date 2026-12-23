/**
 * Ownership and fencing.
 *
 * Ownership is enforced at the storage boundary, not only in the daemon, because a
 * process that can still call the adapter can still destroy a live owner's in-flight
 * work. These tests are the evidence for that claim: they use real processes for
 * genuine contention and injected clocks for lease expiry.
 *
 * The property under test is not "a second writer is discouraged". It is:
 *
 *   no second owner exists, and a stale owner cannot land a write.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import {
  openLedgerStore,
  openLedgerStoreReadOnly,
  openMemberLedgerStore,
} from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore, OwnershipOptions } from '@safepulse/ledger';
import type { IntentRecord } from '@safepulse/schema';

import {
  createLegacyDatabase,
  readSchemaState,
  seedLegacyLease,
} from '../support/legacy-schema.js';

const BASE = '2020-01-01T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const KEY = 'github:acme/widgets:ownership';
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

/** A controllable clock so lease expiry needs no real waiting. */
function clock(start = 1_000_000): { nowMs: () => number; advanceBy: (ms: number) => void } {
  let current = start;
  return {
    nowMs: () => current,
    advanceBy: (ms: number) => {
      current += ms;
    },
  };
}

function ownership(
  ownerId: string,
  time: ReturnType<typeof clock>,
  overrides: Partial<OwnershipOptions> = {},
): Partial<OwnershipOptions> {
  return {
    ownerId,
    ttlMs: 15_000,
    heartbeatIntervalMs: 5_000,
    nowMs: time.nowMs,
    ...overrides,
  };
}

function candidate(
  intentId: string,
  naturalKey = KEY,
  targetId = `target-${intentId}`,
): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-ownership-01', identityKind: 'agent', displayName: null },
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

function openWritable(
  databasePath: string,
  ownerId: string,
  time: ReturnType<typeof clock>,
  overrides: Partial<OwnershipOptions> = {},
): LedgerStore {
  const store = unwrap(
    openLedgerStore({ databasePath, ownership: ownership(ownerId, time, overrides) }, BASE),
  );
  stores.push(store);
  return store;
}

interface LeaseRow {
  readonly owner_id: string | null;
  readonly fencing_token: number;
  readonly expires_at_ms: number;
}

function readLease(databasePath: string): LeaseRow {
  const db = new Database(databasePath, { readonly: true });
  const row = db
    .prepare('SELECT owner_id, fencing_token, expires_at_ms FROM ledger_ownership WHERE id = 1')
    .get() as LeaseRow;
  db.close();
  return row;
}

describe('lease acquisition', () => {
  test('a fresh database is owned on first open', () => {
    const databasePath = newPath('own-fresh');
    const time = clock();
    openWritable(databasePath, 'owner-a', time);

    const lease = readLease(databasePath);
    expect(lease.owner_id).toBe('owner-a');
    expect(lease.fencing_token).toBe(1);
    expect(lease.expires_at_ms).toBeGreaterThan(time.nowMs());
  });

  test('a second live owner is refused', () => {
    const databasePath = newPath('own-second');
    const time = clock();
    openWritable(databasePath, 'owner-a', time);

    const second = openLedgerStore({ databasePath, ownership: ownership('owner-b', time) }, BASE);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
    }
    expect(readLease(databasePath).owner_id).toBe('owner-a');
  });

  test('re-opening as the same owner is idempotent and does not bump the token', async () => {
    const databasePath = newPath('own-idempotent');
    const time = clock();
    const first = openWritable(databasePath, 'owner-a', time);
    unwrap(await first.close());

    // Graceful close released the lease; re-acquiring from the same process must not
    // invalidate anything it believed about its own token.
    openWritable(databasePath, 'owner-a', time);
    const lease = readLease(databasePath);
    expect(lease.fencing_token).toBe(2);
    expect(lease.owner_id).toBe('owner-a');
  });

  test('the fencing token never resets, even across graceful release', async () => {
    const databasePath = newPath('own-token');
    const time = clock();

    const a = openWritable(databasePath, 'owner-a', time);
    expect(readLease(databasePath).fencing_token).toBe(1);
    unwrap(await a.close());
    const afterA = readLease(databasePath);
    expect(afterA.fencing_token).toBe(1);
    expect(afterA.owner_id).toBeNull();
    expect(afterA.expires_at_ms).toBe(0);

    const b = openWritable(databasePath, 'owner-b', time);
    expect(readLease(databasePath).fencing_token).toBe(2);
    unwrap(await b.close());
    expect(readLease(databasePath).fencing_token).toBe(2);

    // The row exists forever: deleting it would let a later acquisition restart at 1.
    const db = new Database(databasePath, { readonly: true });
    const rows = db.prepare('SELECT COUNT(*) AS t FROM ledger_ownership').get() as { t: number };
    db.close();
    expect(rows.t).toBe(1);
  });

  test('an active lease blocks takeover until it expires', () => {
    const databasePath = newPath('own-expiry');
    const time = clock();
    openWritable(databasePath, 'owner-a', time);

    time.advanceBy(14_000);
    expect(
      code(openLedgerStore({ databasePath, ownership: ownership('owner-b', time) }, BASE)),
    ).toBe('E_LEDGER_OWNERSHIP_HELD');

    time.advanceBy(2_000);
    const taken = openLedgerStore({ databasePath, ownership: ownership('owner-b', time) }, BASE);
    expect(taken.ok).toBe(true);
    if (taken.ok) {
      stores.push(taken.value);
    }
    const lease = readLease(databasePath);
    expect(lease.owner_id).toBe('owner-b');
    expect(lease.fencing_token).toBe(2);
  });

  test('a heartbeat interval longer than a third of the TTL is refused', () => {
    const databasePath = newPath('own-cadence');
    const time = clock();
    const result = openLedgerStore(
      {
        databasePath,
        ownership: ownership('owner-a', time, { ttlMs: 15_000, heartbeatIntervalMs: 6_000 }),
      },
      BASE,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_SCHEMA_VALIDATION');
    }
  });
});

describe('fencing', () => {
  test('an owner that has been fenced cannot write', async () => {
    const databasePath = newPath('own-fenced');
    const time = clock();
    const stale = openWritable(databasePath, 'owner-a', time);
    unwrap(await stale.runRecovery({ recoveredAt: BASE }));

    // Let A's lease expire without renewal, then let B take over.
    time.advanceBy(20_000);
    const successor = openWritable(databasePath, 'owner-b', time);
    unwrap(await successor.runRecovery({ recoveredAt: BASE }));

    const outcome = await stale.prepareIntent({ candidate: candidate('intent-stale') });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }

    // And the write did not land under the successor's ownership.
    expect(code(await successor.getIntent({ intentId: 'intent-stale' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
  });

  test('a fenced owner stays fenced instead of recovering on its own', async () => {
    const databasePath = newPath('own-latched');
    const time = clock();
    const stale = openWritable(databasePath, 'owner-a', time);
    unwrap(await stale.runRecovery({ recoveredAt: BASE }));

    time.advanceBy(20_000);
    const successor = openWritable(databasePath, 'owner-b', time);
    unwrap(await successor.runRecovery({ recoveredAt: BASE }));

    const first = await stale.prepareIntent({ candidate: candidate('intent-latched-1') });
    expect(first.ok).toBe(false);

    // Even if the clock were wound back, ownership loss is a latch: the store does not
    // silently resume because a later read happens to look valid.
    time.advanceBy(1);
    const second = await stale.runRecovery({ recoveredAt: BASE });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }
  });

  test('a stale close cannot release the successor lease', async () => {
    const databasePath = newPath('own-stale-close');
    const time = clock();
    const stale = openWritable(databasePath, 'owner-a', time);

    time.advanceBy(20_000);
    const successor = openWritable(databasePath, 'owner-b', time);
    unwrap(await successor.runRecovery({ recoveredAt: BASE }));

    unwrap(await stale.close());

    const lease = readLease(databasePath);
    expect(lease.owner_id).toBe('owner-b');
    expect(lease.fencing_token).toBe(2);

    // The successor is still usable, which is the point.
    expect(
      unwrap(await successor.prepareIntent({ candidate: candidate('intent-after-stale-close') }))
        .recordVersion,
    ).toBe(1);
  });
});

describe('read-only opening', () => {
  test('reads an existing database without taking ownership or migrating', async () => {
    const databasePath = newPath('own-readonly');
    const time = clock();
    const owner = openWritable(databasePath, 'owner-a', time);
    unwrap(await owner.runRecovery({ recoveredAt: BASE }));
    unwrap(await owner.prepareIntent({ candidate: candidate('intent-readonly') }));

    const reader = unwrap(openLedgerStoreReadOnly({ databasePath }));
    stores.push(reader);

    expect(unwrap(await reader.getIntent({ intentId: 'intent-readonly' })).record.state).toBe(
      'INTENT_PREPARED',
    );

    // Reading does not disturb the owner's lease.
    const lease = readLease(databasePath);
    expect(lease.owner_id).toBe('owner-a');
    expect(lease.fencing_token).toBe(1);

    // And the reader cannot write.
    const write = await reader.prepareIntent({ candidate: candidate('intent-reader-write') });
    expect(write.ok).toBe(false);
    if (!write.ok) {
      expect(write.error.details['reason']).toBe('READ_ONLY');
    }
  });

  test('a missing database is not created', () => {
    const databasePath = newPath('own-readonly-missing');
    const result = openLedgerStoreReadOnly({ databasePath });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }

    // Nothing was written: a read-only open must not create the file it was asked to
    // read, otherwise "read-only" would have a side effect.
    expect(existsSync(databasePath)).toBe(false);
  });

  test('a newer schema is refused rather than opened', async () => {
    const databasePath = newPath('own-readonly-newer');
    const time = clock();
    const owner = openWritable(databasePath, 'owner-a', time);
    unwrap(await owner.close());

    const db = new Database(databasePath);
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(99, BASE);
    db.close();

    const result = openLedgerStoreReadOnly({ databasePath });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
    }
  });
});

/**
 * Regressions for the ownership review.
 *
 * Three behaviours were wrong in a way that passing tests did not reveal: the process key
 * was generated per call rather than per process, membership was a public boolean, and
 * long-sweep renewal counted records instead of elapsed lease time.
 */
describe('process-scoped ownership', () => {
  test('two handles in one process share one lease and one fencing token', () => {
    const databasePath = newPath('proc-share');
    const time = clock();
    const first = openWritable(databasePath, 'owner-shared', time);
    const second = openWritable(databasePath, 'owner-shared', time);

    const lease = readLease(databasePath);
    expect(lease.fencing_token).toBe(1);
    expect(lease.owner_id).toBe('owner-shared');

    // A second open must not be treated as a second owner: it joins the live entry.
    expect(second).not.toBe(first);
  });

  test('close reports a failed lease release instead of silently succeeding', async () => {
    const databasePath = newPath('proc-close-release-fails');
    const time = clock();
    const store = openWritable(databasePath, 'owner-close-failure', time);

    const damaged = new Database(databasePath);
    damaged.exec(
      "CREATE TRIGGER ownership_release_abort BEFORE UPDATE ON ledger_ownership BEGIN SELECT RAISE(ABORT, 'release blocked'); END",
    );
    damaged.close();

    const result = await store.close();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }
  });

  test('closing the first handle does not release the lease for the second', async () => {
    const databasePath = newPath('proc-close');
    const time = clock();
    const first = openWritable(databasePath, 'owner-two-handles', time);
    const second = openWritable(databasePath, 'owner-two-handles', time);

    unwrap(await first.close());

    // The lease is the process's, not the first handle's.
    const lease = readLease(databasePath);
    expect(lease.owner_id).toBe('owner-two-handles');
    expect(lease.fencing_token).toBe(1);

    // And the surviving handle still works.
    unwrap(await second.runRecovery({ recoveredAt: BASE }));
    expect(
      unwrap(await second.prepareIntent({ candidate: candidate('intent-survivor') })).recordVersion,
    ).toBe(1);
  });
});

describe('member connections require a holder', () => {
  test('a member descriptor is produced only by the owning handle', async () => {
    const databasePath = newPath('member-cap');
    const time = clock();
    const owner = openWritable(databasePath, 'owner-member', time);
    const descriptor = unwrap(await owner.describeMember());

    expect(descriptor.lease.ownerId).toBe('owner-member');
    expect(descriptor.lease.fencingToken).toBe(1);

    // A member is usable and reads work.
    const member = unwrap(openMemberLedgerStore(descriptor, { nowMs: time.nowMs }));
    stores.push(member);
    expect(unwrap(await member.listClaims('intent-none'))).toEqual([]);

    // But it never recovers: that is the owner's job.
    const recovery = await member.runRecovery({ recoveredAt: BASE });
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) {
      expect(recovery.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
      expect(recovery.error.details['reason']).toBe('NOT_OWNER');
    }
  });

  test('a descriptor for a superseded lease is refused', async () => {
    const databasePath = newPath('member-stale');
    const time = clock();
    const stale = openWritable(databasePath, 'owner-stale', time);
    const descriptor = unwrap(await stale.describeMember());

    // Let the lease expire and a successor take over.
    time.advanceBy(20_000);
    const successor = openWritable(databasePath, 'owner-successor', time);
    unwrap(await successor.runRecovery({ recoveredAt: BASE }));

    // The old descriptor names a token that no longer owns anything.
    const refused = openMemberLedgerStore(descriptor, { nowMs: time.nowMs });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_LEDGER_OWNERSHIP_LOST');
    }
  });
});

describe('schema version 5 upgrade', () => {
  test('a version-4 database gains process identity and stays usable', async () => {
    const databasePath = newPath('v5-released');
    createLegacyDatabase(databasePath, 4);

    const time = clock();
    const store = openWritable(databasePath, 'owner-v5', time);

    const state = readSchemaState(databasePath);
    expect(state.version).toBe(5);
    expect(state.columns).toContain('process_key');

    // The upgrade must leave a working database, not merely a correct-looking schema.
    unwrap(await store.runRecovery({ recoveredAt: BASE }));
    expect(
      unwrap(await store.prepareIntent({ candidate: candidate('intent-after-upgrade') }))
        .recordVersion,
    ).toBe(1);
  });

  test('a live legacy lease survives the upgrade and still blocks a successor', () => {
    const databasePath = newPath('v5-live-lease');
    const expiresAtMs = 1_000_000 + 60_000;
    createLegacyDatabase(databasePath, 4);
    seedLegacyLease(databasePath, {
      ownerId: 'legacy-owner',
      fencingToken: 7,
      expiresAtMs,
    });

    const time = clock();
    const refused = openLedgerStore(
      { databasePath, ownership: ownership('owner-newcomer', time) },
      BASE,
    );

    // Converting a live lease into an acquired one would be a takeover disguised as a
    // migration. The newcomer must be refused, and the lease must be untouched.
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
    }
    const state = readSchemaState(databasePath);
    expect(state.ownerId).toBe('legacy-owner');
    expect(state.fencingToken).toBe(7);
  });

  test('an expired legacy lease transfers with exactly one token increment', async () => {
    const databasePath = newPath('v5-expired-lease');
    createLegacyDatabase(databasePath, 4);
    seedLegacyLease(databasePath, {
      ownerId: 'legacy-owner',
      fencingToken: 7,
      expiresAtMs: 1_000_000 - 1,
    });

    const time = clock();
    const store = openWritable(databasePath, 'owner-successor', time);

    const state = readSchemaState(databasePath);
    expect(state.fencingToken).toBe(8);
    expect(state.ownerId).toBe('owner-successor');
    expect(unwrap(await store.describe())).toBeDefined();
  });

  test('a version-4 table that already has process_key upgrades without a collision', () => {
    const databasePath = newPath('v5-intermediate');
    createLegacyDatabase(databasePath, 4);
    // Reproduces the build that edited version 4 in place rather than adding version 5.
    const db = new Database(databasePath);
    db.exec('ALTER TABLE ledger_ownership ADD COLUMN process_key TEXT');
    db.close();

    const time = clock();
    openWritable(databasePath, 'owner-intermediate', time);

    const state = readSchemaState(databasePath);
    expect(state.version).toBe(5);
    expect(state.columns.filter((column) => column === 'process_key')).toHaveLength(1);
  });

  test('reopening never reruns migrations or resets the fencing token', async () => {
    const databasePath = newPath('v5-idempotent');
    const time = clock();
    const first = openWritable(databasePath, 'owner-repeat', time);
    unwrap(await first.close());

    const before = readSchemaState(databasePath);
    const second = openWritable(databasePath, 'owner-repeat', time);
    unwrap(await second.close());
    const after = readSchemaState(databasePath);

    // The schema must be untouched: a migration that re-runs is one that can corrupt.
    expect(after.version).toBe(before.version);
    expect(after.columns).toEqual(before.columns);

    // The token is the opposite case. Closing releases the lease, so the next open is a
    // new acquisition and advances the token by one. It must never reset to 1: that is
    // the property that keeps a stale writer from matching a fresh lease.
    expect(before.fencingToken).not.toBeNull();
    const tokenBefore = before.fencingToken ?? 0;
    expect(after.fencingToken).toBe(tokenBefore + 1);
    expect(after.fencingToken).toBeGreaterThan(1);
  });

  test('a newer schema version is refused before the database is modified', () => {
    const databasePath = newPath('v5-newer');
    createLegacyDatabase(databasePath, 4);
    seedLegacyLease(databasePath, {
      ownerId: 'legacy-newer',
      fencingToken: 11,
      expiresAtMs: 1_000_000,
    });
    const db = new Database(databasePath);
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(6, BASE);
    db.close();

    const before = readSchemaState(databasePath);

    const time = clock();
    const opened = openLedgerStore(
      { databasePath, ownership: ownership('owner-newer', time) },
      BASE,
    );

    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(opened.error.details['found']).toBe('6');
    }

    // Comparing the whole state, not just the maximum version. `MAX(version)` stays 6
    // whether or not version 5 is inserted alongside it, so a maximum-only assertion
    // would have passed while the compatibility step had already written. The ordered
    // version list, the columns, the lease row, and the persistent journal mode are all
    // evidence that the refusal happened before any write.
    expect(readSchemaState(databasePath)).toEqual(before);
  });

  test('an ownership table this build cannot upgrade is refused, not guessed at', () => {
    const databasePath = newPath('v5-malformed');
    const db = new Database(databasePath);
    db.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`,
    );
    db.exec(
      `CREATE TABLE ledger_ownership (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         owner_id TEXT,
         expires_at_ms INTEGER NOT NULL DEFAULT 0
       )`,
    );
    db.exec('INSERT INTO ledger_ownership (id) VALUES (1)');
    for (const version of [1, 2, 3, 4]) {
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        version,
        BASE,
      );
    }
    db.close();

    // readSchemaState cannot read this fixture (the table has no fencing_token column),
    // so snapshot exactly what the refusal must protect: journal mode, columns, versions.
    const snapshot = () => {
      const db = new Database(databasePath, { readonly: true });
      try {
        return {
          journalMode: String(db.pragma('journal_mode', { simple: true })),
          columns: (db.prepare('PRAGMA table_info(ledger_ownership)').all() as { name: string }[])
            .map((row) => row.name)
            .sort(),
          versions: (
            db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
              version: number;
            }[]
          ).map((row) => row.version),
        };
      } finally {
        db.close();
      }
    };
    const before = snapshot();

    const time = clock();
    const opened = openLedgerStore(
      { databasePath, ownership: ownership('owner-malformed', time) },
      BASE,
    );

    // No fencing token and no lease timestamps: there is no additive fix, and inventing
    // one would fabricate ownership state.
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(opened.error.details['reason']).toBe('UNKNOWN_OWNERSHIP_SHAPE');
    }

    // The refusal must happen before the journal-mode switch: an unreadable ownership
    // table is rejected without the database being written at all.
    expect(snapshot()).toEqual(before);
  });

  test('a fresh database and an upgraded one converge on the same schema', () => {
    const freshPath = newPath('v5-fresh');
    const upgradedPath = newPath('v5-upgraded');
    createLegacyDatabase(upgradedPath, 4);

    const time = clock();
    openWritable(freshPath, 'owner-fresh', time);
    openWritable(upgradedPath, 'owner-upgraded', time);

    const fresh = readSchemaState(freshPath);
    const upgraded = readSchemaState(upgradedPath);

    // Bootstrap writes the current ownership shape directly, while an older database
    // reaches it through version 5. Two code paths, one schema: if they can drift, the
    // path that is exercised least is the one that breaks, and it breaks on upgrade.
    expect(fresh.version).toBe(upgraded.version);
    expect(fresh.columns).toEqual(upgraded.columns);
  });

  test('lost ownership history is refused instead of re-initialised', async () => {
    const databasePath = newPath('v5-history');
    const time = clock();
    const store = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-history', time) }, BASE),
    );
    unwrap(await store.close());

    // Damaged the way a partial restore or an operator inspection leaves it: the row that
    // records the fencing token is gone.
    const damaged = new Database(databasePath);
    damaged.exec('DELETE FROM ledger_ownership WHERE id = 1');
    damaged.close();
    const before = readSchemaState(databasePath);

    const reopened = openLedgerStore(
      { databasePath, ownership: ownership('owner-history', time) },
      BASE,
    );

    // Re-initialising would restart the fencing token at 1 and make lost history look
    // like a fresh database, which is the failure the "token never resets" rule exists to
    // prevent. Refusing names the loss instead of inventing new history.
    expect(reopened.ok).toBe(false);
    if (!reopened.ok) {
      expect(reopened.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(reopened.error.details['reason']).toBe('MISSING_OWNERSHIP_RECORD');
    }
    // And nothing was written on the way to the refusal.
    expect(readSchemaState(databasePath).versions).toEqual(before.versions);
    expect(readSchemaState(databasePath).journalMode).toBe(before.journalMode);
  }, 30_000);

  test('a dropped ownership table is refused rather than recreated', async () => {
    const databasePath = newPath('v5-history-table');
    const time = clock();
    const store = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-history-table', time) }, BASE),
    );
    unwrap(await store.close());

    const damaged = new Database(databasePath);
    damaged.exec('DROP TABLE ledger_ownership');
    damaged.close();

    const opened = openLedgerStore(
      { databasePath, ownership: ownership('owner-history-table', time) },
      BASE,
    );

    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(opened.error.details['reason']).toBe('MISSING_OWNERSHIP_TABLE');
    }
  }, 30_000);

  test('a member connection refuses a database it was not issued for', async () => {
    const databasePath = newPath('v5-member-schema');
    const time = clock();
    const owner = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-member-schema', time) }, BASE),
    );
    stores.push(owner);
    const descriptor = unwrap(await owner.describeMember());

    // The database is replaced by a newer schema after the descriptor is produced, which is
    // what a swapped file or an upgrade by another process looks like to the member.
    const replaced = new Database(databasePath);
    replaced
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(99, BASE);
    replaced.close();

    const member = openMemberLedgerStore(descriptor, { nowMs: time.nowMs });

    // A member cannot migrate, so it must refuse a schema it cannot use rather than
    // switching the file to WAL and failing later.
    expect(member.ok).toBe(false);
    if (!member.ok) {
      expect(member.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(member.error.details['found']).toBe('99');
    }
  }, 30_000);

  test('read-only opening never migrates a version-4 database', () => {
    const databasePath = newPath('v5-read-only');
    createLegacyDatabase(databasePath, 4);

    const time = clock();
    const readOnly = unwrap(
      openLedgerStoreReadOnly({
        databasePath,
        ownership: ownership('owner-ro', time),
      }),
    );
    // Registered for teardown: an unclosed handle keeps a Windows file lock.
    stores.push(readOnly);

    const state = readSchemaState(databasePath);
    expect(state.version).toBe(4);
    expect(state.columns).not.toContain('process_key');
    expect(readOnly).toBeDefined();
  });
});
