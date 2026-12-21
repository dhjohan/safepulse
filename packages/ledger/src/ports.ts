/**
 * Ledger ports.
 *
 * Two ports, not one. An agent can create work, record what it observed, and
 * request dispatch. An operator can settle outcomes, authorize retries, run
 * recovery, and run maintenance.
 *
 * Keeping these as separate interfaces is the whole point: a future
 * authenticated daemon boundary can hand an agent a `AgentLedgerPort` and be
 * sure by construction that it cannot resolve an ambiguity or consume a retry
 * authorization.
 *
 * Every method returns `LedgerResult` and every mutating method takes an
 * `expectedRecordVersion`, so a caller can never silently overwrite state it
 * did not read.
 */

import type { Identifier } from '@safepulse/schema';

import type { LedgerError, LedgerResult } from './errors.js';
import type {
  CollisionDecision,
  CollisionQueryRequest,
  CommitRequest,
  EvidenceCommandRequest,
  GetIntentRequest,
  HumanResolutionCommandRequest,
  IntegrityReport,
  LedgerClaim,
  LedgerEngineInfo,
  LedgerIntent,
  LedgerRetryAuthorization,
  PrepareIntentRequest,
  RecordDispatchStartRequest,
  RecoveryReport,
  RecoveryRequest,
  RetentionPolicy,
  RetentionReport,
  RetryAuthorizationCommandRequest,
  SupersedingIntentCommandRequest,
  TargetEvidenceCommandRequest,
  UnknownOutcomeCommandRequest,
} from './types.js';
import type { MemberDescriptor } from './ownership-types.js';

/** Operations available to an agent. */
export interface AgentLedgerPort {
  /** Durably prepares an intent, or fails without writing anything. */
  prepareIntent(request: PrepareIntentRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Reads one intent without mutating the ledger. */
  getIntent(request: GetIntentRequest): Promise<LedgerResult<LedgerIntent>>;

  /**
   * Durably records that dispatch is starting.
   *
   * After this succeeds, the caller may invoke the external mutation. A crash
   * at any point after this commit must be recovered as `UNKNOWN_OUTCOME`, so
   * this call must never be retried automatically.
   */
  recordDispatchStart(request: RecordDispatchStartRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Records a definite successful response. */
  commitDispatchedIntent(request: CommitRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Records a pre-dispatch policy denial. Nothing was ever sent. */
  markFailedSafe(request: CommitRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Promotes an ambiguous or interrupted outcome to unknown. */
  markUnknownOutcome(request: UnknownOutcomeCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Appends inconclusive evidence, leaving the outcome unsettled. */
  recordInconclusiveProbe(request: EvidenceCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Records commit evidence from a read-only probe. */
  reconcileCommit(request: EvidenceCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Records absence evidence from a read-only probe. */
  reconcileAbsent(request: EvidenceCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Applies evidence to one target of a multi-target intent. */
  applyTargetEvidence(request: TargetEvidenceCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Reports whether candidate natural keys are currently blocked. */
  evaluateIntentCollision(request: CollisionQueryRequest): Promise<LedgerResult<CollisionDecision>>;

  /** Reads the claims currently held for one intent. */
  listClaims(intentId: Identifier): Promise<LedgerResult<readonly LedgerClaim[]>>;
}

/** Operations reserved for an operator. */
export interface OperatorLedgerPort {
  /** Escalates an unknown intent to human resolution. */
  requestHumanResolution(request: CommitRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Records an operator decision. An operator cannot declare absence. */
  resolveHuman(request: HumanResolutionCommandRequest): Promise<LedgerResult<LedgerIntent>>;

  /** Persists a retry authorization without consuming it. */
  registerRetryAuthorization(
    request: RetryAuthorizationCommandRequest,
  ): Promise<LedgerResult<LedgerRetryAuthorization>>;

  /**
   * Creates the superseding intent and consumes its authorization atomically.
   *
   * Two concurrent callers presenting the same grant must produce exactly one
   * prepared intent.
   */
  createSupersedingIntent(
    request: SupersedingIntentCommandRequest,
  ): Promise<LedgerResult<LedgerIntent>>;

  /** Promotes every unfinished intent to `UNKNOWN_OUTCOME`. */
  runRecovery(request: RecoveryRequest): Promise<LedgerResult<RecoveryReport>>;

  /** Compacts only records that were never dispatched. */
  runRetention(policy: RetentionPolicy): Promise<LedgerResult<RetentionReport>>;

  /** Verifies projections against stored records without mutating anything. */
  inspectIntegrity(): Promise<LedgerResult<IntegrityReport>>;
}

/** Engines report their identity and contract versions for diagnosis. */
export interface LedgerEngineDescriptor {
  describe(): Promise<LedgerResult<LedgerEngineInfo>>;
}

/** A complete store, used by the daemon that owns the trust boundary. */
export interface LedgerStore extends AgentLedgerPort, OperatorLedgerPort, LedgerEngineDescriptor {
  /**
   * Renews the lease, and reports whether renewal succeeded.
   *
   * A lease expires whether or not the owner is doing anything, so an idle host loses
   * ownership at the TTL without a way to renew it: ordinary operations do not renew,
   * and only long recovery and retention sweeps do. This is the host's hook for driving
   * that renewal on its own cadence.
   *
   * The ledger deliberately owns no timer here. A timer would have to be cancelled,
   * would keep the process alive, and would fire during a sweep the sweep itself should
   * be fencing. Scheduling belongs to the host that knows when it is idle.
   *
   * A handle that cannot renew -
   * a member connection or one opened read-only - fails loudly rather than returning
   * success it cannot mean.
   */
  heartbeat(): Promise<LedgerResult<void>>;

  /** Closes the store. Recovery and retention must not run afterwards. */
  close(): Promise<LedgerResult<void>>;

  /**
   * Produces a descriptor a worker isolate can use to open a member connection.
   *
   * Available only on a handle that holds the lease, so "become a member" requires
   * already being the owner. Members verify the fence but never renew, release, or
   * recover.
   */
  describeMember(): Promise<LedgerResult<MemberDescriptor>>;
}

/** Narrowing helper for result inspection in tests and callers. */
export function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

/** Narrowing helper for the failure branch. */
export function unwrapError<T>(result: LedgerResult<T>): LedgerError {
  if (result.ok) {
    throw new Error('expected a ledger failure, received a successful result');
  }
  return result.error;
}
