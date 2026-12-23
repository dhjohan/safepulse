/**
 * Process-scoped ownership coordination.
 *
 * A lease belongs to a **process**, not to an `openLedgerStore` call. Generating the
 * process key per call made two handles in one process look like two owners, and it let
 * the first close release a lease another handle was still using.
 *
 * This registry fixes both, and adds the piece a long-lived host needs:
 *
 * - the first open acquires the lease and records a **generation**;
 * - later opens join it and increment a reference count;
 * - reacquisition after expiry starts a **new generation**, so handles from the old one
 *   can neither write through a stale token nor release the fresh lease;
 * - the first close decrements but does not release;
 * - the last close releases.
 *
 * Members are *not* configured by a public boolean. They are derived from a live holder,
 * either in-process via `openMemberConnection()` or across an isolate via a
 * `MemberDescriptor` that only a holder can produce. A caller cannot declare itself
 * subordinate without first holding the lease. A member's lifetime is therefore
 * independent of the registry: it holds its own lease claim and is fenced on every write.
 *
 * Two details here are load-bearing rather than tidy:
 *
 * - Database identity is canonicalised. `path.resolve` alone leaves aliases - symlinks,
 *   Windows case variants - as separate entries, and two entries mean two reference
 *   counts for one file, so closing one releases the lease the other still uses.
 * - The process key is cryptographic. Correctness rests on the fencing token, but the
 *   process key is what separates two processes that share an `ownerId`, and a timestamp
 *   plus 32 bits of `Math.random` is guessable enough to collide in a long-lived
 *   deployment.
 *
 * Node-only module. Reachable from `@safepulse/ledger/node` only.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

import type { MemberDescriptor, OwnershipLease } from '../ownership-types.js';

export type { MemberDescriptor } from '../ownership-types.js';

/**
 * One process's ownership of one database.
 *
 * `generation` increments whenever this process reacquires after its lease expired. It is
 * what makes a handle from a previous generation inert: its slot names a generation that
 * no longer owns anything, so it can neither decrement the live count nor release.
 */
interface ProcessEntry {
  readonly canonicalPath: string;
  readonly ownerId: string;
  /** Current lease this process holds. */
  lease: OwnershipLease;
  /**
   * Real expiry, read from the ownership row.
   *
   * A caller-computed `now + ttl` is not the row's expiry, and treating it as such makes an
   * expired entry look live forever.
   */
  expiresAtMs: number;
  /** Increments on each reacquisition after expiry. */
  generation: number;
  /** Owning handles currently open in this process for this generation. */
  holders: number;
}

/** A handle's claim on one generation of one entry. */
export interface HolderSlot {
  readonly entry: ProcessEntry;
  readonly generation: number;
}

/** One process key per process, shared by every handle it opens. */
const PROCESS_KEY = `process-${randomBytes(24).toString('hex')}`;

/** One default owner identity per process, so default opens can share a lease. */
const PROCESS_OWNER_ID = `owner-${randomBytes(24).toString('hex')}`;

const entries = new Map<string, ProcessEntry>();

function keyOf(canonicalPath: string, ownerId: string): string {
  return `${canonicalPath}\u0000${ownerId}`;
}

/**
 * Canonical identity for a database file.
 *
 * Follows symlinks and, on Windows, resolves the on-disk casing, so two spellings of one
 * file are one entry. Hard links to the same inode remain two entries: SQLite locks by
 * path, not by inode, so treating them as one would not be a fix anyway.
 */
