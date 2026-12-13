/**
 * Ownership lease storage.
 *
 * The only module that reads or writes `ledger_ownership`. Every rule here is
 * load-bearing, and each one exists because a simpler version was unsafe:
 *
 * - the row is never deleted, so `fencing_token` never restarts at 1;
 * - acquisition happens in the same transaction that creates the bootstrap tables,
 *   because a fresh database has no ownership row to arbitrate with;
 * - renewal only succeeds while the token still matches and the lease has not
 *   expired, so a stalled owner cannot extend a lease a successor already took;
 * - release only clears the row it still owns, so a stale close cannot evict a
 *   successor.
 *
 * Node-only module. Reachable from `@safepulse/ledger/node` only.
 */

import type Database from 'better-sqlite3';

import { createLedgerError, ok, type LedgerError, type LedgerResult } from '../errors.js';
import type { OwnershipLease } from '../ownership-types.js';

interface OwnershipRow {
  readonly owner_id: string | null;
  readonly fencing_token: number;
  readonly expires_at_ms: number;
}

function ownershipHeld(ownerId: string, expiresAtMs: number): LedgerError {
  return createLedgerError({
    code: 'E_LEDGER_OWNERSHIP_HELD',
    message: 'another process owns this ledger',
    details: { ownerId, expiresAtMs: String(expiresAtMs) },
    agentActions: ['await-human-resolution'],
  });
}

function ownershipLost(): LedgerError {
  return createLedgerError({
    code: 'E_LEDGER_OWNERSHIP_LOST',
    message: 'this process no longer owns the ledger',
    agentActions: ['await-human-resolution'],
  });
}

function readRow(db: Database.Database): OwnershipRow | null {
  const row = db
    .prepare('SELECT owner_id, fencing_token, expires_at_ms FROM ledger_ownership WHERE id = 1')
    .get() as OwnershipRow | undefined;
  return row ?? null;
}

/**
 * Creates the ownership table and claims the lease in one transaction.
 *
 * Used before migrations run, because a database that has never been opened has no
 * ownership row yet and two processes must not race the initialisation.
 */
export function bootstrapOwnership(
  db: Database.Database,
  options: { readonly ownerId: string; readonly ttlMs: number; readonly nowMs: number },
  createTables: () => void,
): LedgerResult<OwnershipLease> {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
  try {
    createTables();
    const existing = readRow(db);
    if (existing === null) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        error: createLedgerError({
          code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
          message: 'the ledger has no ownership record after bootstrap',
          agentActions: ['await-human-resolution'],
        }),
      };
    }
    const holder = existing.owner_id;
    const active = holder !== null && existing.expires_at_ms > options.nowMs;
    if (active && holder !== options.ownerId) {
      db.exec('ROLLBACK');
      return { ok: false, error: ownershipHeld(holder, existing.expires_at_ms) };
    }
    const token = active ? existing.fencing_token : existing.fencing_token + 1;
    if (!active) {
      db.prepare(
        `UPDATE ledger_ownership
         SET owner_id = ?, fencing_token = ?, acquired_at_ms = ?, heartbeat_at_ms = ?,
             expires_at_ms = ?
         WHERE id = 1`,
      ).run(options.ownerId, token, options.nowMs, options.nowMs, options.nowMs + options.ttlMs);
    }
    db.exec('COMMIT');
    return ok({ ownerId: options.ownerId, fencingToken: token });
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Intentionally ignored: the primary failure is the reported one.
    }
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/**
 * Claims an already-migrated database.
 *
 * Idempotent for the current owner: re-acquiring with the same owner identifier and
 * an unexpired lease returns the existing token without incrementing it, so a
 * re-open by the same process cannot invalidate its own outstanding work.
 */
