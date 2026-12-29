/**
 * Ownership under real process contention.
 *
 * The acceptance property for this phase is "exactly one owner", and a single process
 * cannot demonstrate it: one process serialises itself for free. These tests spawn real
 * children against one database file.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerStore } from '@safepulse/ledger';
import Database from 'better-sqlite3';

import { collectOwnershipResults, createWorkspace } from './support/process-harness.js';

const APPLIED_AT = '2026-06-01T10:00:00Z';
const TTL_MS = 60_000;
const HEARTBEAT_MS = 5_000;

const workspaces: ReturnType<typeof createWorkspace>[] = [];
const stores: LedgerStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const workspace of workspaces.splice(0)) {
    workspace.cleanup();
  }
});

function workspace(): ReturnType<typeof createWorkspace> {
  const space = createWorkspace();
  workspaces.push(space);
  return space;
}

function configs(
  space: ReturnType<typeof createWorkspace>,
  count: number,
): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    dbPath: space.dbPath,
    ownerId: `owner-race-${String(index).padStart(4, '0')}`,
    ttlMs: TTL_MS,
    heartbeatIntervalMs: HEARTBEAT_MS,
    appliedAt: APPLIED_AT,
  }));
}

function leaseRow(space: ReturnType<typeof createWorkspace>): {
  owner_id: string | null;
  fencing_token: number;
} {
  const db = new Database(space.dbPath, { readonly: true });
  const row = db
    .prepare('SELECT owner_id, fencing_token FROM ledger_ownership WHERE id = 1')
    .get() as { owner_id: string | null; fencing_token: number };
  db.close();
  return row;
}

describe('ownership race', () => {
  test('eight processes opening one fresh database produce exactly one owner', async () => {
    const space = workspace();
    const workers = 8;
    const { events } = await collectOwnershipResults(
      'ownership-worker.mjs',
      configs(space, workers),
    );

    const owners = events.filter((event) => event.event === 'OWNER');
    const refused = events.filter((event) => event.event === 'REFUSED');

    expect(owners, 'exactly one process may own the database').toHaveLength(1);
    expect(refused).toHaveLength(workers - 1);

    // Losers are refused either because they observed the held lease or because the winner
    // still held the write lock when they tried, exhausting their busy budget
    // (ADR 0004: both codes mean "you are not the owner"). Which one surfaces is a
    // scheduling artifact under eight-way contention on a loaded runner, not a
    // difference in outcome: the winner is still unique, and the fencing token is still 1.
    // packages/ledger/test/recovery/schema-upgrade.test.ts accepts the same pair.
    for (const loser of refused) {
      expect(['E_LEDGER_OWNERSHIP_HELD', 'E_LEDGER_BUSY']).toContain(loser['code']);
    }

    const lease = leaseRow(space);
    expect(lease.owner_id).toBe(owners[0]?.['ownerId']);
    expect(lease.fencing_token).toBe(1);
  });

  test('a later owner after the first exits receives a higher fencing token', async () => {
    const space = workspace();
    const first = openLedgerStore(
      {
        databasePath: space.dbPath,
        ownership: { ownerId: 'owner-first', ttlMs: TTL_MS, heartbeatIntervalMs: HEARTBEAT_MS },
      },
      APPLIED_AT,
    );
    const store = first.ok ? first.value : null;
    if (store === null) {
      throw new Error(`first open failed: ${first.ok ? 'unknown' : first.error.code}`);
    }
    stores.push(store);
    await store.runRecovery({ recoveredAt: APPLIED_AT });
    await store.close();
    stores.pop();

    expect(leaseRow(space).fencing_token).toBe(1);

    const second = openLedgerStore(
      {
        databasePath: space.dbPath,
        ownership: { ownerId: 'owner-second', ttlMs: TTL_MS, heartbeatIntervalMs: HEARTBEAT_MS },
      },
      APPLIED_AT,
    );
    expect(second.ok).toBe(true);
    if (second.ok) {
      stores.push(second.value);
    }
    expect(leaseRow(space).fencing_token).toBe(2);
  });

  test('processes racing for a released lease produce one owner and one token increment', async () => {
    const space = workspace();

    // Seed a free row: one full acquire/release cycle leaves owner NULL and token 1.
    const seed = openLedgerStore(
      {
        databasePath: space.dbPath,
        ownership: { ownerId: 'owner-seed', ttlMs: TTL_MS, heartbeatIntervalMs: HEARTBEAT_MS },
      },
      APPLIED_AT,
    );
    if (!seed.ok) {
      throw new Error(`seed open failed: ${seed.error.code}`);
    }
    const seedStore = seed.value;
    await seedStore.runRecovery({ recoveredAt: APPLIED_AT });
    await seedStore.close();
    const seeded = leaseRow(space);
    expect(seeded.owner_id).toBeNull();
    expect(seeded.fencing_token).toBe(1);

    const workers = 6;
    const { events } = await collectOwnershipResults(
      'ownership-worker.mjs',
      configs(space, workers),
    );

    const owners = events.filter((event) => event.event === 'OWNER');
    const refused = events.filter((event) => event.event === 'REFUSED');
    expect(owners, 'exactly one process may take the released lease').toHaveLength(1);
    expect(refused).toHaveLength(workers - 1);
    for (const loser of refused) {
      expect(['E_LEDGER_OWNERSHIP_HELD', 'E_LEDGER_BUSY']).toContain(loser['code']);
    }

    // The token moves exactly once: the seed acquisition took 1, the race winner 2.
    const lease = leaseRow(space);
    expect(lease.owner_id).toBe(owners[0]?.['ownerId']);
    expect(lease.fencing_token).toBe(2);
  });
});
