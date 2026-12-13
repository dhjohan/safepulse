/**
 * Fixtures for databases written by earlier builds.
 *
 * These are built by running the **real** migrations up to a given version rather than by
 * hand-writing `CREATE TABLE` statements. A hand-written fixture that records versions it
 * never applied produces a database no build would ever have created: the migration runner
 * then skips creating the tables it needs, and a test can "pass" against a shape that
 * cannot occur.
 *
 * Shared by the integration and recovery suites because both need the same history.
 */

import Database from 'better-sqlite3';

import { LEDGER_MIGRATIONS } from '@safepulse/ledger/node';

/** Applied timestamp recorded on migrations created by a fixture. */
export const LEGACY_APPLIED_AT = '2020-01-01T00:00:00Z';

/** Lease values a fixture can place on the singleton ownership row. */
export interface LegacyLease {
  readonly ownerId?: string;
  readonly fencingToken?: number;
  readonly expiresAtMs?: number;
}

/**
 * Creates a database as an earlier build would have left it.
 *
 * `version` selects how much history to replay. Every migration at or below it runs, so
 * the resulting file has the tables, triggers, and ownership shape that build produced.
 */
export function createLegacyDatabase(databasePath: string, version = 4): void {
  const db = new Database(databasePath);
  try {
    db.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`,
    );
    for (const migration of LEDGER_MIGRATIONS) {
      if (migration.version > version) {
        continue;
      }
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      migration.apply?.(db);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        migration.version,
        LEGACY_APPLIED_AT,
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Places a lease on the ownership row of a version-4 database.
 *
 * Kept separate from creation because it mutates the row, and the interesting cases are
 * the ones where the row is *not* the freshly-bootstrapped empty one.
 */
export function seedLegacyLease(databasePath: string, lease: LegacyLease): void {
  const db = new Database(databasePath);
  try {
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = ?, fencing_token = ?, acquired_at_ms = ?, heartbeat_at_ms = ?,
           expires_at_ms = ?
       WHERE id = 1`,
    ).run(
      lease.ownerId ?? null,
      lease.fencingToken ?? 0,
      1_000_000,
      1_000_000,
      lease.expiresAtMs ?? 0,
    );
  } finally {
    db.close();
  }
}

/** On-disk schema facts the assertions care about. */
export interface SchemaState {
  readonly version: number;
  /**
   * Every recorded migration version, in order.
   *
   * `version` alone is `MAX(version)`, which cannot show that a row was inserted: adding
   * version 5 to a database that already holds 6 leaves the maximum at 6. A refusal test
   * that checked only the maximum would pass while the database was modified.
   */
  readonly versions: readonly number[];
  readonly columns: readonly string[];
  /**
   * Null when the singleton row is absent.
   *
   * A reader that assumed a row would crash on precisely the damaged states these tests
   * exist to describe, which would turn a meaningful case into an unreadable TypeError.
   */
  readonly ownerId: string | null;
  readonly processKey: string | null;
  readonly fencingToken: number | null;
  readonly expiresAtMs: number | null;
  /** Persistent journal mode; `wal` is recorded in the file header. */
  readonly journalMode: string;
}

/** Reads the schema and lease row without taking ownership. */
export function readSchemaState(databasePath: string): SchemaState {
  const db = new Database(databasePath, { readonly: true });
  try {
    const columns = (db.prepare('PRAGMA table_info(ledger_ownership)').all() as { name: string }[])
      .map((row) => row.name)
      .sort();
    const versions = (
      db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
        version: number;
      }[]
    ).map((row) => row.version);
    const version = versions.length === 0 ? 0 : Math.max(...versions);
    // A pre-v5 database has no `process_key`, so the projection is chosen from the actual
    // columns rather than assumed. Reading it unconditionally would make the legacy
    // assertions themselves fail on the shape they are meant to describe.
    const processKeyExpr = columns.includes('process_key') ? 'process_key' : 'NULL';
    const row = db
      .prepare(
        `SELECT owner_id, ${processKeyExpr} AS process_key, fencing_token, expires_at_ms
         FROM ledger_ownership WHERE id = 1`,
      )
      .get() as
      | {
          owner_id: string | null;
          process_key: string | null;
          fencing_token: number;
          expires_at_ms: number;
        }
      | undefined;
    return {
      version,
      versions,
      columns,
      ownerId: row?.owner_id ?? null,
      processKey: row?.process_key ?? null,
      fencingToken: row?.fencing_token ?? null,
      expiresAtMs: row?.expires_at_ms ?? null,
      journalMode: String(db.pragma('journal_mode', { simple: true })),
    };
  } finally {
    db.close();
  }
}
