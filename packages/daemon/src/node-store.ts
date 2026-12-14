/**
 * `@safepulse/daemon/node` — the store-backed coordinator adapter.
 *
 * This is the only entrypoint allowed to touch a file or a Node built-in. The coordinator,
 * its SQLite store, its timers, and its startup sequence live behind it, so the pure root
 * export stays host-free.
 *
 * E2 scope: this module exists so the purity boundary is real and the configuration surface
 * is correct. The coordinator itself arrives with the following steps of the plan, one
 * behaviour at a time, each preceded by its failing test.
 */

import { isValidHeartbeatCadence } from '@safepulse/ledger';
import { DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_OWNERSHIP_TTL_MS } from '@safepulse/ledger';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import { initialStatus } from './lifecycle-model.js';
import type { DaemonStatus } from './index.js';

/** Everything a coordinator needs to be started. */
export interface DaemonOptions {
  readonly databasePath: string;
  readonly ownerId?: string;
  /** Defaults to the ledger's `DEFAULT_OWNERSHIP_TTL_MS`. */
  readonly ownershipTtlMs?: number;
  /** Defaults to the ledger's `DEFAULT_HEARTBEAT_INTERVAL_MS`. */
  readonly heartbeatIntervalMs?: number;
  /** Defaults to the contract's 30-second response timeout. */
  readonly quiescenceTimeoutMs?: number;
  readonly nowMs?: () => number;
  /** Drives renewal cadence. Injected so no test waits on a real timer. */
  readonly scheduler?: HeartbeatScheduler;
}

/** Renewal scheduling, owned by the daemon rather than by the ledger. */
export interface HeartbeatScheduler {
  start(intervalMs: number, onTick: () => void): void;
  stop(): void;
}

/** A coordinator that cannot do anything yet. */
export interface DaemonCoordinator {
  status(): DaemonStatus;
}

const DEFAULT_QUIESCENCE_TIMEOUT_MS = 30_000;

/** The ledger rejects this for durability reasons; so does the daemon. */
const MEMORY_PATH = ':memory:';

function status(over: Partial<DaemonStatus> = {}): DaemonStatus {
  return {
    ...initialStatus(),
    lifecycle: 'CREATED',
    startup: 'IDLE',
    health: 'DEGRADED',
    ...over,
  };
}

/**
 * Validates configuration without opening a store.
 *
 * Every rule here is checked **before** a database is opened, so a rejected configuration
 * cannot leave a lease being renewed for a daemon that never started. That is the property
 * ADR 0007's `createCoordinator`/`start` split exists for.
 */
export function validateDaemonOptions(options: DaemonOptions): DaemonResult<void> {
  if (typeof options.databasePath !== 'string' || options.databasePath === '') {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'a database path is required',
      { field: 'databasePath' },
      ['operator-action'],
    );
  }
  if (options.databasePath === MEMORY_PATH) {
    // An in-memory database cannot hold a WAL journal, so it cannot satisfy the ledger's
    // durability contract. Accepting it here would defer the failure to the store, where it
    // arrives as a storage error rather than a configuration error.
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'an in-memory database cannot satisfy the ledger durability contract',
      { field: 'databasePath', reason: 'UNSUPPORTED_IN_MEMORY' },
      ['operator-action'],
    );
  }

  const ttlMs = options.ownershipTtlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  // The ledger's own predicate, reused rather than re-derived, so the two can never
  // disagree about what is legal.
  if (!isValidHeartbeatCadence(ttlMs, heartbeatIntervalMs)) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'heartbeat interval must be at most one third of the lease lifetime',
      { field: 'heartbeatIntervalMs', ttlMs: String(ttlMs) },
      ['operator-action'],
    );
  }

  const quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
  if (!Number.isSafeInteger(quiescenceTimeoutMs) || quiescenceTimeoutMs <= 0) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'quiescence timeout must be a positive integer of milliseconds',
      { field: 'quiescenceTimeoutMs' },
      ['operator-action'],
    );
  }

  // A half-injected clock is worse than no injection: the coordinator would read one clock
  // and the store another, and expiry would mean two different things.
  const hasClock = options.nowMs !== undefined;
  const hasScheduler = options.scheduler !== undefined;
  if (hasClock !== hasScheduler) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'a clock and a scheduler must be supplied together',
      {
        field: hasClock ? 'scheduler' : 'nowMs',
        reason: hasClock ? 'MISSING_SCHEDULER' : 'MISSING_CLOCK',
      },
      ['operator-action'],
    );
  }

  return daemonOk(undefined);
}

/**
 * Creates a coordinator without opening a store.
 *
 * Returns a bounded result rather than throwing: a rejected configuration is an operator
 * problem with a fix, and it must not arrive as an exception from a constructor.
 */
export function createCoordinator(options: DaemonOptions): DaemonResult<DaemonCoordinator> {
  const validated = validateDaemonOptions(options);
  if (!validated.ok) {
    return validated;
  }
  return daemonOk({
    status: () => status(),
  });
}
