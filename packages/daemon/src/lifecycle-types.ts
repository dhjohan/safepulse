/**
 * Lifecycle and lease-health types for the daemon.
 *
 * Two dimensions, deliberately. `DEGRADED` is not a lifecycle value, because a single enum
 * cannot say "quiescing *and* lease-lost", and losing that pair is how a coordinator forgets
 * the drain it was already waiting for. See ADR 0006.
 */

/** Lifecycle: what the coordinator is doing right now. */
export type DaemonLifecycle = 'CREATED' | 'READY' | 'QUIESCING' | 'STOPPING' | 'STOPPED';

/**
 * Phases of one startup or reacquisition attempt.
 *
 * Not lifecycle values. They share one failure path and admit nothing but completing or
 * failing, so giving them transitions of their own would invent half-started states with
 * no safe meaning.
 */
export type DaemonStartupPhase = 'IDLE' | 'ACQUIRING' | 'RECOVERING';

/** Lease health: whether this process currently owns the database. */
export type LeaseHealth = 'HEALTHY' | 'DEGRADED';

/** The pair a coordinator carries. */
export interface LifecycleHealth {
  readonly lifecycle: DaemonLifecycle;
  readonly health: LeaseHealth;
}

/** What `status` reports. Lifecycle, health, and work in flight. */
export interface DaemonStatus {
  readonly lifecycle: DaemonLifecycle;
  readonly startup: DaemonStartupPhase;
  readonly health: LeaseHealth;
  /** Count of outstanding dispatches — the work quiescence waits for. */
  readonly outstandingCount: number;
  /** Schema version of the store this coordinator owns, once opened. */
  readonly schemaVersion: number | null;
}

/**
 * Everything the admission model is allowed to look at.
 *
 * A caller's identity is deliberately absent: authority comes from which facade the caller
 * reached, never from a field an argument could supply.
 */
export interface CoordinatorContext {
  readonly lifecycle: DaemonLifecycle;
  readonly startup: DaemonStartupPhase;
  readonly health: LeaseHealth;
  /** True when the dispatch named by a settlement is currently outstanding. */
  readonly outstandingTarget: boolean;
  /** True when quiescence has drained and recovery is therefore permitted. */
  readonly drained: boolean;
}

/** How a coordinator reached its current state, for diagnostics only. */
export type ReacquisitionSource = 'startup' | 'operator' | 'none';
