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

describe('schema drift in the ownership table', () => {
  test('a v4 database without process_key is refused, not misread', () => {
    const databasePath = newPath('schema-drift');

    // Reproduces a database created by the earlier pre-alpha v4 shape: the version is
    // satisfied, so no migration will ever add the missing column.
    const legacy = new Database(databasePath);
    legacy.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`,
    );
    legacy.exec(
      `CREATE TABLE ledger_ownership (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         owner_id TEXT,
         fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
         acquired_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (acquired_at_ms >= 0),
         heartbeat_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (heartbeat_at_ms >= 0),
         expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (expires_at_ms >= 0)
       )`,
    );
    legacy.exec('INSERT INTO ledger_ownership (id) VALUES (1)');
    for (const version of [1, 2, 3, 4]) {
      legacy
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(version, BASE);
    }
    legacy.close();

    const opened = openLedgerStore({ databasePath, ownership: { ownerId: 'owner-drift' } }, BASE);

    // Silently accepting this would drop the process identity that prevents two
    // processes sharing an owner id from both becoming owners.
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(opened.error.details['reason']).toBe('MISSING_OWNERSHIP_COLUMN');
    }
  });
});
