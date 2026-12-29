/**
 * Ownership lease storage.
 *
 * Two identities matter, and conflating them was a defect:
 *
 * - `ownerId` names the **logical** owner. A deployment may pass a stable value, and
 *   that is useful for diagnostics.
 * - `processKey` names the **process instance**. It is generated per process and never
 *   reused, so two processes that happen to share an `ownerId` are still refused.
 *
 * Treating a matching `ownerId` as sufficient for idempotent acquisition let two real
 * processes become owners simultaneously, which is the exact condition ownership exists
 * to prevent. Every acquire, renew, fence, and release therefore compares both.
 *
 * A second rule is about lifecycle rather than identity: only the connection that
 * **acquired** the lease may renew or release it. Additional same-process connections
 * verify the fence but never release, because a worker closing must not evict the
 * owner that is still running.
 *
 * Node-only module. Reachable from `@safepulse/ledger/node` only.
 */

import type Database from 'better-sqlite3';

import { createLedgerError, ok, type LedgerError, type LedgerResult } from '../errors.js';
import type { OwnershipLease } from '../ownership-types.js';

interface OwnershipRow {
  readonly owner_id: string | null;
  readonly process_key: string | null;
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
    .prepare(
      `SELECT owner_id, process_key, fencing_token, expires_at_ms
       FROM ledger_ownership WHERE id = 1`,
    )
    .get() as OwnershipRow | undefined;
  return row ?? null;
}

/** True when the row describes this exact process holding an unexpired lease. */
function isThisProcess(
  row: OwnershipRow,
  lease: { ownerId: string; processKey: string },
  nowMs: number,
): boolean {
  return (
    row.owner_id === lease.ownerId &&
    row.process_key === lease.processKey &&
    row.expires_at_ms > nowMs
  );
}

/** True when some unexpired lease is held, by this process or another. */
function isHeldByAnyone(row: OwnershipRow, nowMs: number): boolean {
  return row.owner_id !== null && row.expires_at_ms > nowMs;
}

/**
 * The lease as the row currently describes it.
 *
 * `expiresAtMs` is read rather than reconstructed because the row, not the caller, is the
 * authority on when this lease ends. A caller-computed `now + ttl` is what an acquisition
 * *will* write, and treating it as the current expiry makes an expired entry look live.
 */
export interface OwnershipState {
  readonly lease: OwnershipLease;
  readonly expiresAtMs: number;
}

/**
 * Reads the current lease and its real expiry, or null when no row exists.
 *
 * Callers use this after acquisition and after renewal so that process-local bookkeeping
 * tracks the database instead of guessing at it.
 */
export function readOwnership(db: Database.Database): OwnershipState | null {
  const row = readRow(db);
  if (row === null) {
    return null;
  }
  return {
    lease: {
      ownerId: row.owner_id ?? '',
      processKey: row.process_key ?? '',
      fencingToken: row.fencing_token,
    },
    expiresAtMs: row.expires_at_ms,
  };
}

export interface OwnershipClaim {
  readonly ownerId: string;
  readonly processKey: string;
  readonly ttlMs: number;
  readonly nowMs: number;
}

/**
 * Creates the bootstrap tables and claims the lease in one transaction.
 *
 * Used before migrations run: a database that has never been opened has no ownership
 * row, so two processes must not race initialisation.
 */
export function bootstrapOwnership(
  db: Database.Database,
  claim: OwnershipClaim,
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
    if (isThisProcess(existing, claim, claim.nowMs)) {
      db.exec('COMMIT');
      return ok({
        ownerId: claim.ownerId,
        processKey: claim.processKey,
        fencingToken: existing.fencing_token,
      });
    }
    if (isHeldByAnyone(existing, claim.nowMs)) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        error: ownershipHeld(existing.owner_id ?? '', existing.expires_at_ms),
      };
    }
    const token = existing.fencing_token + 1;
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = ?, process_key = ?, fencing_token = ?, acquired_at_ms = ?,
           heartbeat_at_ms = ?, expires_at_ms = ?
       WHERE id = 1`,
    ).run(
      claim.ownerId,
      claim.processKey,
      token,
      claim.nowMs,
      claim.nowMs,
      claim.nowMs + claim.ttlMs,
    );
    db.exec('COMMIT');
    return ok({ ownerId: claim.ownerId, processKey: claim.processKey, fencingToken: token });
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
 * Idempotent only for the same logical owner **and** the same process instance. A
 * different process presenting the same `ownerId` is a second owner, not a re-open.
 *
 * The read-decide-write runs inside one `BEGIN IMMEDIATE` transaction, mirroring
 * `bootstrapOwnership`: two claimants that both saw a free or expired row must not
 * both write, because the loser's stale token computation would overwrite the
 * winner's fresh lease with a duplicated fencing token.
 */
export function acquireOwnership(
  db: Database.Database,
  claim: OwnershipClaim,
): LedgerResult<OwnershipLease> {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
  try {
    const existing = readRow(db);
    if (existing === null) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        error: createLedgerError({
          code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
          message: 'the ledger has no ownership record',
          agentActions: ['await-human-resolution'],
        }),
      };
    }
    if (isThisProcess(existing, claim, claim.nowMs)) {
      db.exec('COMMIT');
      return ok({
        ownerId: claim.ownerId,
        processKey: claim.processKey,
        fencingToken: existing.fencing_token,
      });
    }
    if (isHeldByAnyone(existing, claim.nowMs)) {
      db.exec('ROLLBACK');
      return { ok: false, error: ownershipHeld(existing.owner_id ?? '', existing.expires_at_ms) };
    }
    const token = existing.fencing_token + 1;
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = ?, process_key = ?, fencing_token = ?, acquired_at_ms = ?,
           heartbeat_at_ms = ?, expires_at_ms = ?
       WHERE id = 1`,
    ).run(
      claim.ownerId,
      claim.processKey,
      token,
      claim.nowMs,
      claim.nowMs,
      claim.nowMs + claim.ttlMs,
    );
    db.exec('COMMIT');
    return ok({ ownerId: claim.ownerId, processKey: claim.processKey, fencingToken: token });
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
 * Verifies that this exact process still holds an unexpired lease.
 *
 * Called at transaction start and again immediately before commit, which is what makes
 * the fence real rather than optimistic.
 */
export function verifyOwnership(
  db: Database.Database,
  lease: OwnershipLease,
  nowMs: number,
): LedgerResult<void> {
  try {
    const row = readRow(db);
    if (row?.fencing_token !== lease.fencingToken || !isThisProcess(row, lease, nowMs)) {
      return { ok: false, error: ownershipLost() };
    }
    return ok(undefined);
  } catch (error) {
    return { ok: false, error: mapOwnershipError(error) };
  }
}

/** Extends the lease, but only while this process and token still own it. */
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
         WHERE id = 1 AND owner_id = ? AND process_key = ? AND fencing_token = ?
           AND expires_at_ms > ?`,
      )
      .run(
        options.nowMs,
        options.nowMs + options.ttlMs,
        lease.ownerId,
        lease.processKey,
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
 * Scoped to this process instance, so a worker thread closing cannot evict the owner
 * that started it, and a stale close cannot evict a successor.
 */
export function releaseOwnership(db: Database.Database, lease: OwnershipLease): LedgerResult<void> {
  try {
    db.prepare(
      `UPDATE ledger_ownership
       SET owner_id = NULL, process_key = NULL, expires_at_ms = 0
       WHERE id = 1 AND owner_id = ? AND process_key = ? AND fencing_token = ?`,
    ).run(lease.ownerId, lease.processKey, lease.fencingToken);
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
