/**
 * `@safepulse/daemon/node` — the store-backed coordinator adapter.
 *
 * This is the only entrypoint allowed to touch a file or a Node built-in. The coordinator,
 * its SQLite store, its timers, and its startup sequence live behind it, so the pure root
 * export stays host-free.
 *
 * E2 scope: this module exists so the purity boundary is real and the export surface is
 * declared. The coordinator itself arrives in the following steps of the plan, one
 * behaviour at a time, each preceded by its failing test.
 */

import type { DaemonStatus } from './index.js';

/** Everything a coordinator needs to be started. */
export interface DaemonOptions {
  readonly databasePath: string;
  readonly ownerId?: string;
  /** Defaults to the ledger's `DEFAULT_OWNERSHIP_TTL_MS`. */
  readonly ownershipTtlMs?: number;
  /** Defaults to the ledger's `DEFAULT_HEARTBEAT_INTERVAL_MS`. */
  readonly heartbeatIntervalMs?: number;
  readonly quiescenceTimeoutMs?: number;
  readonly nowMs?: () => number;
}

/** A coordinator that cannot do anything yet. */
export interface DaemonCoordinator {
  status(): DaemonStatus;
}

/**
 * Creates a coordinator without opening a store.
 *
 * Validates configuration first, so a rejected configuration leaves nothing running. The
 * ledger is opened by `start()`, which arrives with step 5 of the plan.
 */
export function createCoordinator(options: DaemonOptions): DaemonCoordinator {
  if (options.databasePath === '') {
    throw new TypeError('a database path is required');
  }
  return {
    status: () => ({
      lifecycle: 'CREATED',
      startup: 'IDLE',
      health: 'DEGRADED',
      outstandingCount: 0,
      schemaVersion: null,
    }),
  };
}
