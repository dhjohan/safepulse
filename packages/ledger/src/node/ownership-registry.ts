/**
 * Process-scoped ownership coordination.
 *
 * A lease belongs to a **process**, not to an `openLedgerStore` call. Generating the
 * process key per call made two handles in one process look like two owners, and it let
 * the first close release a lease another handle was still using.
 *
 * This registry fixes both by giving one process exactly one owning handle per database:
 *
 * - the first open acquires the lease and records a holder;
 * - later opens reuse the same lease and increment a reference count;
 * - the first close decrements but does not release;
 * - the last close releases.
 *
 * Members are *not* configured by a public boolean. They are derived from a live holder,
 * either in-process via `openMemberConnection()` or across an isolate via a
 * `MemberDescriptor` that only a holder can produce. A caller cannot declare itself
 * subordinate without first holding the lease.
 *
 * Node-only module. Reachable from `@safepulse/ledger/node` only.
 */

import { resolve } from 'node:path';

import type { OwnershipLease } from '../ownership-types.js';

/**
 * A capability describing a member connection.
 *
 * Produced only by {@link describeMember} on a live holder. The brand is a type-level
 * constraint: at runtime it is a plain object, which is acceptable because the lease it
 * names is still verified on every write, so a forged descriptor grants no authority
 * beyond what the fence already allows.
 */
export interface MemberDescriptor {
  readonly databasePath: string;
  readonly lease: OwnershipLease;
  readonly ttlMs: number;
  readonly readonlyBrand?: 'member';
}

interface HoldEntry {
  readonly databasePath: string;
  readonly ownerId: string;
  readonly processKey: string;
  fencingToken: number;
  /** Owning handles currently open in this process. */
  holders: number;
  /** Member connections currently open in this process. */
  members: number;
}

/** One key per process, shared by every handle it opens. */
const PROCESS_KEY = `process-${randomHex()}`;

const entries = new Map<string, HoldEntry>();

function randomHex(): string {
  // `crypto.randomUUID` is not injectable, and this value needs no cryptographic
  // properties: the fencing token is what carries correctness.
  return `${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}

function keyOf(databasePath: string, ownerId: string): string {
  return `${resolve(databasePath)}\u0000${ownerId}`;
}

/** The process-wide key. Exposed so the store can report it, not so callers can set it. */
export function processKey(): string {
  return PROCESS_KEY;
}

/**
 * Returns the entry a holder open should join, or null when this process must acquire.
 *
 * An entry whose lease already expired is discarded: a later acquisition gets a higher
 * fencing token, which is exactly what a successor process would see.
 */
export function findLiveEntry(
  databasePath: string,
  ownerId: string,
  nowMs: number,
  expiresAtMs: number,
): HoldEntry | null {
  const entry = entries.get(keyOf(databasePath, ownerId));
  if (entry === undefined) {
    return null;
  }
  if (expiresAtMs <= nowMs) {
    entries.delete(keyOf(databasePath, ownerId));
    return null;
  }
  return entry;
}

/** Records an acquiring open. */
export function recordAcquisition(databasePath: string, lease: OwnershipLease): HoldEntry {
  const entry: HoldEntry = {
    databasePath: resolve(databasePath),
    ownerId: lease.ownerId,
    processKey: lease.processKey,
    fencingToken: lease.fencingToken,
    holders: 1,
    members: 0,
  };
  entries.set(keyOf(databasePath, lease.ownerId), entry);
  return entry;
}

/** Increments the holder count for an entry that is being joined. */
export function addHolder(entry: HoldEntry): void {
  entry.holders += 1;
}

/**
 * Decrements the holder count and reports whether the lease should be released.
 *
 * Releasing on every close was the defect: the first close evicted the owner that other
 * handles in the same process were still using.
 */
export function removeHolder(
  databasePath: string,
  ownerId: string,
): { readonly releaseNow: boolean; readonly members: number } {
  const key = keyOf(databasePath, ownerId);
  const entry = entries.get(key);
  if (entry === undefined) {
    return { releaseNow: false, members: 0 };
  }
  entry.holders = Math.max(0, entry.holders - 1);
  if (entry.holders > 0) {
    return { releaseNow: false, members: entry.members };
  }
  // Holders are gone but members remain: the coordinator must join them first.
  if (entry.members > 0) {
    return { releaseNow: false, members: entry.members };
  }
  entries.delete(key);
  return { releaseNow: true, members: 0 };
}

/** Registers a member against an existing entry, or refuses when none is live. */
export function addMember(
  databasePath: string,
  ownerId: string,
): { readonly ok: true; readonly entry: HoldEntry } | { readonly ok: false } {
  const entry = entries.get(keyOf(databasePath, ownerId));
  if (entry === undefined) {
    return { ok: false };
  }
  entry.members += 1;
  return { ok: true, entry };
}

/** Removes a member registration. */
export function removeMember(databasePath: string, ownerId: string): void {
  const entry = entries.get(keyOf(databasePath, ownerId));
  if (entry !== undefined) {
    entry.members = Math.max(0, entry.members - 1);
  }
}

/** Builds the descriptor a worker isolate needs to open a member connection. */
export function describeMember(
  databasePath: string,
  lease: OwnershipLease,
  ttlMs: number,
): MemberDescriptor {
  return { databasePath: resolve(databasePath), lease, ttlMs };
}

/** Clears all state. Test-only, and deliberately not exported from the entrypoint. */
export function resetRegistryForTests(): void {
  entries.clear();
}