export function canonicalDatabasePath(databasePath: string): string {
  const normalized = resolve(databasePath);
  let resolved: string;
  try {
    resolved = realpathSync(normalized);
  } catch {
    // Not created yet (or unreadable): the normalized path is the best identity available,
    // and a fresh database is created before the second handle can alias it.
    resolved = normalized;
  }
  // Windows resolves paths case-insensitively while `realpathSync` preserves the casing
  // the caller used, so `C:\A\ledger.db` and `c:\a\ledger.db` are one file that must be
  // one registry entry. They cannot be distinct files, because two names differing only
  // in case cannot coexist in one directory. POSIX paths stay case-sensitive.
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** The process-wide key. Exposed so the store can report it, not so callers can set it. */
export function processKey(): string {
  return PROCESS_KEY;
}

/** The process-wide default owner identity. */
export function processOwnerId(): string {
  return PROCESS_OWNER_ID;
}

/**
 * Returns the entry a holder open should consider joining, or null when this process holds
 * nothing for this database.
 *
 * Deliberately **not** filtered by the locally recorded expiry. The row is the authority on
 * whether a lease is live, and local bookkeeping can lag it: a recovery or retention sweep
 * renews the lease inside its own transaction, and the registry only learns the new expiry
 * after that transaction commits.
 *
 * Filtering here on the stale value produced a false generation: a second handle decided the
 * lease had expired, acquired a new one, and its later close released the lease the original
 * - still healthy - handle was using. Membership is therefore decided after bootstrap, by
 * comparing this entry against the row.
 */
export function findEntry(canonicalPath: string, ownerId: string): ProcessEntry | null {
  return entries.get(keyOf(canonicalPath, ownerId)) ?? null;
}

/** Joins a live entry, incrementing its holder count. */
export function joinEntry(entry: ProcessEntry): HolderSlot {
  entry.holders += 1;
  return { entry, generation: entry.generation };
}

/**
 * Records an acquiring open, starting a new generation for this database.
 *
 * Any previous entry is replaced: its lease expired, and its generation is finished. A
 * successor in another process sees the same thing, so a higher token and an inert old
 * generation are the consistent outcome.
 */
export function recordAcquisition(
  canonicalPath: string,
  lease: OwnershipLease,
  expiresAtMs: number,
): HolderSlot {
  const previous = entries.get(keyOf(canonicalPath, lease.ownerId));
  const generation = previous === undefined ? 0 : previous.generation + 1;
  const entry: ProcessEntry = {
    canonicalPath,
    ownerId: lease.ownerId,
    lease,
    expiresAtMs,
    generation,
    holders: 1,
  };
  entries.set(keyOf(canonicalPath, lease.ownerId), entry);
  return { entry, generation };
}

/**
 * Records a renewal against the entry this slot still owns.
 *
 * Refused when the slot is not the registered entry: a superseded generation's entry is
 * replaced, not mutated, so a slot from an earlier generation points at a detached object.
 * Renewing that object would report a renewal the registry never recorded and would leave
 * the live entry with the stale expiry.
 */
export function renewEntry(
  slot: HolderSlot,
  lease: OwnershipLease,
  expiresAtMs: number,
): { readonly ok: true } | { readonly ok: false } {
  const entry = slot.entry;
  if (
    entries.get(keyOf(entry.canonicalPath, entry.ownerId)) !== entry ||
    slot.generation !== entry.generation
  ) {
    return { ok: false };
  }
  entry.lease = lease;
  entry.expiresAtMs = expiresAtMs;
  return { ok: true };
}

/**
 * Decrements the holder count and reports whether the lease should be released.
 *
 * Releasing on every close was the defect: the first close evicted the owner that other
 * handles in the same process were still using.
 *
 * A slot is live only while its entry is the one registered for the key. A superseded
 * slot points at a detached object, and deleting the key on its behalf would evict the
 * successor generation instead - so a stale close is inert, never a release.
 */
export function removeHolder(slot: HolderSlot): { readonly releaseNow: boolean } {
  const entry = slot.entry;
  if (
    entries.get(keyOf(entry.canonicalPath, entry.ownerId)) !== entry ||
    slot.generation !== entry.generation
  ) {
    // A handle from a finished generation owns nothing.
    return { releaseNow: false };
  }
  entry.holders = Math.max(0, entry.holders - 1);
  if (entry.holders > 0) {
    return { releaseNow: false };
  }
  entries.delete(keyOf(entry.canonicalPath, entry.ownerId));
  return { releaseNow: true };
}

/** Builds the descriptor a worker isolate needs. */
export function describeMember(
  databasePath: string,
  lease: OwnershipLease,
  ttlMs: number,
): MemberDescriptor {
  return { databasePath: resolve(databasePath), lease, ttlMs };
}
