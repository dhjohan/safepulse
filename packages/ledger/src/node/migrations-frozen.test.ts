/**
 * Shipped migrations are frozen.
 *
 * A migration that has been merged is a historical fact, not a draft. Editing one in place
 * makes a single version number describe two different shapes, which silently removes the
 * one thing an older build relies on: the ability to tell whether it understands a database.
 * That defect was shipped once already, and it was only found by building the previous
 * commit and opening a database with it.
 *
 * This test exists so the next occurrence is a red test rather than a review miss. The
 * digests below are of the **merged** definitions. Updating one is a deliberate act that
 * requires a new migration version instead, which is exactly the friction intended.
 *
 * Two mechanisms, because one is not enough:
 *
 * - statements are hashed **exactly**, so reformatting a shipped migration fails. A
 *   whitespace-normalised digest would let a restatement through, and a restatement that
 *   reads identically is not the same history.
 * - an `apply` migration has no statements to hash, so version 5 additionally carries a
 *   behaviour manifest: what it does to a database, asserted directly against the
 *   definition rather than through the open path, so the open path cannot mask it.
 */

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  LEDGER_MIGRATIONS,
  PROCESS_KEY_MIGRATION_VERSION,
  SUPPORTED_SCHEMA_VERSION,
} from './migrations.js';

/**
 * SHA-256 of each shipped migration's statements, in order and verbatim.
 *
 * Statements are separated by a NUL so that moving text between statements changes the
 * digest rather than cancelling out.
 */