export function acquireOwnership(
  db: Database.Database,
  options: { readonly ownerId: string; readonly ttlMs: number; readonly nowMs: number },
): LedgerResult<OwnershipLease> {
  try {
    const existing = readRow(db);
    if (existing === null) {
      return {
        ok: false,
        error: createLedgerError({
          code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
          message: 'the ledger has no ownership record',
          agentActions: ['await-human-resolution'],
        }),
      };
    }
    const holder = existing.owner_id;
    const active = holder !== null && existing.expires_at_ms > options.nowMs;
    if (active && holder === options.ownerId) {
      return ok({ ownerId: options.ownerId, fencingToken: existing.fencing_token });
    }
    if (active) {
      return { ok: false, error: ownershipHeld(holder, existing.expires_at_ms) };
    }
    const token = existing.fencing_token + 1;
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = ?, fencing_token = ?, acquired_at_ms = ?, heartbeat_at_ms = ?,
           expires_at_ms = ?
       WHERE id = 1`,
    ).run(options.ownerId, token, options.nowMs, options.nowMs, options.nowMs + options.ttlMs);
    return ok({ ownerId: options.ownerId, fencingToken: token });
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/**
 * True when this lease still owns the database and has not expired.
 *
 * Called at transaction start and again immediately before commit. The second check
 * is what makes the fence real: `BEGIN IMMEDIATE` holds the write lock, so no
 * successor can change the row in between.
 */
export function verifyOwnership(
  db: Database.Database,
  lease: OwnershipLease,
  nowMs: number,
): LedgerResult<void> {
  try {
    const row = readRow(db);
    if (
      row?.owner_id !== lease.ownerId ||
      row.fencing_token !== lease.fencingToken ||
      row.expires_at_ms <= nowMs
    ) {
      return { ok: false, error: ownershipLost() };
    }
    return ok(undefined);
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/** Extends the lease, but only while this token still owns it. */
export function renewOwnership(
  db: Database.Database,
  lease: OwnershipLease,
  options: { readonly ttlMs: number; readonly nowMs: number },
): LedgerResult<void> {
  try {
    const changes = db
      .prepare(
        `UPDATE ledger_ownership
         SET heartbeat_at_ms = ?, expires_at_ms = ?
         WHERE id = 1 AND owner_id = ? AND fencing_token = ? AND expires_at_ms > ?`,
      )
      .run(
        options.nowMs,
        options.nowMs + options.ttlMs,
        lease.ownerId,
        lease.fencingToken,
        options.nowMs,
      ).changes;
    if (changes !== 1) {
      return { ok: false, error: ownershipLost() };
    }
    return ok(undefined);
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/**
 * Releases the lease without deleting the row or resetting the token.
 *
 * Only affects the row this lease still owns, so a stale close cannot evict a
 * successor. Idempotent: releasing twice, or releasing after a takeover, is a no-op.
 */
export function releaseOwnership(db: Database.Database, lease: OwnershipLease): LedgerResult<void> {
  try {
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = NULL, expires_at_ms = 0
       WHERE id = 1 AND owner_id = ? AND fencing_token = ?`,
    ).run(lease.ownerId, lease.fencingToken);
    return ok(undefined);
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/** Maps an engine exception to a bounded envelope without copying its text. */
function mapOwnershipError(error: unknown): LedgerError {
  const code: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
    return createLedgerError({
      code: 'E_LEDGER_BUSY',
      message: 'the ledger is busy; do not retry a mutating operation automatically',
      details: { reason: 'LOCK_CONTENTION' },
      agentActions: ['reconcile-read-only'],
    });
  }
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
    return createLedgerError({
      code: 'E_LEDGER_CORRUPT',
      message: 'the ledger database is damaged and will not be repaired automatically',
      details: { reason: 'INTEGRITY' },
      agentActions: ['await-human-resolution'],
    });
  }
  return createLedgerError({
    code: 'E_LEDGER_IO',
    message: 'the ledger could not complete an ownership operation',
    details: { reason: 'OWNERSHIP_IO' },
    agentActions: ['await-human-resolution'],
  });
}
