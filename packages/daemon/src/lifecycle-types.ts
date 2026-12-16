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
 * Phases of one startup or reacquisition attempt, in the order they must occur.
 *
 * Not lifecycle values: each admits only its successor event, so there is one failure path
 * and no half-started state. `VERIFYING`, `BINDING`, and `HEARTBEATING` are not optimistic
 * labels for a single `RECOVERING` step - readiness requires all five, and reaching
 * `READY` after recovery alone would publish a coordinator that has not bound a listener
 * or confirmed a heartbeat.
 */
export type DaemonStartupPhase =
  'IDLE' | 'ACQUIRING' | 'VERIFYING' | 'RECOVERING' | 'BINDING' | 'HEARTBEATING';

/** Lease health: whether this process currently owns the database. */
export type LeaseHealth = 'HEALTHY' | 'DEGRADED';

/** The store resource phase, exposed to admission so a closed store is never used. */
export type StorePhase = 'NONE' | 'OPENING' | 'OPEN' | 'CLOSING';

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
  /**
   * Lifecycle this attempt will return to if it fails.
   *
   * There is deliberately no `shutdownRequested` flag: a shutdown is a lifecycle of its
   * own (`STOPPING`), not a drain happening to coincide with quiescing. The previous
   * boolean could be set while the lifecycle stayed `QUIESCING`, which is how a coordinator
   * could resume into a heartbeat that had stopped.
   */
  readonly origin: DaemonLifecycle | null;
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
  /** Whether a store exists to serve the operation. */
  readonly storePhase: StorePhase;
  /** True when the dispatch named by a settlement is currently outstanding. */
  readonly outstandingTarget: boolean;
  /** True when no dispatch is outstanding, so recovery and stopping are permitted. */
  readonly drained: boolean;
  /** An operator or attempt recovery is still running or awaiting local settlement. */
  readonly recoveryInFlight: boolean;
  /** An open, close, bind, unbind, or heartbeat start is still unresolved. */
  readonly resourceCleanupInFlight: boolean;
  /**
   * The heartbeat timer is stopping but the store may still be open. A shutdown drain and
   * a degraded coordinator both keep admits until settlement has drained; this is not the
   * same as teardown of the store or listeners.
   */
  readonly heartbeatStopping: boolean;
}

/** How a coordinator reached its current state, for diagnostics only. */
export type ReacquisitionSource = 'startup' | 'operator' | 'none';
