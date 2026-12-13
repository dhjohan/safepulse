/**
 * Schema-version-5 upgrade under real contention, and across crash boundaries.
 *
 * The upgrade adds a column to the table the lease lives in, before ownership is
 * acquired. That is a narrow window with two ways to go wrong: two processes upgrading at
 * once, and a process dying between the compatibility commit and acquisition. Both are
 * measured here rather than reasoned about, because the property at stake is "no second
 * owner and no reset token" — and a single process serialises itself for free.
 *
 * Crash boundaries are exercised two ways, and the difference is deliberate:
 *
 * - the concurrency test runs **real processes**, so a genuine lock race occurs;
 * - the crash tests assert on **reachable on-disk states**, because the compatibility
 *   transaction is internal and adding a test-only branch to production code to `exit()`
 *   from inside it would weaken the very code under test.
 *
 * Scope, stated plainly so nobody infers more: these tests prove the system recovers from
 * the states a crash leaves behind. They do **not** kill a process inside
 * `openLedgerStore`. Genuine abrupt-termination coverage of that window depends on
 * injectable fault points, which is tracked with the other unproven commit faults.
 */

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerStore } from '@safepulse/ledger';

import {
  createLegacyDatabase,
  readSchemaState,
  seedLegacyLease,
} from '../support/legacy-schema.js';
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
  const space = createWorkspace('safepulse-upgrade-');
  workspaces.push(space);
  return space;
}

describe('concurrent upgrade of one legacy database', () => {
  test('exactly one process owns it, and every process sees version 5', async () => {
    const space = workspace();
    createLegacyDatabase(space.dbPath, 4);

    const workers = 6;
    const configs = Array.from({ length: workers }, (_, index) => ({
      dbPath: space.dbPath,
      ownerId: `owner-upgrade-${String(index).padStart(4, '0')}`,
      ttlMs: TTL_MS,
      heartbeatIntervalMs: HEARTBEAT_MS,
      appliedAt: APPLIED_AT,
    }));

    const { events } = await collectOwnershipResults('ownership-worker.mjs', configs);

    const owners = events.filter((event) => event.event === 'OWNER');
    const refused = events.filter((event) => event.event === 'REFUSED');

    // Two owners would mean the compatibility step had broken apart the arbitration.
    expect(owners).toHaveLength(1);
    expect(refused).toHaveLength(workers - 1);

    // A loser is either told the lease is held, or told the database was busy. Both are
    // bounded startup refusals that return no usable owner handle. Pinning a single code
    // made the test flaky rather than strict: under load a losing upgrade can exhaust its
    // busy budget before it ever reads the lease.
    //
    // An error code is not evidence of absence. `E_LEDGER_BUSY` says no store was handed
    // back; it does not say no ownership row was touched. What proves that is the state
    // assertions below — one owner, token exactly 1 — not the error itself.
    for (const event of refused) {
      expect(['E_LEDGER_OWNERSHIP_HELD', 'E_LEDGER_BUSY']).toContain(event['code']);
    }

    const state = readSchemaState(space.dbPath);
    expect(state.version).toBe(5);
    expect(state.columns).toContain('process_key');
    // The row started at token 0, so one acquisition means exactly 1. A duplicate
    // upgrade that re-bootstrapped would show a higher value.
    expect(state.fencingToken).toBe(1);
    expect(state.ownerId).toBe(owners[0]?.['ownerId']);
    expect(state.processKey).not.toBeNull();
  }, 180_000);
});

describe('crash boundaries around the compatibility commit', () => {
  test('a rolled-back upgrade leaves a coherent version-4 database', () => {
    const space = workspace();
    createLegacyDatabase(space.dbPath, 4);

    // Simulates dying before the compatibility commit. SQLite rolls DDL back with the
    // transaction, so the reachable on-disk state is the untouched version-4 database.
    const crashing = new Database(space.dbPath);
    crashing.exec('BEGIN IMMEDIATE');
    crashing.exec('ALTER TABLE ledger_ownership ADD COLUMN process_key TEXT');
    crashing.exec('ROLLBACK');
    crashing.close();

    const beforeUpgrade = readSchemaState(space.dbPath);
    expect(beforeUpgrade.version).toBe(4);
    expect(beforeUpgrade.columns).not.toContain('process_key');

    // The next opener must upgrade cleanly rather than inherit a half-applied change.
    const store = openLedgerStore(
      {
        databasePath: space.dbPath,
        ownership: {
          ownerId: 'owner-after-rollback',
          ttlMs: TTL_MS,
          heartbeatIntervalMs: HEARTBEAT_MS,
        },
      },
      APPLIED_AT,
    );
    if (!store.ok) {
      throw new Error(`expected the upgrade to reopen, received ${store.error.code}`);
    }
    stores.push(store.value);
    const afterUpgrade = readSchemaState(space.dbPath);
    expect(afterUpgrade.version).toBe(5);
    expect(afterUpgrade.fencingToken).toBe(1);
  }, 60_000);

  test('a crash after the commit but before acquisition preserves a live legacy lease', () => {
    const space = workspace();
    createLegacyDatabase(space.dbPath, 4);
    const expiresAtMs = 1_000_000 + 60_000;
    seedLegacyLease(space.dbPath, {
      ownerId: 'legacy-holder',
      fencingToken: 9,
      expiresAtMs,
    });

    // Reproduces the state left by a process that committed version 5 and then died
    // before acquiring: the schema is upgraded and the old lease is still live.
    const crashed = new Database(space.dbPath);
    crashed.exec('ALTER TABLE ledger_ownership ADD COLUMN process_key TEXT');
    crashed
      .prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(5, APPLIED_AT);
    crashed.close();

    const midState = readSchemaState(space.dbPath);
    expect(midState.version).toBe(5);
    expect(midState.ownerId).toBe('legacy-holder');
    expect(midState.fencingToken).toBe(9);

    // The upgrade must not have been a takeover. A newcomer is still refused, and the
    // commit boundary does not make the lease acquirable.
    const newcomer = openLedgerStore(
      {
        databasePath: space.dbPath,
        ownership: {
          ownerId: 'owner-after-commit',
          ttlMs: TTL_MS,
          heartbeatIntervalMs: HEARTBEAT_MS,
          // The seeded lease is stamped against this clock. Judging it with the real
          // clock would make it long expired and turn this into an acquisition test.
          nowMs: () => 1_000_000,
        },
      },
      APPLIED_AT,
    );
    expect(newcomer.ok).toBe(false);
    if (!newcomer.ok) {
      expect(newcomer.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
    }

    const afterRefusal = readSchemaState(space.dbPath);
    // Nothing fabricated, nothing reset: the lease is byte-for-byte the legacy one.
    expect(afterRefusal.ownerId).toBe('legacy-holder');
    expect(afterRefusal.fencingToken).toBe(9);
    expect(afterRefusal.processKey).toBeNull();
  }, 60_000);
});
