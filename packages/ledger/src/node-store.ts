/**
 * `@safepulse/ledger/node` — the SQLite storage adapter.
 *
 * This is the only entrypoint allowed to touch a file or a Node built-in. All
 * durability pragmas, migrations, and transactions live behind it, so the pure
 * root export stays host-free.
 */

export {
  openLedgerStore,
  openLedgerStoreReadOnly,
  openMemberLedgerStore,
  type OpenLedgerStoreOptions,
} from './node/sqlite-store.js';
export type { MemberDescriptor } from './node/ownership-registry.js';
export { LEDGER_MIGRATIONS, SUPPORTED_SCHEMA_VERSION } from './node/migrations.js';
export type { LedgerMigration } from './node/migrations.js';
