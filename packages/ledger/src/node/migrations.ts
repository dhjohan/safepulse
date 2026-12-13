/**
 * Forward-only ledger migrations.
 *
 * Each migration is a versioned step applied inside one transaction. There is no
 * down-migration and no destructive change: an engine that finds an unknown newer
 * version must refuse to open rather than repair.
 *
 * A migration is normally a list of SQL statements. A migration that must inspect the
 * schema it is about to change uses `apply` instead, because SQLite has no
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` and expressing "add only if absent" in SQL
 * alone would mean either in-place edits to a shipped migration or a table rebuild that
 * discards the live ownership row.
 *
 * Node-only module. It is reachable from `@safepulse/ledger/node` and never from
 * the pure root export.
 */

import type Database from 'better-sqlite3';

export interface LedgerMigration {
  readonly version: number;
  readonly statements: readonly string[];
  /**
   * Schema-aware alternative to `statements`, run inside the same transaction and only
   * for a version this database has not recorded yet.
   */
  readonly apply?: (db: Database.Database) => void;
}

/** Shape of `ledger_ownership` as found on disk, before any write. */
export type OwnershipSchemaShape =
  /** No ownership table: a fresh database, which bootstrap creates. */
  | 'ABSENT'
  /** Predates process identity: has `owner_id` but no `process_key`. */
  | 'LEGACY'
  /** Expressible ownership identities are present. */
  | 'CURRENT'
  /** Recognisably an ownership table, but not one this build understands. */
  | 'MALFORMED';

/** Version that introduces process-scoped ownership. */
export const PROCESS_KEY_MIGRATION_VERSION = 5;

const OWNERSHIP_REQUIRED_COLUMNS = [
  'id',
  'owner_id',
  'fencing_token',
  'acquired_at_ms',
  'heartbeat_at_ms',
  'expires_at_ms',
] as const;

/** Reads the column names of `ledger_ownership`, or an empty list if it is absent. */
export function ownershipColumns(db: Database.Database): string[] {
  const rows = db.prepare('PRAGMA table_info(ledger_ownership)').all() as { name: string }[];
  return rows.map((row) => row.name);
}

/**
 * Classifies the ownership table without writing to it.
 *
 * Used twice: before bootstrap, to decide whether a compatibility step is required, and
 * after migration, as a postcondition. Both callers need the same judgement, so it lives
 * in one place rather than being re-derived at each site.
 */
export function inspectOwnershipSchema(db: Database.Database): OwnershipSchemaShape {
  const columns = ownershipColumns(db);
  if (columns.length === 0) {
    return 'ABSENT';
  }
  const missing = OWNERSHIP_REQUIRED_COLUMNS.filter((column) => !columns.includes(column));
  if (missing.length > 0) {
    return 'MALFORMED';
  }
  return columns.includes('process_key') ? 'CURRENT' : 'LEGACY';
}

/**
 * Adds `process_key` when the ownership table predates it.
 *
 * Additive and nullable, so it preserves the row exactly: `owner_id`, the fencing token,
 * and every timestamp survive, and a live lease still blocks a newcomer. It must never
 * clear or reconstruct the row.
 */
export function ensureProcessKeyColumn(db: Database.Database): void {
  const columns = ownershipColumns(db);
  if (columns.length > 0 && !columns.includes('process_key')) {
    db.exec('ALTER TABLE ledger_ownership ADD COLUMN process_key TEXT');
  }
}

/**
 * Version 1 storage schema.
 *
 * `intents.record_json` is the authoritative record, exactly as validated by
 * `@safepulse/schema`. The other columns are projections for querying and for
 * referential integrity; they must never become a second source of truth.
 */
