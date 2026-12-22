/**
 * Ownership types for the durable ledger.
 *
 * Pure data and pure defaults. Nothing here reads a clock, opens a file, or touches
 * SQL; the Node adapter supplies the clock and the storage.
 *
 * Ownership exists because the recovery gate is a property of a store instance, not
 * of a database. Two processes sharing one database meant every startup recovery of
 * the second promoted the first's live work to `UNKNOWN_OUTCOME`. See
 * `docs/adr/0004-exclusive-ownership.md`.
 */

/**
 * A lease held by one store instance.
 *
 * `fencingToken` never resets, including across graceful release, so a stale writer
 * cannot match a fresh lease even if its owner identifier recurs.
 */
export interface OwnershipLease {
  /** Stable logical owner identity, for diagnostics. */
  readonly ownerId: string;
  /**
   * Process instance that holds the lease.
   *
   * Two processes sharing an `ownerId` are still two owners, so this is what makes
   * "already owned" distinguishable from "the same owner re-opening".
   */
  readonly processKey: string;
  readonly fencingToken: number;
}

/** Everything the adapter needs to hold a lease. */
export interface OwnershipOptions {
  /** Stable logical owner identity. Defaults to a random per-process value. */
  readonly ownerId: string;
  /** Lease lifetime in milliseconds. */
  readonly ttlMs: number;
  /** Renewal cadence in milliseconds. Must be at most one third of `ttlMs`. */
  readonly heartbeatIntervalMs: number;
  /** Injected so tests can drive expiry without waiting. */
  readonly nowMs: () => number;
}

/** Default lease lifetime: tolerant of a slow migration, short enough to recover. */
export const DEFAULT_OWNERSHIP_TTL_MS = 15_000;

/** A capability describing a member connection. */
export interface MemberDescriptor {
  readonly databasePath: string;
  readonly lease: OwnershipLease;
  readonly ttlMs: number;
}

/** Default renewal cadence: one third of the default TTL. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

/** True when a heartbeat cadence is safe for the given lifetime. */
export function isValidHeartbeatCadence(ttlMs: number, heartbeatIntervalMs: number): boolean {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    return false;
  }
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) {
    return false;
  }
  return heartbeatIntervalMs * 3 <= ttlMs;
}