const FROZEN = new Map<number, string>([
  [1, '2b8e7b6148a9687559ee57c6c78f323f9c50c7fed81ce21f2f738ee41d2d4dc1'],
  [2, '0fb4f782423345edeb67c24fcd76c13beb3ecbd67ea29dc04b4456e18b578027'],
  [3, 'f0799a5cba3cfe5bd06064198156c53b55bfe5c08694c547b7959a7a0fc5f62a'],
  [4, '3d18ee06418618e096fc16e64bc172ba524755096169aa9c9aad58c32ae51f07'],
  [5, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
]);

/**
 * The highest frozen version.
 *
 * Versions above this are free to change from their first merge until the next one, so
 * the freeze list is extended when a migration has actually shipped.
 */
const HIGHEST_FROZEN = 5;

function digestOf(version: number): string {
  const migration = LEDGER_MIGRATIONS.find((entry) => entry.version === version);
  expect(migration, `migration ${String(version)} is missing`).toBeDefined();
  const hash = createHash('sha256');
  for (const statement of migration?.statements ?? []) {
    hash.update(statement);
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/**
 * A database carrying every migration up to `version`, statements only.
 *
 * Callbacks are not replayed here: this builds the *shape* a version-4 build leaves
 * behind, which is what the behaviour manifest runs against.
 */
function databaseWithVersion(version: number): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-frozen-'));
  directories.push(directory);
  const databasePath = join(directory, 'ledger.db');
  const db = new Database(databasePath);
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
  for (const migration of LEDGER_MIGRATIONS) {
    if (migration.version > version) {
      break;
    }
    for (const statement of migration.statements) {
      db.exec(statement);
    }
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
      migration.version,
      '2026-01-01T00:00:00Z',
    );
  }
  db.close();
  return databasePath;
}

describe('frozen migrations', () => {
  test('every shipped migration still matches its merged definition', () => {
    for (const [version, expected] of FROZEN) {
      expect(digestOf(version), `migration ${String(version)} was edited in place`).toBe(expected);
    }
  });

  test('process identity is not part of the version-4 shape', () => {
    const v4 = LEDGER_MIGRATIONS.find((entry) => entry.version === 4);
    const statements = (v4?.statements ?? []).join('\n');

    // The regression that motivated version 5. Asserted on the text rather than only on
    // the digest so the failure says what went wrong.
    expect(statements).not.toContain('process_key');
    expect(v4?.apply).toBeUndefined();
  });

  test('every shipped migration is frozen', () => {
    expect(SUPPORTED_SCHEMA_VERSION).toBe(LEDGER_MIGRATIONS.length);
    expect(SUPPORTED_SCHEMA_VERSION).toBe(PROCESS_KEY_MIGRATION_VERSION);
    // Previously this asserted that the newest migration lagged the freeze list, on the
    // grounds that a migration is only frozen once it has shipped. Version 5 shipped while
    // that was still true, so the check let it through.
    //
    // The stronger invariant is that the two agree: a build that understands a version owns
    // a digest for it. When version 6 arrives this fails until its digest is recorded,
    // which is the intended friction - and the alternative is silently shipping an
    // unfrozen migration, which is how version 4 got edited.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(HIGHEST_FROZEN);
  });

  test('migration versions are contiguous and unique', () => {
    const versions = LEDGER_MIGRATIONS.map((entry) => entry.version);
    expect(versions).toEqual(Array.from({ length: versions.length }, (_, index) => index + 1));
  });
});

describe('version 5 behaviour manifest', () => {
  const v5 = LEDGER_MIGRATIONS.find((entry) => entry.version === PROCESS_KEY_MIGRATION_VERSION);

  test('version 5 has no statements of its own', () => {
    // Its whole definition is the callback, which is what makes a statement digest
    // meaningless for it and makes this manifest necessary.
    expect(v5?.statements).toEqual([]);
    expect(v5?.apply).toBeTypeOf('function');
  });

  test('it adds process identity to a version-4 table and leaves the lease intact', () => {
    const databasePath = databaseWithVersion(4);
    const seeded = new Database(databasePath);
    seeded
      .prepare(
        `UPDATE ledger_ownership
         SET owner_id = ?, fencing_token = ?, expires_at_ms = ? WHERE id = 1`,
      )
      .run('legacy-owner', 9, 1_000_000);
    seeded.close();

    const db = new Database(databasePath);
    v5?.apply?.(db);
    const row = db
      .prepare('SELECT owner_id, process_key, fencing_token, expires_at_ms FROM ledger_ownership')
      .get() as {
      owner_id: string | null;
      process_key: string | null;
      fencing_token: number;
      expires_at_ms: number;
    };
    const columns = (
      db.prepare('PRAGMA table_info(ledger_ownership)').all() as { name: string }[]
    ).map((entry) => entry.name);
    db.close();

    // Additive and preserving: the column appears, the lease is untouched, and no process
    // identity is fabricated on a row that has none.
    expect(columns).toContain('process_key');
    expect(row.owner_id).toBe('legacy-owner');
    expect(row.process_key).toBeNull();
    expect(row.fencing_token).toBe(9);
    expect(row.expires_at_ms).toBe(1_000_000);
  });

  test('it is idempotent, so a second application cannot fail or duplicate', () => {
    const databasePath = databaseWithVersion(4);
    const db = new Database(databasePath);
    v5?.apply?.(db);
    v5?.apply?.(db);
    const columns = (
      db.prepare('PRAGMA table_info(ledger_ownership)').all() as { name: string }[]
    ).map((entry) => entry.name);
    db.close();

    // The pre-alpha build that edited version 4 in place leaves a database in exactly this
    // state, so version 5 has to accept it rather than raise.
    expect(columns.filter((column) => column === 'process_key')).toHaveLength(1);
  });

  test('its source is part of the shipped history', () => {
    // Pins the callback to the file that defines it. A rewritten callback that still
    // satisfies the manifest above must still be a deliberate act, reviewed in the open.
    const source = readFileSync(join(__dirname, 'migrations.ts'), 'utf8');
    expect(source).toContain('ensureProcessKeyColumn');
    expect(source).toContain('ALTER TABLE ledger_ownership ADD COLUMN process_key TEXT');
  });
});