export const LEDGER_MIGRATIONS: readonly LedgerMigration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE intents (
         intent_id TEXT PRIMARY KEY,
         contract_version INTEGER NOT NULL,
         record_json TEXT NOT NULL,
         record_version INTEGER NOT NULL CHECK (record_version >= 1),
         state TEXT NOT NULL,
         operation TEXT NOT NULL,
         adapter TEXT NOT NULL,
         surface TEXT NOT NULL,
         payload_storage TEXT NOT NULL,
         payload_sha256 TEXT NOT NULL,
         supersedes_intent_id TEXT,
         superseded_by_intent_id TEXT,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         dispatched_at TEXT
       )`,
      `CREATE INDEX intents_state_idx ON intents (state)`,
      `CREATE INDEX intents_supersedes_idx ON intents (supersedes_intent_id)`,
      `CREATE TABLE targets (
         intent_id TEXT NOT NULL REFERENCES intents (intent_id) ON DELETE CASCADE,
         target_id TEXT NOT NULL,
         natural_key TEXT NOT NULL,
         target_state TEXT NOT NULL,
         anchor_ref TEXT,
         PRIMARY KEY (intent_id, target_id),
         UNIQUE (intent_id, natural_key)
       )`,
      `CREATE TABLE natural_key_claims (
         natural_key TEXT PRIMARY KEY,
         intent_id TEXT NOT NULL,
         target_id TEXT NOT NULL,
         disposition TEXT NOT NULL
           CHECK (disposition IN ('UNRESOLVED', 'COMMITTED', 'REQUIRES_AUTHORIZATION')),
         updated_at TEXT NOT NULL,
         FOREIGN KEY (intent_id, target_id)
           REFERENCES targets (intent_id, target_id) ON DELETE CASCADE
       )`,
      `CREATE INDEX claims_intent_idx ON natural_key_claims (intent_id)`,
      `CREATE TABLE retry_authorizations (
         authorization_id TEXT PRIMARY KEY,
         original_intent_id TEXT NOT NULL REFERENCES intents (intent_id),
         superseding_intent_id TEXT,
         authorization_json TEXT NOT NULL,
         authorized_at TEXT NOT NULL,
         consumed_by_intent_id TEXT REFERENCES intents (intent_id) ON DELETE RESTRICT
       )`,
      `CREATE UNIQUE INDEX retry_authorizations_superseding_idx
         ON retry_authorizations (superseding_intent_id)
         WHERE superseding_intent_id IS NOT NULL`,
      `CREATE TABLE ledger_events (
         event_id INTEGER PRIMARY KEY AUTOINCREMENT,
         intent_id TEXT NOT NULL,
         event_kind TEXT NOT NULL,
         occurred_at TEXT NOT NULL,
         detail_json TEXT NOT NULL
       )`,
      `CREATE INDEX ledger_events_intent_idx ON ledger_events (intent_id, event_id)`,
    ],
  },
  {
    version: 2,
    statements: [
      // Authorization history must outlive the intents it refers to.
      //
      // Version 1 tied both references to `intents` with foreign keys, so retention
      // could not delete a grant-referenced record without either cascading the
      // consumption marker away (`SET NULL`, which turned a spent grant back into an
      // unspent one) or failing the sweep outright (`RESTRICT`). The identifiers are
      // now historical facts: retention may delete the intent, and the grant keeps
      // recording that it existed and that it was spent.
      `CREATE TABLE retry_authorizations_v2 (
         authorization_id TEXT PRIMARY KEY,
         original_intent_id TEXT NOT NULL,
         superseding_intent_id TEXT,
         authorization_json TEXT NOT NULL,
         authorized_at TEXT NOT NULL,
         consumed_by_intent_id TEXT
       )`,
      `INSERT INTO retry_authorizations_v2 (
         authorization_id, original_intent_id, superseding_intent_id,
         authorization_json, authorized_at, consumed_by_intent_id
       )
       SELECT authorization_id, original_intent_id, superseding_intent_id,
              authorization_json, authorized_at, consumed_by_intent_id
       FROM retry_authorizations`,
      `DROP TABLE retry_authorizations`,
      `ALTER TABLE retry_authorizations_v2 RENAME TO retry_authorizations`,
      `CREATE UNIQUE INDEX retry_authorizations_superseding_idx
         ON retry_authorizations (superseding_intent_id)
         WHERE superseding_intent_id IS NOT NULL`,
      `CREATE INDEX retry_authorizations_original_idx
         ON retry_authorizations (original_intent_id)`,
      // Consumption is a one-way transition. These guards live in the engine so a
      // future code path cannot rewrite history by accident, which is exactly how
      // the reset defect reached a green test suite.
      `CREATE TRIGGER retry_authorizations_no_delete
         BEFORE DELETE ON retry_authorizations
       BEGIN
         SELECT RAISE(ABORT, 'retry authorizations are immutable history');
       END`,
      `CREATE TRIGGER retry_authorizations_immutable_update
         BEFORE UPDATE ON retry_authorizations
         WHEN OLD.authorization_id IS NOT NEW.authorization_id
           OR OLD.original_intent_id IS NOT NEW.original_intent_id
           OR OLD.superseding_intent_id IS NOT NEW.superseding_intent_id
           OR OLD.authorization_json IS NOT NEW.authorization_json
           OR OLD.authorized_at IS NOT NEW.authorized_at
           OR (
             OLD.consumed_by_intent_id IS NOT NULL
             AND (NEW.consumed_by_intent_id IS NULL
                  OR NEW.consumed_by_intent_id IS NOT OLD.consumed_by_intent_id)
           )
       BEGIN
         SELECT RAISE(ABORT, 'retry authorization history is immutable');
       END`,
      // A compacted `FAILED_SAFE` intent leaves a tombstone: enough to prove the
      // identity existed and to detect a resurrected identifier, without keeping a
      // record that no longer participates in collision decisions.
      `CREATE TABLE failed_safe_tombstones (
         intent_id TEXT PRIMARY KEY,
         terminal_state TEXT NOT NULL CHECK (terminal_state = 'FAILED_SAFE'),
         final_updated_at TEXT NOT NULL,
         compacted_at TEXT NOT NULL,
         record_version INTEGER NOT NULL CHECK (record_version >= 1),
         record_digest TEXT NOT NULL
           CHECK (length(record_digest) = 64)
       )`,
    ],
  },
  {
    version: 3,
    statements: [
      // An absent or aborted record proves something about a real-world object:
      // that a mutation did not land, or that an attempt was abandoned. That proof
      // must keep constraining the natural key after the full record is compacted,
      // otherwise deleting a row would silently convert "requires authorization"
      // into "free to retry".
      `CREATE TABLE retained_record_tombstones (
         intent_id TEXT PRIMARY KEY,
         terminal_state TEXT NOT NULL
           CHECK (terminal_state IN ('RECONCILED_ABSENT', 'ABORTED')),
         record_json TEXT NOT NULL,
         record_version INTEGER NOT NULL CHECK (record_version >= 1),
         record_digest TEXT NOT NULL CHECK (length(record_digest) = 64),
         supersedes_intent_id TEXT,
         final_updated_at TEXT NOT NULL,
         compacted_at TEXT NOT NULL
       )`,
      // One row per constrained key. This table, not the deleted claim, is what
      // `evaluateClaims` consults once the live record is gone.
      `CREATE TABLE retained_key_constraints (
         natural_key TEXT PRIMARY KEY,
         tombstone_intent_id TEXT NOT NULL
           REFERENCES retained_record_tombstones (intent_id) ON DELETE CASCADE,
         target_id TEXT NOT NULL,
         disposition TEXT NOT NULL CHECK (disposition = 'REQUIRES_AUTHORIZATION'),
         evidence_digest TEXT,
         final_updated_at TEXT NOT NULL,
         UNIQUE (tombstone_intent_id, target_id)
       )`,
      `CREATE INDEX retained_key_constraints_intent_idx
         ON retained_key_constraints (tombstone_intent_id)`,
    ],
  },
  {
    version: 4,
    statements: [
      // Exactly one owner per database, with a fencing token that never resets.
      //
      // The row is a singleton and is never deleted: a graceful release clears
      // `owner_id` and expires the lease, but the fencing token keeps its value. If
      // the row were deleted, the next acquisition would restart at token 1, and an
      // owner identifier that recurred - a restored snapshot, a recycled container
      // name - could let a stale writer match a fresh lease.
      // Idempotent: bootstrap creates these tables before migrations run, because a
      // fresh database has no ownership row to arbitrate with. This migration must
      // therefore accept that they already exist.
      //
      // Frozen. This is the shape that was merged and applied to real databases, so it
      // is never edited again. Process identity arrives in version 5.
      `CREATE TABLE IF NOT EXISTS ledger_ownership (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         owner_id TEXT,
         fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
         acquired_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (acquired_at_ms >= 0),
         heartbeat_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (heartbeat_at_ms >= 0),
         expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (expires_at_ms >= 0)
       )`,
      `INSERT OR IGNORE INTO ledger_ownership (id) VALUES (1)`,
    ],
  },
  {
    version: PROCESS_KEY_MIGRATION_VERSION,
    statements: [],
    // Process identity. `owner_id` alone is not an ownership guarantee: two processes
    // configured with the same owner name would both match an idempotent acquisition,
    // which is the exact condition the lease exists to prevent.
    //
    // The column is added only when absent, so three starting shapes converge here:
    // a version-4 database that predates the column, a version-4 database that already
    // has it from the pre-alpha build that edited version 4 in place, and a fresh
    // database whose bootstrap table already includes it.
    apply: (db) => {
      ensureProcessKeyColumn(db);
    },
  },
];

/** Highest migration version this build understands. */
export const SUPPORTED_SCHEMA_VERSION = LEDGER_MIGRATIONS.reduce(
  (highest, migration) => Math.max(highest, migration.version),
  0,
);
