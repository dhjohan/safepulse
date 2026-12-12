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
];

/** Highest migration version this build understands. */
export const SUPPORTED_SCHEMA_VERSION = LEDGER_MIGRATIONS.reduce(
  (highest, migration) => Math.max(highest, migration.version),
  0,
);
