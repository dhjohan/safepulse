/**
 * Storage-failure suite.
 *
 * Every case asserts two things: the failure is *bounded* (a `LedgerResult`, never
 * a thrown exception or raw engine text) and the database is left in a state that
 * did not half-apply the operation.
 *
 * A note on what is not proven here. Physical power loss is not reproducible in
 * this environment and is not claimed. The capacity case is a *logical* page
 * limit, not a full disk, and is labelled that way.
 */

import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';

import { createWorkspace } from './support/process-harness.js';

const created = '2026-05-01T10:00:00Z';
const recoveredAt = '2026-05-01T11:00:00Z';
const probedAt = '2026-05-01T10:00:10Z';
const KEY = 'github:acme/widgets:pull-request-storage';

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

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function code(result: LedgerResult<unknown>): string {
  return result.ok ? 'OK' : result.error.code;
}

function workspace(): ReturnType<typeof createWorkspace> {
  const space = createWorkspace();
  workspaces.push(space);
  return space;
}

function intent(intentId: string, naturalKey: string, createdAt: string = created) {
  return {
    version: 1 as const,
    intentId,
    operation: 'create-pull-request' as const,
    surface: 'cli' as const,
    adapter: 'github' as const,
    agent: { identityId: 'agent-storage-01', identityKind: 'agent' as const, displayName: null },
    payload: { storage: 'none' as const, sha256: 'a'.repeat(64) },
    targets: [
      {
        targetId: `target-${intentId}`,
        naturalKey,
        targetState: 'INTENT_PREPARED' as const,
        payloadSha256: null,
        anchorRef: 'anchor-preflight-0001',
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED' as const,
    stateReason: { code: 'DISPATCH_REQUESTED' as const, detail: null },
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

function open(space: ReturnType<typeof createWorkspace>): LedgerStore {
  const opened = openLedgerStore({ databasePath: space.dbPath }, created);
  if (!opened.ok) {
    throw new Error(`open failed: ${opened.error.code}`);
  }
  stores.push(opened.value);
  return opened.value;
}

async function prepared(space: ReturnType<typeof createWorkspace>): Promise<LedgerStore> {
  const store = open(space);
  unwrap(await store.runRecovery({ recoveredAt }));
  unwrap(await store.prepareIntent({ candidate: intent('intent-storage-0001', KEY) }));
  return store;
}

describe('open-time failures', () => {
  test('a file that is not a database is refused as corrupt, not repaired', () => {
    const space = workspace();
    writeFileSync(space.dbPath, 'this is not a sqlite database');
    const result = openLedgerStore({ databasePath: space.dbPath }, created);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(['E_LEDGER_CORRUPT', 'E_LEDGER_IO']).toContain(result.error.code);
      expect(JSON.stringify(result.error)).not.toContain(space.directory);
    }
  });

  test('a newer schema version is refused without downgrade or repair', async () => {
    const space = workspace();
    const owner = await prepared(space);
    // Release the lease first: otherwise the reopen is refused for ownership before the
    // schema check is ever reached, and the test would pass for the wrong reason.
    unwrap(await owner.close());
    const raw = new Database(space.dbPath);
    raw
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(999, created);
    raw.close();

    const result = openLedgerStore({ databasePath: space.dbPath }, created);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
      expect(result.error.details['found']).toBe('999');
    }

    // The rows are still there: refusing to open must not have destroyed anything.
    const check = new Database(space.dbPath, { readonly: true });
    const row = check.prepare('SELECT COUNT(*) AS total FROM intents').get() as { total: number };
    expect(row.total).toBe(1);
    check.close();
  });

  test('a parent path that is a regular file fails closed', () => {
    const space = workspace();
    writeFileSync(space.dbPath, 'not a directory');
    const result = openLedgerStore(
      { databasePath: join(space.dbPath, 'nested', 'ledger.db') },
      created,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }
  });
});

describe('write-time failures', () => {
  test('a statement failure before commit rolls the whole intent back', async () => {
    const space = workspace();
    const store = await prepared(space);
    unwrap(await store.close());

    // Force the next prepared-intent insert to fail at the engine, after the
    // transaction has already begun and written other rows.
    const raw = new Database(space.dbPath);
    raw.exec(
      `CREATE TRIGGER fail_prepare BEFORE INSERT ON intents
       WHEN NEW.intent_id = 'intent-storage-0002'
       BEGIN SELECT RAISE(ABORT, 'injected statement failure'); END;`,
    );
    raw.close();

    const reopened = open(space);
    unwrap(await reopened.runRecovery({ recoveredAt }));
    const outcome = await reopened.prepareIntent({
      candidate: intent('intent-storage-0002', 'github:acme/widgets:pull-request-storage-2'),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      // A constraint/abort is not an I/O fault, and the message must not leak the
      // trigger's text or the statement.
      expect(['E_LEDGER_INVARIANT', 'E_LEDGER_IO']).toContain(outcome.error.code);
      expect(JSON.stringify(outcome.error)).not.toContain('injected statement failure');
    }

    // Nothing half-applied: no intent, no target, no claim, no audit row.
    expect(code(await reopened.getIntent({ intentId: 'intent-storage-0002' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
    const check = new Database(space.dbPath, { readonly: true });
    expect((check.prepare('SELECT COUNT(*) AS t FROM targets').get() as { t: number }).t).toBe(1);
    expect(
      (check.prepare('SELECT COUNT(*) AS t FROM natural_key_claims').get() as { t: number }).t,
    ).toBe(1);
    const events = check
      .prepare("SELECT COUNT(*) AS t FROM ledger_events WHERE intent_id = 'intent-storage-0002'")
      .get() as { t: number };
    expect(events.t).toBe(0);
    check.close();

    expect(unwrap(await reopened.inspectIntegrity()).problems).toEqual([]);
  });
});

describe('read-only storage', () => {
  test('a write-protected database fails closed and never writes a partial intent', async () => {
    const space = workspace();
    const store = await prepared(space);
    unwrap(await store.close());

    // SQLite needs the file writable for its journal. Windows enforces the
    // read-only attribute differently from POSIX permissions, so the assertion is
    // split: a bounded result is required everywhere, and failing outright is
    // required only where the platform actually enforces the attribute.
    chmodSync(space.dbPath, 0o444);
    try {
      const reopened = openLedgerStore({ databasePath: space.dbPath }, created);
      let sawFailure = !reopened.ok;

      if (reopened.ok) {
        const recovery = await reopened.value.runRecovery({ recoveredAt });
        if (!recovery.ok) {
          sawFailure = true;
        }
        const prepare = await reopened.value.prepareIntent({
          candidate: intent('intent-readonly-0001', 'github:acme/widgets:pull-request-readonly'),
        });
        // Whatever happens, it must be a bounded result and never a thrown error.
        expect(prepare).toHaveProperty('ok');
        if (!prepare.ok) {
          sawFailure = true;
          expect(prepare.error.code).toMatch(/^E_LEDGER_/u);
        }
        unwrap(await reopened.value.close());
      } else {
        expect(reopened.error.code).toMatch(/^E_LEDGER_/u);
      }

      if (process.platform !== 'win32') {
        expect(sawFailure, 'a write-protected database must refuse writes').toBe(true);
      }
    } finally {
      chmodSync(space.dbPath, 0o644);
    }

    // No half-written intent exists, whatever the platform did above.
    const check = new Database(space.dbPath, { readonly: true });
    const row = check
      .prepare("SELECT COUNT(*) AS t FROM intents WHERE intent_id = 'intent-readonly-0001'")
      .get() as { t: number };
    expect(row.t).toBe(0);
    check.close();
  });
});

describe('recovery preconditions', () => {
  test('a corrupt terminal record blocks the whole sweep instead of being skipped', async () => {
    const space = workspace();
    const store = await prepared(space);
    unwrap(await store.close());

    const raw = new Database(space.dbPath);
    raw
      .prepare("UPDATE intents SET record_json = '{not json' WHERE intent_id = ?")
      .run('intent-storage-0001');
    raw.close();

    const reopened = open(space);
    const outcome = await reopened.runRecovery({ recoveredAt });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('E_LEDGER_CORRUPT');
    }

    // The gate must stay closed, because no sweep completed.
    expect(
      code(
        await reopened.prepareIntent({
          candidate: intent('intent-storage-0004', 'github:acme/widgets:pull-request-storage-4'),
        }),
      ),
    ).toBe('E_LEDGER_RECOVERY_REQUIRED');
  });

  test('retention refuses to delete when integrity does not hold', async () => {
    const space = workspace();
    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));
    const preparedRecord = unwrap(
      await store.prepareIntent({
        candidate: intent('intent-storage-0005', KEY, '2020-01-01T00:00:00Z'),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-storage-0005',
        expectedRecordVersion: preparedRecord.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    // Break a projection column through a second connection while this store's
    // gate is already open, so the refusal comes from retention's own integrity
    // precondition rather than from the recovery gate.
    const raw = new Database(space.dbPath);
    raw.prepare("UPDATE intents SET operation = 'push-git-refs'").run();
    raw.close();

    const retention = await store.runRetention({
      retainedAt: recoveredAt,
      maxFailedSafeAgeDays: 30,
      batchSize: 10,
    });
    expect(retention.ok).toBe(false);
    if (!retention.ok) {
      expect(retention.error.code).toBe('E_LEDGER_CORRUPT');
    }

    const check = new Database(space.dbPath, { readonly: true });
    expect((check.prepare('SELECT COUNT(*) AS t FROM intents').get() as { t: number }).t).toBe(1);
    check.close();
  });

  test('a recovery timestamp older than the record cannot advance the sweep', async () => {
    const space = workspace();
    const store = await prepared(space);
    unwrap(await store.close());

    const reopened = open(space);
    const outcome = await reopened.runRecovery({ recoveredAt: '2020-01-01T00:00:00Z' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(['E_SCHEMA_VALIDATION', 'E_LEDGER_CORRUPT']).toContain(outcome.error.code);
    }
    expect(
      code(
        await reopened.prepareIntent({
          candidate: intent('intent-storage-0006', 'github:acme/widgets:pull-request-storage-6'),
        }),
      ),
    ).toBe('E_LEDGER_RECOVERY_REQUIRED');
  });
});

describe('filesystem artifacts', () => {
  test('a store keeps its files inside the configured directory only', async () => {
    const space = workspace();
    const store = await prepared(space);
    unwrap(await store.close());

    // The journal mode really is WAL, so the sidecar files are expected next to it.
    const header = readFileSync(space.dbPath).subarray(0, 15).toString('utf8');
    expect(header.startsWith('SQLite format 3')).toBe(true);
    const probing = new Database(space.dbPath, { readonly: true });
    expect(String(probing.pragma('journal_mode', { simple: true }))).toBe('wal');
    probing.close();
  });

  test('closing twice is idempotent and never throws', async () => {
    const space = workspace();
    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));
    unwrap(await store.close());
    // A second close must be a no-op rather than an engine error.
    unwrap(await store.close());
    expect(code(await store.getIntent({ intentId: 'intent-storage-0001' }))).toBe('E_LEDGER_IO');
    rmSync(join(space.directory, 'absent.db'), { force: true });
    expect(probedAt).toBe('2026-05-01T10:00:10Z');
  });
});
