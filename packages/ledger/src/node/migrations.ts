/**
 * Forward-only ledger migrations.
 *
 * Each migration is a versioned list of statements applied inside one
 * transaction. There is no down-migration and no destructive change: an engine
 * that finds an unknown newer version must refuse to open rather than repair.
 *
 * Node-only module. It is reachable from `@safepulse/ledger/node` and never from
 * the pure root export.
 */

export interface LedgerMigration {
  readonly version: number;
  readonly statements: readonly string[];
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
      `CREATE TABLE IF NOT EXISTS ledger_ownership (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         owner_id TEXT,
         process_key TEXT,
         fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
         acquired_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (acquired_at_ms >= 0),
         heartbeat_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (heartbeat_at_ms >= 0),
         expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (expires_at_ms >= 0)
       )`,
      `INSERT OR IGNORE INTO ledger_ownership (id) VALUES (1)`,
    ],
  },
];

/** Highest migration version this build understands. */
export const SUPPORTED_SCHEMA_VERSION = LEDGER_MIGRATIONS.reduce(
  (highest, migration) => Math.max(highest, migration.version),
  0,
);
