/**
 * SQLite-backed durable intent ledger.
 *
 * This is the only module that opens a file. It is reachable from
 * `@safepulse/ledger/node` and never from the pure root export.
 *
 * Design rules enforced here:
 *
 * - `record_json` is the authoritative record. Projection columns exist for
 *   querying and referential integrity, never as a second source of truth.
 * - Every safety-critical write runs inside `BEGIN IMMEDIATE`, so a collision
 *   check and the write it protects cannot interleave with another connection.
 * - All domain decisions come from `@safepulse/schema`. This module never
 *   invents a state transition.
 * - Engine exceptions are converted into bounded envelopes. A thrown engine
 *   error never escapes the adapter.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import Database from 'better-sqlite3';
import {
  applyTargetEvidence as applyTargetEvidenceDomain,
  buildSupersedingIntent,
  commitDispatchedIntent as commitDispatchedIntentDomain,
  markDispatched,
  markFailedSafe as markFailedSafeDomain,
  markUnknownOutcome as markUnknownOutcomeDomain,
  parseIntentRecord,
  parseTimestampOrderingKey,
  reconcileAbsent as reconcileAbsentDomain,
  reconcileCommit as reconcileCommitDomain,
  recordInconclusiveProbe as recordInconclusiveProbeDomain,
  recoverFromCrash,
  requestHumanResolution as requestHumanResolutionDomain,
  resolveHuman as resolveHumanDomain,
  validateRetryAuthorization,
  type DomainResult as SchemaResult,
  type Identifier,
  type IntentRecord,
  type IntentState,
  type NaturalKey,
} from '@safepulse/schema';

import { claimDispositionFor } from '../claims.js';
import {
  DISPATCH_PROTOCOL_VERSION,
  LEDGER_SCHEMA_VERSION,
  type NaturalKeyClaimDisposition,
} from '../constants.js';
import {
  createLedgerError,
  failure,
  fromSchemaError,
  ok,
  type LedgerError,
  type LedgerResult,
} from '../errors.js';
import type { AgentLedgerPort, LedgerStore, OperatorLedgerPort } from '../ports.js';
import { isRecordVersion } from '../types.js';
import type {
  CollisionBlocker,
  CollisionDecision,
  CollisionQueryRequest,
  CommitRequest,
  EvidenceCommandRequest,
  GetIntentRequest,
  HumanResolutionCommandRequest,
  IntegrityProblem,
  IntegrityReport,
  LedgerClaim,
  LedgerEngineInfo,
  LedgerIntent,
  LedgerRetryAuthorization,
  PrepareIntentRequest,
  RecordVersion,
  RecoveryReport,
  RecoveryRequest,
  RetentionPolicy,
  RetentionReport,
  RetryAuthorizationCommandRequest,
  SupersedingIntentCommandRequest,
  TargetEvidenceCommandRequest,
  UnknownOutcomeCommandRequest,
} from '../types.js';
import {
  ensureProcessKeyColumn,
  inspectOwnershipSchema,
  LEDGER_MIGRATIONS,
  ownershipColumns,
  PROCESS_KEY_MIGRATION_VERSION,
  SUPPORTED_SCHEMA_VERSION,
  type OwnershipSchemaShape,
} from './migrations.js';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_OWNERSHIP_TTL_MS,
  isValidHeartbeatCadence,
  type OwnershipLease,
  type OwnershipOptions,
} from '../ownership-types.js';
import {
  canonicalDatabasePath,
  describeMember,
  findEntry,
  joinEntry,
  processKey,
  processOwnerId,
  recordAcquisition,
  removeHolder,
  renewEntry,
  type HolderSlot,
  type MemberDescriptor,
} from './ownership-registry.js';
import {
  acquireOwnership,
  bootstrapOwnership,
  readOwnership,
  releaseOwnership,
  renewOwnership,
  verifyOwnership,
} from './ownership.js';
import { runInImmediateTransaction } from './transaction.js';

const NANOS_PER_DAY = 86_400_000_000_000n;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_INTEGRITY_PROBLEMS = 32;

interface IntentRow {
  readonly intent_id: string;
  readonly contract_version: number;
  readonly record_json: string;
  readonly record_version: number;
  readonly state: string;
  readonly operation: string;
  readonly adapter: string;
  readonly surface: string;
  readonly payload_storage: string;
  readonly payload_sha256: string;
  readonly supersedes_intent_id: string | null;
  readonly superseded_by_intent_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly dispatched_at: string | null;
}

/**
 * Rows that retention may compact.
 *
 * Two classes, with different consequences:
 *
 * - `FAILED_SAFE`: nothing was ever dispatched, so no collision history is lost and
 *   a digest tombstone is enough.
 * - `RECONCILED_ABSENT` / `ABORTED`: these assert that a mutation did not land or was
 *   abandoned. That assertion is exactly what makes the key require authorization, so
 *   it is retained as a key constraint rather than discarded.
 *
 * Every target must also be compactable. Aggregate state alone is not enough: a
 * `HUMAN_RESOLVED` override can leave an `ABORTED` intent holding a committed target,
 * and compacting that would destroy committed collision history.
 *
 * The exclusions are about current state, not history:
 *
 * - an original of an **unconsumed** grant, which deleting would strand;
 * - a direct successor that is still unresolved, which may later return its claim;
 * - a record that has **handed its key to another intent**, because the constraint
 *   table holds exactly one row per natural key and the current owner is the record
 *   that must map to a tombstone;
 * - a record whose key is already constrained by **another** tombstone, which is the
 *   same key seen a generation later.
 *
 * The last two are what make a multi-generation chain safe to sweep. Without them a
 * chain of compactable absent records is all selected at once, and the second
 * tombstone collides on the natural-key primary key: the transaction aborts with
 * `E_LEDGER_INVARIANT`, integrity reports nothing wrong, and every later sweep fails
 * identically. That is a livelock rather than corruption, but it makes retention
 * permanently unusable on exactly the shape this ledger produces.
 *
 * They apply only to the class that writes a key constraint — the absent and
 * aborted tombstones. A `FAILED_SAFE` record retains no
 * constraint, so it cannot collide and stays eligible even when its key belongs to
 * someone else. Excluding it would strand every failed-safe successor whose claim was
 * handed back to its original.
 *
 * The cost is deliberate: an intermediate generation whose key is retained elsewhere
 * is never compacted. Keeping it is conservative, it does not block any other work,
 * and it avoids inventing a per-target ownership model to reclaim a handful of rows.
 */
const RETENTION_ELIGIBLE_PREDICATE = `intents.state IN ('FAILED_SAFE', 'RECONCILED_ABSENT', 'ABORTED')
         AND NOT EXISTS (
           SELECT 1 FROM targets t
           WHERE t.intent_id = intents.intent_id
             AND t.target_state NOT IN ('FAILED_SAFE', 'RECONCILED_ABSENT', 'ABORTED')
         )
         AND NOT EXISTS (
           SELECT 1 FROM retry_authorizations r
           WHERE r.original_intent_id = intents.intent_id
             AND r.consumed_by_intent_id IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM intents s
           WHERE s.supersedes_intent_id = intents.intent_id
             AND s.state IN ('INTENT_PREPARED', 'DISPATCHED', 'UNKNOWN_OUTCOME', 'NEEDS_HUMAN_RESOLUTION')
         )
         AND (
           intents.state = 'FAILED_SAFE'
           OR (
             NOT EXISTS (
               SELECT 1 FROM targets t
               JOIN natural_key_claims c ON c.natural_key = t.natural_key
               WHERE t.intent_id = intents.intent_id
                 AND c.intent_id <> intents.intent_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM targets t
               JOIN retained_key_constraints r ON r.natural_key = t.natural_key
               WHERE t.intent_id = intents.intent_id
                 AND r.tombstone_intent_id <> intents.intent_id
             )
           )
         )`;

/** Digests one stored record exactly as persisted, for tombstone verification. */
function digestOfRecordJson(recordJson: string): string {
  return createHash('sha256').update(recordJson, 'utf8').digest('hex');
}

/**
 * Columns read for every intent row.
 *
 * The record is parsed and compared in TypeScript rather than through
 * `json_extract`, because a malformed record must be *reported* as corrupt, not
 * turned into a failing query that hides which row is damaged.
 */
const INTENT_ROW_COLUMNS = `intent_id, contract_version, record_json, record_version, state,
  operation, adapter, surface, payload_storage, payload_sha256, supersedes_intent_id,
  superseded_by_intent_id, created_at, updated_at, dispatched_at`;

interface ClaimRow {
  readonly natural_key: string;
  readonly intent_id: string;
  readonly target_id: string;
  readonly disposition: string;
  readonly updated_at: string;
}

interface AuthorizationRow {
  readonly authorization_id: string;
  readonly authorization_json: string;
  readonly consumed_by_intent_id: string | null;
}

/** Options for opening a ledger database. */
export interface OpenLedgerStoreOptions {
  /**
   * Filesystem path to the database file. Never inside the repository tree.
   *
   * `:memory:` is rejected. An in-memory database cannot hold a WAL journal, and
   * a ledger that silently dropped its own durability guarantee for a special
   * path would be worse than one that refuses. Tests use a temporary directory.
   */
  readonly databasePath: string;
  /**
   * Lease settings. Omitted means a per-process default owner identifier with the
   * default TTL and heartbeat; the lease is still acquired and enforced either way.
   */
  readonly ownership?: Partial<OwnershipOptions> | undefined;
}

/**
 * True when a superseded record may hand this key to a successor.
 *
 * Only `REQUIRES_AUTHORIZATION` qualifies: the record must have ended in a
 * reconciled absence or been aborted. Anything else — committed, prepared,
 * dispatched, unknown, human-resolution — either still holds the key or must never
 * release it.
 */
function supersededTargetPermitsTransfer(record: IntentRecord, naturalKey: NaturalKey): boolean {
  const target = record.targets.find((candidate) => candidate.naturalKey === naturalKey);
  if (target === undefined) {
    return false;
  }
  return claimDispositionFor(target.targetState) === 'REQUIRES_AUTHORIZATION';
}

function toLedger<T>(result: SchemaResult<T>): LedgerResult<T> {
  return result.ok ? ok(result.value) : failure(fromSchemaError(result.error));
}

/** Maps an engine exception to a bounded envelope without copying its text. */
function mapEngineError(error: unknown): LedgerError {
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
  // A constraint violation is never an I/O problem. Reaching one means this
  // adapter asked the engine to store something its own schema forbids, so it is
  // reported as an invariant violation rather than a transient storage fault.
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    return createLedgerError({
      code: 'E_LEDGER_INVARIANT',
      message: 'the ledger refused an operation that would violate a storage invariant',
      details: { reason: 'CONSTRAINT' },
      agentActions: ['await-human-resolution'],
    });
  }
  return createLedgerError({
    code: 'E_LEDGER_IO',
    message: 'the ledger could not complete a storage operation',
    details: { reason: 'IO' },
    agentActions: ['await-human-resolution'],
  });
}

function blockerError(blocker: CollisionBlocker): LedgerError {
  return createLedgerError({
    code: blocker.code,
    message: 'candidate intent collides with an existing target outcome',
    details: { naturalKey: blocker.naturalKey, state: blocker.state },
    agentActions:
      blocker.code === 'E_RETRY_NOT_AUTHORIZED'
        ? ['request-retry-authorization', 'create-superseding-intent']
        : ['reconcile-read-only'],
  });
}

/**
 * Synchronous storage core.
 *
 * The engine is synchronous, so the core is too. `adaptLedgerStore` adds the
 * promise surface the ports declare, which keeps every public method honest
 * about being async-by-contract without sprinkling no-op awaits through it.
 */
class SqliteLedgerCore {
  private readonly db: Database.Database;
  private closed = false;
  /**
   * Whether this store instance has completed a recovery sweep.
   *
   * A freshly opened store starts closed, because an unfinished record may exist
   * from a previous process. Mutations are refused until `runRecovery` commits
   * successfully; reads stay available so an operator can inspect before deciding.
   */
  private recoveryCompleted = false;
  /** The lease this store holds, or null for a read-only store. */
  private readonly lease: OwnershipLease | null;
  private readonly ttlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly nowMs: () => number;
  /** Set once ownership is lost; no further write is attempted. */
  private ownershipLost = false;
  /**
   * A renewal performed inside the current transaction, not yet durable.
   *
   * Held here rather than written to the registry immediately because a sweep's renewal
   * rolls back with the transaction. Advancing process-local bookkeeping on a rolled-back
   * renewal is how a live owner becomes releasable by another handle.
   */
  private pendingRenewalMs: number | null = null;
  private readonly readOnly: boolean;
  /** Only the owning connection renews and releases the lease. */
  private readonly isLeaseHolder: boolean;
  /**
   * This handle's claim on one generation of the registry entry, or null for a member or
   * read-only store.
   *
   * Held directly rather than re-derived at close from the database path and owner id,
   * because a slot carries the generation: a handle from a superseded generation must be
   * inert, and a path-keyed lookup would hand it the live entry instead.
   */
  private readonly slot: HolderSlot | null;
  /** Canonical identity, for descriptors handed to worker isolates. */
  private readonly databasePath: string;

  constructor(
    db: Database.Database,
    ownership: {
      readonly lease: OwnershipLease;
      readonly ttlMs: number;
      readonly heartbeatIntervalMs?: number;
      readonly nowMs: () => number;
    } | null,
    readOnly = false,
    options?: {
      readonly isLeaseHolder?: boolean;
      readonly databasePath?: string;
      readonly slot?: HolderSlot | null;
    },
  ) {
    this.db = db;
    this.lease = ownership?.lease ?? null;
    this.ttlMs = ownership?.ttlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
    this.heartbeatIntervalMs = ownership?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.nowMs = ownership?.nowMs ?? Date.now;
    this.readOnly = readOnly;
    this.isLeaseHolder = options?.isLeaseHolder ?? true;
    this.slot = options?.slot ?? null;
    this.databasePath = options?.databasePath ?? '';
    // A member connection is subordinate to an owner that already swept the database.
    // Without this it would either refuse every write (gate closed) or, worse, run its
    // own recovery and promote the owner's live work.
    this.recoveryCompleted = !this.isLeaseHolder;
  }

  /**
   * Renews the lease now.
   *
   * Public so a host can drive it from its own cadence. The ledger takes no timer: it
   * would have to be cancelled, would keep the process alive, and would fire during a
   * sweep that should be fencing itself.
   *
   * A handle that cannot renew fails rather than reporting a success it cannot mean, so a
   * host cannot mistake a read-only store or a worker member for a live owner.
   */
  heartbeat(): LedgerResult<void> {
    if (this.closed) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_IO',
          message: 'the ledger store is closed',
          details: { reason: 'CLOSED' },
        }),
      );
    }
    if (this.lease === null || this.readOnly) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_IO',
          message: 'this store holds no lease and cannot renew one',
          details: { reason: 'READ_ONLY' },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    if (!this.isLeaseHolder) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_IO',
          message: 'a member connection cannot renew the owner lease',
          details: { reason: 'NOT_LEASE_HOLDER' },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    if (this.ownershipLost) {
      // Fenced once, fenced forever: a clock that moves backwards must not make a
      // renewal that already failed look possible again.
      return failure(
        createLedgerError({
          code: 'E_LEDGER_OWNERSHIP_LOST',
          message: 'this process no longer owns the ledger',
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    let nowMs: number;
    try {
      nowMs = this.nowMs();
    } catch {
      // A clock fault proves nothing about ownership, so this fences this
      // renewal only: ownership is not latched, and a later heartbeat with a
      // healthy clock can still renew a live lease.
      return failure(clockFailure());
    }
    const renewed = renewOwnership(this.db, this.lease, { ttlMs: this.ttlMs, nowMs });
    if (!renewed.ok) {
      this.ownershipLost = true;
      this.recoveryCompleted = false;
      return renewed;
    }
    // Renewal succeeded, so the process-local entry must learn the new deadline. Without
    // it the registry keeps the old expiry and this process's own next open treats its
    // still-live lease as expired and reacquires - bumping the token for no reason.
    if (this.slot !== null) {
      renewEntry(this.slot, this.lease, nowMs + this.ttlMs);
    }
    return ok(undefined);
  }

  /* ---------------------------------------------------------------- *
   * Transaction and engine helpers
   * ---------------------------------------------------------------- */

  /**
   * Runs a write transaction.
   *
   * The recovery gate lives here rather than in each method: every mutating
   * operation in this adapter reaches the database through this one function, so
   * there is exactly one place a future method can forget to check.
   */
  private inTransaction<T>(
    work: () => LedgerResult<T>,
    options?: { readonly allowedBeforeRecovery?: boolean },
  ): LedgerResult<T> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    if (this.readOnly) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_IO',
          message: 'this store was opened read-only and cannot accept writes',
          details: { reason: 'READ_ONLY' },
        }),
      );
    }
    if (this.ownershipLost) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_OWNERSHIP_LOST',
          message: 'this process no longer owns the ledger',
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    if (!this.recoveryCompleted && options?.allowedBeforeRecovery !== true) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_RECOVERY_REQUIRED',
          message: 'recovery must complete before the ledger accepts mutations',
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    // Fenced at start and again before commit: a transaction can outlive its lease,
    // and `BEGIN IMMEDIATE` is what makes the pre-commit check sufficient rather
    // than merely optimistic.
    const startFence = this.fence();
    if (startFence !== null) {
      return failure(startFence);
    }
    // Cleared before every transaction so a renewal from an earlier, rolled-back attempt
    // can never be published by this one.
    this.pendingRenewalMs = null;
    const outcome = runInImmediateTransaction(this.db, work, mapEngineError, {
      beforeCommit: () => this.fence(),
      afterCommit: () => {
        this.applyPendingRenewal();
      },
    });
    if (!outcome.ok) {
      this.pendingRenewalMs = null;
    }
    return outcome;
  }

  /**
   * Publishes a renewal that survived the commit.
   *
   * Only reached after `COMMIT`, so the registry cannot learn about an expiry the database
   * does not have. Cleared either way on the next transaction to avoid carrying a stale
   * value into an unrelated operation.
   */
  private applyPendingRenewal(): void {
    const renewedExpiry = this.pendingRenewalMs;
    this.pendingRenewalMs = null;
    if (renewedExpiry === null || this.slot === null || this.lease === null) {
      return;
    }
    renewEntry(this.slot, this.lease, renewedExpiry);
  }

  /**
   * Renews the lease from inside a long transaction.
   *
   * A recovery or retention sweep over many records can outlive its lease. Without this
   * the sweep fails the pre-commit fence despite being perfectly healthy. The renewal is
   * a liveness aid only: it rolls back with the transaction and never replaces the
   * pre-commit check.
   */
  private renewOwnershipIfDue(deadline: { nextAtMs: number }): LedgerResult<void> {
    if (this.lease === null || !this.isLeaseHolder) {
      return ok(undefined);
    }
    let now: number;
    try {
      now = this.nowMs();
    } catch {
      // Same boundary as the fence: a clock fault fails this sweep attempt
      // bounded and rolls it back with the rest of the transaction.
      return failure(clockFailure());
    }
    if (now < deadline.nextAtMs) {
      return ok(undefined);
    }
    const renewed = renewOwnership(this.db, this.lease, { ttlMs: this.ttlMs, nowMs: now });
    if (!renewed.ok) {
      this.ownershipLost = true;
      this.recoveryCompleted = false;
      return renewed;
    }
    // Recorded, not published: this statement is inside the sweep's transaction and rolls
    // back with it. The registry learns the new expiry only from `applyPendingRenewal`,
    // which runs after a successful commit.
    this.pendingRenewalMs = now + this.ttlMs;
    // Deadline-driven rather than count-driven: a record count is an arbitrary unit that
    // is too eager for fast records and too late for slow ones, and lease expiry is
    // measured in time.
    deadline.nextAtMs = now + this.heartbeatIntervalMs;
    return ok(undefined);
  }

  /** Returns a bounded error when this store no longer owns the database. */
  private fence(): LedgerError | null {
    if (this.lease === null) {
      return null;
    }
    let nowMs: number;
    try {
      nowMs = this.nowMs();
    } catch {
      // A clock fault proves nothing about ownership, so this returns a bounded
      // fence failure for the current operation - the transaction is refused or
      // rolled back - without latching ownership loss. A healthy clock can
      // resume on a still-valid lease.
      return clockFailure();
    }
    const verified = verifyOwnership(this.db, this.lease, nowMs);
    if (!verified.ok) {
      this.ownershipLost = true;
      this.recoveryCompleted = false;
      return verified.error;
    }
    return null;
  }

  /**
   * Rolls back outside a transaction helper, for the read-snapshot path.
   *
   * A rollback can legitimately fail when SQLite already aborted the
   * transaction, so the secondary failure is discarded here; the primary
   * failure has already been mapped to a bounded envelope.
   */
  private rollbackAfterFailure(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // Intentionally ignored: the original failure is the one reported.
    }
  }

  private appendEvent(
    intentId: string,
    eventKind: string,
    occurredAt: string,
    detail: Readonly<Record<string, string | number | null>>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO ledger_events (intent_id, event_kind, occurred_at, detail_json)
         VALUES (?, ?, ?, ?)`,
      )
      .run(intentId, eventKind, occurredAt, JSON.stringify(detail));
  }

  private findIntentRow(intentId: string): IntentRow | null {
    const row = this.db
      .prepare(`SELECT ${INTENT_ROW_COLUMNS} FROM intents WHERE intent_id = ?`)
      .get(intentId) as IntentRow | undefined;
    return row ?? null;
  }

  private readIntent(intentId: string): LedgerResult<LedgerIntent> {
    const row = this.findIntentRow(intentId);
    if (row === null) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_NOT_FOUND',
          message: 'the intent is not in the ledger',
          details: { intentId },
        }),
      );
    }
    return this.parseRow(row);
  }

  private parseRow(row: IntentRow): LedgerResult<LedgerIntent> {
    if (!isRecordVersion(row.record_version)) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a stored record version is not a usable optimistic-concurrency token',
          details: { intentId: row.intent_id },
        }),
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(row.record_json);
    } catch {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a stored intent record is not valid JSON',
          details: { intentId: row.intent_id },
        }),
      );
    }
    const parsed = parseIntentRecord(decoded);
    if (!parsed.ok) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a stored intent record no longer satisfies the intent contract',
          details: { intentId: row.intent_id, code: parsed.error.code },
        }),
      );
    }
    // Identity is checked here rather than only by the integrity sweep: a row
    // whose record names a different intent would otherwise be handed to a
    // caller that asked for the row key, and written back under the wrong id.
    if (parsed.value.intentId !== row.intent_id) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a stored record does not match the intent identifier of its row',
          details: { intentId: row.intent_id, reason: 'IDENTITY_MISMATCH' },
        }),
      );
    }
    return ok({ record: parsed.value, recordVersion: row.record_version });
  }

  private writeIntentRow(record: IntentRecord, recordVersion: RecordVersion): void {
    this.db
      .prepare(
        `INSERT INTO intents (
           intent_id, contract_version, record_json, record_version, state, operation,
           adapter, surface, payload_storage, payload_sha256, supersedes_intent_id,
           superseded_by_intent_id, created_at, updated_at, dispatched_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (intent_id) DO UPDATE SET
           record_json = excluded.record_json,
           record_version = excluded.record_version,
           state = excluded.state,
           superseded_by_intent_id = excluded.superseded_by_intent_id,
           updated_at = excluded.updated_at,
           dispatched_at = excluded.dispatched_at`,
      )
      .run(
        record.intentId,
        record.version,
        JSON.stringify(record),
        recordVersion,
        record.state,
        record.operation,
        record.adapter,
        record.surface,
        record.payload.storage,
        record.payload.sha256,
        record.supersedesIntentId,
        record.supersededByIntentId,
        record.createdAt,
        record.updatedAt,
        record.dispatch?.dispatchedAt ?? null,
      );
  }

  /**
   * Returns a borrowed natural-key claim to the intent it was borrowed from.
   *
   * Called when a superseding intent ends without dispatching. The key must go
   * back to the original's disposition rather than disappearing, because the
   * original's absence or abortion is what made the key sensitive in the first
   * place.
   */
  private restoreSupersededClaim(
    record: IntentRecord,
    naturalKey: NaturalKey,
    updatedAt: string,
  ): LedgerResult<void> {
    const originalIntentId = record.supersedesIntentId;
    if (originalIntentId === null) {
      // A plain failed-safe intent simply releases its own key.
      this.db.prepare('DELETE FROM natural_key_claims WHERE natural_key = ?').run(naturalKey);
      return ok(undefined);
    }
    const originalRow = this.findIntentRow(originalIntentId);
    if (originalRow === null) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_INVARIANT',
          message: 'a superseding intent refers to an original intent that is not stored',
          details: { intentId: record.intentId, originalIntentId },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    const original = this.parseRow(originalRow);
    if (!original.ok) {
      return original;
    }
    const originalTarget = original.value.record.targets.find(
      (candidate) => candidate.naturalKey === naturalKey,
    );
    if (originalTarget === undefined) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_INVARIANT',
          message: 'a superseding intent holds a key that the original intent does not',
          details: { intentId: record.intentId, originalIntentId },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    const disposition = claimDispositionFor(originalTarget.targetState);
    if (disposition === null) {
      this.db.prepare('DELETE FROM natural_key_claims WHERE natural_key = ?').run(naturalKey);
      return ok(undefined);
    }
    this.db
      .prepare(
        `INSERT INTO natural_key_claims
           (natural_key, intent_id, target_id, disposition, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (natural_key) DO UPDATE SET
           intent_id = excluded.intent_id,
           target_id = excluded.target_id,
           disposition = excluded.disposition,
           updated_at = excluded.updated_at`,
      )
      .run(naturalKey, originalIntentId, originalTarget.targetId, disposition, updatedAt);
    return ok(undefined);
  }

  /**
   * Refuses an identifier that belonged to a compacted record.
   *
   * Compaction promises the identity is spent. The guard has to be shared: it was
   * originally written only into `prepareIntent`, and `createSupersedingIntent`
   * then happily resurrected a compacted successor identifier — leaving integrity
   * to report `RESURRECTED_INTENT` on a ledger nobody could repair through the API.
   */
  private assertIdentityUnused(intentId: Identifier): LedgerError | null {
    const tombstone = this.db
      .prepare(
        `SELECT intent_id FROM failed_safe_tombstones WHERE intent_id = ?
         UNION ALL
         SELECT intent_id FROM retained_record_tombstones WHERE intent_id = ?`,
      )
      .get(intentId, intentId) as { intent_id: string } | undefined;
    if (tombstone === undefined) {
      return null;
    }
    return createLedgerError({
      code: 'E_LEDGER_CONFLICT',
      message: 'the intent identifier belonged to a compacted record and cannot be reused',
      details: { intentId, reason: 'COMPACTED_IDENTITY' },
      agentActions: ['amend-intent'],
    });
  }

  /** A retained key constraint left by a compacted absent or aborted record. */
  /**
   * Reads a record for validation, whether it is live or was compacted.
   *
   * A retry authorization has to stay verifiable after its original was compacted,
   * otherwise rehydrating it would be impossible and the retained key constraint
   * would block a key that an operator has explicitly authorized.
   */
  private readRecordForValidation(intentId: Identifier): LedgerResult<IntentRecord> {
    const live = this.findIntentRow(intentId);
    if (live !== null) {
      const parsed = this.parseRow(live);
      return parsed.ok ? ok(parsed.value.record) : failure(parsed.error);
    }
    const retained = this.db
      .prepare(
        `SELECT record_json, record_digest FROM retained_record_tombstones WHERE intent_id = ?`,
      )
      .get(intentId) as { record_json: string; record_digest: string } | undefined;
    if (retained === undefined) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_NOT_FOUND',
          message: 'the intent is not in the ledger',
          details: { intentId },
        }),
      );
    }
    if (digestOfRecordJson(retained.record_json) !== retained.record_digest) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a retained record does not match its recorded digest',
          details: { intentId },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(retained.record_json);
    } catch {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a retained record is not valid JSON',
          details: { intentId },
        }),
      );
    }
    const parsed = parseIntentRecord(decoded);
    if (!parsed.ok) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a retained record no longer satisfies the intent contract',
          details: { intentId, code: parsed.error.code },
        }),
      );
    }
    if (parsed.value.intentId !== intentId) {
      // Mirror parseRow's check for live rows: a tombstone whose payload names a
      // different intent must not authorize anything against the row it sits under.
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a retained record does not match the intent identifier of its row',
          details: { intentId, reason: 'IDENTITY_MISMATCH' },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    return ok(parsed.value);
  }

  private retainedConstraintRow(naturalKey: string): {
    natural_key: string;
    tombstone_intent_id: string;
    target_id: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT natural_key, tombstone_intent_id, target_id
         FROM retained_key_constraints WHERE natural_key = ?`,
      )
      .get(naturalKey) as
      { natural_key: string; tombstone_intent_id: string; target_id: string } | undefined;
    return row ?? null;
  }

  private claimRow(naturalKey: string): ClaimRow | null {
    const row = this.db
      .prepare(
        `SELECT natural_key, intent_id, target_id, disposition, updated_at
         FROM natural_key_claims WHERE natural_key = ?`,
      )
      .get(naturalKey) as ClaimRow | undefined;
    return row ?? null;
  }

  /**
   * The live target state behind one claim.
   *
   * A claim is the storage-layer shadow of one target, so the blocker it
   * produces names the state that target is actually in. The projection row
   * cannot legitimately be missing - claims are deleted by the target cascade -
   * so a null return only labels an impossible orphan with its claim class.
   */
  private claimTargetState(intentId: string, targetId: string): IntentState | null {
    const row = this.db
      .prepare(`SELECT target_state FROM targets WHERE intent_id = ? AND target_id = ?`)
      .get(intentId, targetId) as { target_state: string } | undefined;
    return row === undefined ? null : (row.target_state as IntentState);
  }

  /** The compacted terminal state behind one retained constraint. */
  private retainedTerminalState(tombstoneIntentId: string): IntentState | null {
    const row = this.db
      .prepare(`SELECT terminal_state FROM retained_record_tombstones WHERE intent_id = ?`)
      .get(tombstoneIntentId) as { terminal_state: string } | undefined;
    return row === undefined ? null : (row.terminal_state as IntentState);
  }

  /**
   * Rewrites target projections and claims for one intent.
   *
   * Targets are deleted first so the claim cascade runs, then reinserted from
   * the authoritative record. `allowTakeover` is only true when a validated
   * retry authorization has already licensed the keys.
   */
  private replaceTargetsAndClaims(
    record: IntentRecord,
    updatedAt: string,
    allowTakeover: boolean,
  ): LedgerResult<void> {
    // Claims are deleted by the targets cascade, so ownership has to be recorded
    // before the delete if it is needed afterwards.
    const ownedBefore = new Set<string>();
    for (const target of record.targets) {
      const existing = this.claimRow(target.naturalKey);
      if (existing?.intent_id === record.intentId) {
        ownedBefore.add(target.naturalKey);
      }
    }

    this.db.prepare('DELETE FROM targets WHERE intent_id = ?').run(record.intentId);
    const insertTarget = this.db.prepare(
      `INSERT INTO targets (intent_id, target_id, natural_key, target_state, anchor_ref)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const target of record.targets) {
      insertTarget.run(
        record.intentId,
        target.targetId,
        target.naturalKey,
        target.targetState,
        target.anchorRef,
      );
    }

    for (const target of record.targets) {
      const disposition = claimDispositionFor(target.targetState);
      if (disposition === null) {
        // Nothing was dispatched, so this intent holds no claim of its own. If it
        // superseded another intent, however, the key it borrowed still carries
        // the original's collision history: an absent or aborted key must keep
        // requiring authorization. Releasing it here would turn a denied retry
        // into an unguarded one.
        if (!ownedBefore.has(target.naturalKey)) {
          continue;
        }
        const restored = this.restoreSupersededClaim(record, target.naturalKey, updatedAt);
        if (!restored.ok) {
          return restored;
        }
        continue;
      }
      const existing = this.claimRow(target.naturalKey);
      if (existing !== null && existing.intent_id !== record.intentId && !allowTakeover) {
        const blocker: CollisionBlocker = {
          naturalKey: target.naturalKey,
          intentId: existing.intent_id,
          // The blocker names the state of the claim that is actually blocking,
          // not the candidate target's state, matching evaluateClaims.
          state:
            this.claimTargetState(existing.intent_id, existing.target_id) ??
            (existing.disposition === 'COMMITTED'
              ? 'COMMITTED'
              : existing.disposition === 'UNRESOLVED'
                ? 'UNKNOWN_OUTCOME'
                : 'ABORTED'),
          code:
            existing.disposition === 'COMMITTED'
              ? 'E_ALREADY_COMMITTED'
              : existing.disposition === 'UNRESOLVED'
                ? 'E_INTENT_COLLISION_UNKNOWN_OUTCOME'
                : 'E_RETRY_NOT_AUTHORIZED',
        };
        return failure(blockerError(blocker));
      }
      this.db
        .prepare(
          `INSERT INTO natural_key_claims
             (natural_key, intent_id, target_id, disposition, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (natural_key) DO UPDATE SET
             intent_id = excluded.intent_id,
             target_id = excluded.target_id,
             disposition = excluded.disposition,
             updated_at = excluded.updated_at`,
        )
        .run(target.naturalKey, record.intentId, target.targetId, disposition, updatedAt);
    }
    return ok(undefined);
  }

  /**
   * Evaluates candidate natural keys against current claims.
   *
   * Committed keys always block. Unresolved keys block. Keys that require
   * authorization are allowed only when a valid grant covering them is
   * presented; an operator's aggregate override never hides a committed target.
   */
  private evaluateClaims(
    candidateNaturalKeys: readonly NaturalKey[],
    candidateIntentId: string | null,
    authorization: CollisionQueryRequest['authorization'],
  ): LedgerResult<CollisionDecision> {
    const blockers: CollisionBlocker[] = [];
    for (const naturalKey of candidateNaturalKeys) {
      const claim = this.claimRow(naturalKey);
      if (claim === null || claim.intent_id === candidateIntentId) {
        continue;
      }
      // A blocker names the state the blocking target is actually in, not a
      // class-wide literal: the contract describes collisions per target, so a
      // committed claim behind RECONCILED_COMMIT, or an authorization-required
      // claim behind ABORTED rather than RECONCILED_ABSENT, must stay
      // distinguishable. The fallbacks label an impossible orphan claim with
      // its claim class.
      if (claim.disposition === 'COMMITTED') {
        blockers.push({
          naturalKey,
          intentId: claim.intent_id,
          state: this.claimTargetState(claim.intent_id, claim.target_id) ?? 'COMMITTED',
          code: 'E_ALREADY_COMMITTED',
        });
        continue;
      }
      if (claim.disposition === 'UNRESOLVED') {
        blockers.push({
          naturalKey,
          intentId: claim.intent_id,
          state: this.claimTargetState(claim.intent_id, claim.target_id) ?? 'UNKNOWN_OUTCOME',
          code: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
        });
        continue;
      }

      const permitted = this.authorizationCoversKey(claim.intent_id, naturalKey, authorization);
      if (!permitted.ok) {
        return permitted;
      }
      if (!permitted.value) {
        blockers.push({
          naturalKey,
          intentId: claim.intent_id,
          state: this.claimTargetState(claim.intent_id, claim.target_id) ?? 'ABORTED',
          code: 'E_RETRY_NOT_AUTHORIZED',
        });
      }
    }

    // A compacted absent or aborted record no longer has a live claim, but its
    // proof still constrains the key. Without this the block would silently
    // disappear as soon as retention ran.
    for (const naturalKey of candidateNaturalKeys) {
      if (this.claimRow(naturalKey) !== null) {
        continue;
      }
      const retained = this.retainedConstraintRow(naturalKey);
      if (retained === null) {
        continue;
      }
      const permitted = this.authorizationCoversKey(
        retained.tombstone_intent_id,
        naturalKey,
        authorization,
      );
      if (!permitted.ok) {
        return permitted;
      }
      if (!permitted.value) {
        // The tombstone's compacted terminal state (ABORTED or
        // RECONCILED_ABSENT) is the proof the key carries. The foreign key
        // guarantees the tombstone exists, so the fallback only labels an
        // impossible orphan.
        blockers.push({
          naturalKey,
          intentId: retained.tombstone_intent_id,
          state: this.retainedTerminalState(retained.tombstone_intent_id) ?? 'RECONCILED_ABSENT',
          code: 'E_RETRY_NOT_AUTHORIZED',
        });
      }
    }

    return ok({ allowed: blockers.length === 0, blockers });
  }

  private authorizationCoversKey(
    originalIntentId: Identifier,
    naturalKey: NaturalKey,
    authorization: CollisionQueryRequest['authorization'],
  ): LedgerResult<boolean> {
    if (authorization === undefined) {
      return ok(false);
    }
    const original = this.readRecordForValidation(originalIntentId);
    if (!original.ok) {
      return original;
    }
    const validated = validateRetryAuthorization({
      authorization,
      originalIntent: original.value,
    });
    if (!validated.ok) {
      return ok(false);
    }
    return ok(validated.value.authorizedTargetNaturalKeys.includes(naturalKey));
  }

  /* ---------------------------------------------------------------- *
   * Transitions
   * ---------------------------------------------------------------- */

  private applyTransition(
    intentId: string,
    expectedRecordVersion: RecordVersion,
    occurredAt: string,
    eventKind: string,
    apply: (record: IntentRecord) => SchemaResult<IntentRecord>,
  ): LedgerResult<LedgerIntent> {
    return this.inTransaction(() => {
      const current = this.readIntent(intentId);
      if (!current.ok) {
        return current;
      }
      if (current.value.recordVersion !== expectedRecordVersion) {
        return failure(
          createLedgerError({
            code: 'E_LEDGER_CONFLICT',
            message: 'the intent changed since it was read',
            details: {
              expected: expectedRecordVersion,
              actual: current.value.recordVersion,
            },
            agentActions: ['reconcile-read-only'],
          }),
        );
      }
      const next = apply(current.value.record);
      if (!next.ok) {
        return toLedger(next);
      }
      const record = next.value;
      const recordVersion = current.value.recordVersion + 1;
      this.writeIntentRow(record, recordVersion);
      const claims = this.replaceTargetsAndClaims(record, occurredAt, false);
      if (!claims.ok) {
        return claims;
      }
      this.appendEvent(intentId, eventKind, occurredAt, { state: record.state });
      return ok({ record, recordVersion });
    });
  }

  /* ---------------------------------------------------------------- *
   * Agent port
   * ---------------------------------------------------------------- */

  prepareIntent(request: PrepareIntentRequest): LedgerResult<LedgerIntent> {
    return this.inTransaction(() => {
      const parsed = parseIntentRecord(request.candidate);
      if (!parsed.ok) {
        return toLedger(parsed);
      }
      const record = parsed.value;
      if (
        record.state !== 'INTENT_PREPARED' ||
        record.dispatch !== null ||
        record.targets.some((target) => target.targetState !== 'INTENT_PREPARED')
      ) {
        return failure(
          createLedgerError({
            code: 'E_SCHEMA_VALIDATION',
            message: 'only a fully prepared intent may be persisted as prepared',
            details: { state: record.state },
            agentActions: ['amend-intent'],
          }),
        );
      }

      // A fresh prepare is the initial shape only. Supersession, retry
      // authorization, and reconciliation metadata enter a record through
      // their own operations (`createSupersedingIntent`, the evidence
      // transitions); accepting them here would let a prepared candidate
      // forge an authorization, a supersession link, or an evidence trail it
      // never earned. The superseding path builds its own record and never
      // routes through this method, so enforcing the canonical shape here
      // cannot touch legitimate supersession.
      const canonicalFreshPrepare =
        record.supersedesIntentId === null &&
        record.supersededByIntentId === null &&
        record.retryAuthorization === null &&
        record.evidence.length === 0 &&
        record.resolution.length === 0 &&
        record.stateReason.code === 'DISPATCH_REQUESTED' &&
        record.stateReason.detail === null &&
        record.updatedAt === record.createdAt;
      if (!canonicalFreshPrepare) {
        return failure(
          createLedgerError({
            code: 'E_SCHEMA_VALIDATION',
            message:
              'a freshly prepared intent cannot carry supersession, retry authorization, or reconciliation metadata',
            details: { reason: 'non-canonical-prepared-record' },
            agentActions: ['amend-intent'],
          }),
        );
      }

      const retired = this.assertIdentityUnused(record.intentId);
      if (retired !== null) {
        return failure(retired);
      }

      const existing = this.findIntentRow(record.intentId);
      if (existing !== null) {
        if (existing.record_json === JSON.stringify(record)) {
          return ok({ record, recordVersion: existing.record_version });
        }
        return failure(
          createLedgerError({
            code: 'E_LEDGER_CONFLICT',
            message: 'the intent identifier is already used by a different record',
            details: { intentId: record.intentId },
            agentActions: ['amend-intent'],
          }),
        );
      }

      const decision = this.evaluateClaims(
        record.targets.map((target) => target.naturalKey),
        record.intentId,
        undefined,
      );
      if (!decision.ok) {
        return decision;
      }
      const firstBlocker = decision.value.blockers[0];
      if (firstBlocker !== undefined) {
        return failure(blockerError(firstBlocker));
      }

      this.writeIntentRow(record, 1);
      const claims = this.replaceTargetsAndClaims(record, record.createdAt, false);
      if (!claims.ok) {
        return claims;
      }
      this.appendEvent(record.intentId, 'PREPARED', record.createdAt, { state: record.state });
      return ok({ record, recordVersion: 1 });
    });
  }

  /**
   * Runs a read-only operation so that an engine exception becomes a bounded
   * envelope.
   *
   * The contract states that a thrown exception escaping the adapter is a defect.
   * Read paths are easy to forget because they look safe, so they all go through
   * here rather than each trusting its own `prepare().get()`.
   */
  private guard<T>(work: () => LedgerResult<T>): LedgerResult<T> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    try {
      return work();
    } catch (error) {
      return failure(mapEngineError(error));
    }
  }

  getIntent(request: GetIntentRequest): LedgerResult<LedgerIntent> {
    return this.guard(() => this.readIntent(request.intentId));
  }

  recordDispatchStart(
    request: import('../types.js').RecordDispatchStartRequest,
  ): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.dispatchedAt,
      'DISPATCH_STARTED',
      (record) => markDispatched(record, { dispatchedAt: request.dispatchedAt }),
    );
  }

  commitDispatchedIntent(request: CommitRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'COMMITTED',
      (record) =>
        commitDispatchedIntentDomain(record, {
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  markFailedSafe(request: CommitRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'FAILED_SAFE',
      (record) =>
        markFailedSafeDomain(record, {
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  markUnknownOutcome(request: UnknownOutcomeCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'UNKNOWN_OUTCOME',
      (record) =>
        markUnknownOutcomeDomain(record, {
          occurredAt: request.occurredAt,
          cause: request.cause,
          detail: request.detail ?? null,
        }),
    );
  }

  recordInconclusiveProbe(request: EvidenceCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'INCONCLUSIVE',
      (record) =>
        recordInconclusiveProbeDomain(record, {
          evidence: request.evidence,
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  reconcileCommit(request: EvidenceCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'RECONCILED_COMMIT',
      (record) =>
        reconcileCommitDomain(record, {
          evidence: request.evidence,
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  reconcileAbsent(request: EvidenceCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'RECONCILED_ABSENT',
      (record) =>
        reconcileAbsentDomain(record, {
          evidence: request.evidence,
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  applyTargetEvidence(request: TargetEvidenceCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'TARGET_EVIDENCE',
      (record) =>
        applyTargetEvidenceDomain(record, {
          naturalKey: request.naturalKey,
          evidence: request.evidence,
          occurredAt: request.occurredAt,
        }),
    );
  }

  evaluateIntentCollision(request: CollisionQueryRequest): LedgerResult<CollisionDecision> {
    return this.guard(() =>
      this.evaluateClaims(request.candidateNaturalKeys, null, request.authorization),
    );
  }

  listClaims(intentId: Identifier): LedgerResult<readonly LedgerClaim[]> {
    return this.guard(() => {
      const rows = this.db
        .prepare(
          `SELECT natural_key, intent_id, target_id, disposition, updated_at
           FROM natural_key_claims WHERE intent_id = ? ORDER BY natural_key`,
        )
        .all(intentId) as ClaimRow[];
      return ok(
        rows.map((row) => ({
          naturalKey: row.natural_key,
          intentId: row.intent_id,
          targetId: row.target_id,
          disposition: row.disposition as NaturalKeyClaimDisposition,
          updatedAt: row.updated_at,
        })),
      );
    });
  }

  /* ---------------------------------------------------------------- *
   * Operator port
   * ---------------------------------------------------------------- */

  requestHumanResolution(request: CommitRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'HUMAN_RESOLUTION_REQUESTED',
      (record) =>
        requestHumanResolutionDomain(record, {
          occurredAt: request.occurredAt,
          detail: request.detail ?? null,
        }),
    );
  }

  resolveHuman(request: HumanResolutionCommandRequest): LedgerResult<LedgerIntent> {
    return this.applyTransition(
      request.intentId,
      request.expectedRecordVersion,
      request.occurredAt,
      'HUMAN_RESOLVED',
      (record) =>
        resolveHumanDomain(record, {
          resolution: request.resolution,
          occurredAt: request.occurredAt,
        }),
    );
  }

  registerRetryAuthorization(
    request: RetryAuthorizationCommandRequest,
  ): LedgerResult<LedgerRetryAuthorization> {
    return this.inTransaction(() => {
      const authorization = request.authorization;
      if (authorization.supersedingIntentId === null) {
        return failure(
          createLedgerError({
            code: 'E_RETRY_NOT_AUTHORIZED',
            message: 'a retry authorization must name exactly one superseding intent',
            agentActions: ['request-retry-authorization'],
          }),
        );
      }
      const original = this.readRecordForValidation(authorization.originalIntentId);
      if (!original.ok) {
        return failure(original.error);
      }
      const validated = validateRetryAuthorization({
        authorization,
        originalIntent: original.value,
      });
      if (!validated.ok) {
        return toLedger(validated);
      }

      const existing = this.db
        .prepare(
          `SELECT authorization_id, authorization_json, consumed_by_intent_id
           FROM retry_authorizations WHERE authorization_id = ?`,
        )
        .get(authorization.authorizationId) as AuthorizationRow | undefined;
      if (existing !== undefined) {
        if (existing.authorization_json !== JSON.stringify(authorization)) {
          return failure(
            createLedgerError({
              code: 'E_LEDGER_CONFLICT',
              message: 'the authorization identifier is already used by a different grant',
              details: { authorizationId: authorization.authorizationId },
            }),
          );
        }
        return ok({
          authorization,
          consumedByIntentId: existing.consumed_by_intent_id,
        });
      }

      // A grant naming a compacted identifier can never be consumed: identity
      // compaction promises the identifier is spent, so an immutable unconsumed
      // grant would only block retention of its original. Refuse it at
      // registration instead of leaving an unusable row behind.
      const retiredSuccessor = this.assertIdentityUnused(authorization.supersedingIntentId);
      if (retiredSuccessor !== null) {
        return failure(retiredSuccessor);
      }

      const superseding = this.db
        .prepare(
          `SELECT authorization_id
           FROM retry_authorizations
           WHERE superseding_intent_id = ?`,
        )
        .get(authorization.supersedingIntentId) as { authorization_id: string } | undefined;
      if (superseding !== undefined) {
        return failure(
          createLedgerError({
            code: 'E_LEDGER_CONFLICT',
            message: 'the superseding intent is already named by another retry authorization',
            details: {
              supersedingIntentId: authorization.supersedingIntentId,
              authorizationId: superseding.authorization_id,
            },
            agentActions: ['request-retry-authorization'],
          }),
        );
      }

      this.db
        .prepare(
          `INSERT INTO retry_authorizations
             (authorization_id, original_intent_id, superseding_intent_id,
              authorization_json, authorized_at, consumed_by_intent_id)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          authorization.authorizationId,
          authorization.originalIntentId,
          authorization.supersedingIntentId,
          JSON.stringify(authorization),
          authorization.authorizedAt,
        );
      this.appendEvent(
        authorization.originalIntentId,
        'RETRY_AUTHORIZATION_REGISTERED',
        authorization.authorizedAt,
        { authorizationId: authorization.authorizationId },
      );
      return ok({ authorization, consumedByIntentId: null });
    });
  }

  /**
   * Restores a compacted absent or aborted record so a retry can proceed.
   *
   * The record is written back exactly as it was, with its original record version,
   * because nothing about the outcome changed: it was absent, and it still is. Its
   * retained key constraints are replaced by live claims by the caller's normal
   * target write, and the tombstone is removed so the identity is live again.
   *
   * A digest mismatch refuses rather than restoring a record that may have been
   * altered after compaction.
   */
  private rehydrateIfTombstoned(intentId: Identifier, occurredAt: string): LedgerResult<void> {
    const tombstone = this.db
      .prepare(
        `SELECT record_json, record_version, record_digest
         FROM retained_record_tombstones WHERE intent_id = ?`,
      )
      .get(intentId) as
      { record_json: string; record_version: number; record_digest: string } | undefined;
    if (tombstone === undefined) {
      return ok(undefined);
    }
    if (digestOfRecordJson(tombstone.record_json) !== tombstone.record_digest) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_CORRUPT',
          message: 'a retained record does not match its recorded digest',
          details: { intentId },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    const parsed = this.readRecordForValidation(intentId);
    if (!parsed.ok) {
      return parsed;
    }
    const record = parsed.value;

    this.writeIntentRow(record, tombstone.record_version);
    const claims = this.replaceTargetsAndClaims(record, occurredAt, false);
    if (!claims.ok) {
      return claims;
    }
    this.db
      .prepare('DELETE FROM retained_key_constraints WHERE tombstone_intent_id = ?')
      .run(intentId);
    this.db.prepare('DELETE FROM retained_record_tombstones WHERE intent_id = ?').run(intentId);
    this.appendEvent(intentId, 'REHYDRATED', occurredAt, { state: record.state });
    return ok(undefined);
  }

  createSupersedingIntent(request: SupersedingIntentCommandRequest): LedgerResult<LedgerIntent> {
    return this.inTransaction(() => {
      const authorization = request.authorization;
      const authorizationRow = this.db
        .prepare(
          `SELECT authorization_id, authorization_json, consumed_by_intent_id
           FROM retry_authorizations WHERE authorization_id = ?`,
        )
        .get(authorization.authorizationId) as AuthorizationRow | undefined;

      if (authorizationRow === undefined) {
        return failure(
          createLedgerError({
            code: 'E_LEDGER_NOT_FOUND',
            message: 'the retry authorization is not registered',
            details: { authorizationId: authorization.authorizationId },
            agentActions: ['request-retry-authorization'],
          }),
        );
      }
      if (authorizationRow.consumed_by_intent_id !== null) {
        return failure(
          createLedgerError({
            code: 'E_RETRY_AUTHORIZATION_CONSUMED',
            message: 'the retry authorization has already licensed an intent',
            details: { authorizationId: authorization.authorizationId },
            agentActions: ['request-retry-authorization'],
          }),
        );
      }
      if (authorizationRow.authorization_json !== JSON.stringify(authorization)) {
        return failure(
          createLedgerError({
            code: 'E_RETRY_NOT_AUTHORIZED',
            message: 'the presented authorization does not match the registered grant',
            details: { authorizationId: authorization.authorizationId },
            agentActions: ['request-retry-authorization'],
          }),
        );
      }

      // An absent or aborted original may have been compacted. Rehydrate it inside
      // this transaction so the rest of the flow is unchanged: if anything below
      // fails, the rollback restores the tombstone and the constraint exactly.
      // The event is stamped with the retry attempt, not with the moment the
      // operator signed the grant. Rehydration happens now; using the grant
      // timestamp would backdate the audit trail by however long the operator took
      // to use it, and would break monotonic ordering for every journal derived
      // from event times.
      const rehydrated = this.rehydrateIfTombstoned(request.originalIntentId, request.createdAt);
      if (!rehydrated.ok) {
        return rehydrated;
      }

      const original = this.readIntent(request.originalIntentId);
      if (!original.ok) {
        return original;
      }

      const built = buildSupersedingIntent({
        authorization,
        originalIntent: original.value.record,
        intentId: request.intentId,
        operation: request.operation,
        surface: request.surface,
        agent: request.agent,
        payload: request.payload,
        targets: request.targets,
        createdAt: request.createdAt,
      });
      if (!built.ok) {
        return toLedger(built);
      }
      const record = built.value;

      const retiredSuccessor = this.assertIdentityUnused(record.intentId);
      if (retiredSuccessor !== null) {
        return failure(retiredSuccessor);
      }
      if (this.findIntentRow(record.intentId) !== null) {
        return failure(
          createLedgerError({
            code: 'E_LEDGER_CONFLICT',
            message: 'the superseding intent identifier is already used',
            details: { intentId: record.intentId },
            agentActions: ['amend-intent'],
          }),
        );
      }

      const decision = this.evaluateClaims(
        record.targets.map((target) => target.naturalKey),
        record.intentId,
        authorization,
      );
      if (!decision.ok) {
        return decision;
      }
      const firstBlocker = decision.value.blockers[0];
      if (firstBlocker !== undefined) {
        return failure(blockerError(firstBlocker));
      }

      this.writeIntentRow(record, 1);
      const claims = this.replaceTargetsAndClaims(record, record.createdAt, true);
      if (!claims.ok) {
        return claims;
      }
      this.db
        .prepare(
          `UPDATE retry_authorizations SET consumed_by_intent_id = ?
           WHERE authorization_id = ? AND consumed_by_intent_id IS NULL`,
        )
        .run(record.intentId, authorization.authorizationId);
      this.appendEvent(record.intentId, 'SUPERSEDING_CREATED', record.createdAt, {
        supersedes: record.supersedesIntentId,
      });
      this.appendEvent(
        record.supersedesIntentId ?? record.intentId,
        'RETRY_AUTHORIZATION_CONSUMED',
        record.createdAt,
        {
          authorizationId: authorization.authorizationId,
          supersedingIntentId: record.intentId,
        },
      );
      return ok({ record, recordVersion: 1 });
    });
  }

  /**
   * Promotes every unfinished intent to `UNKNOWN_OUTCOME` and opens the mutation
   * gate on success.
   *
   * Integrity is verified inside the same transaction first. A damaged record is
   * not skipped: a sweep that silently ignored one would leave a mutation whose
   * outcome nobody can establish, and would report success while doing it.
   *
   * This is the only write path permitted before recovery, which is why it is the
   * only caller that passes `allowedBeforeRecovery`.
   */
  runRecovery(request: RecoveryRequest): LedgerResult<RecoveryReport> {
    if (!this.isLeaseHolder) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_OWNERSHIP_HELD',
          message: 'only the owning connection may run recovery',
          details: { reason: 'NOT_OWNER' },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    const result = this.inTransaction<RecoveryReport>(
      () => {
        const preflight = this.inspectIntegritySnapshot();
        if (!preflight.ok) {
          return failure(preflight.error);
        }
        if (!preflight.value.ok) {
          return failure(
            createLedgerError({
              code: 'E_LEDGER_CORRUPT',
              message: 'recovery refused because the ledger failed an integrity check',
              details: {
                problems: String(preflight.value.problems.length),
                firstProblem: preflight.value.problems[0]?.problem ?? 'none',
              },
              agentActions: ['await-human-resolution'],
            }),
          );
        }

        const rows = this.db
          .prepare(
            `SELECT ${INTENT_ROW_COLUMNS}
             FROM intents WHERE state IN ('INTENT_PREPARED', 'DISPATCHED')
             ORDER BY intent_id`,
          )
          .all() as IntentRow[];
        const total = this.count('intents');
        const recoveredIntentIds: Identifier[] = [];

        let renewalDeadline: { nextAtMs: number };
        try {
          renewalDeadline = { nextAtMs: this.nowMs() + this.heartbeatIntervalMs };
        } catch {
          // A clock fault proves nothing about ownership, so this fences the
          // sweep only: ownership is not latched and a later renewal can proceed.
          return failure(clockFailure());
        }
        for (const row of rows) {
          // A sweep over many records can outlive the lease. Renew by elapsed time, not
          // by record count: a count is too eager for fast records and too late for slow
          // ones, and lease expiry is measured in time. The renewal rolls back with the
          // transaction and never substitutes for the pre-commit fence.
          const renewed = this.renewOwnershipIfDue(renewalDeadline);
          if (!renewed.ok) {
            return renewed;
          }
          const current = this.parseRow(row);
          if (!current.ok) {
            return current;
          }
          const recovered = recoverFromCrash(current.value.record, {
            occurredAt: request.recoveredAt,
            cause: 'CRASH_INTERRUPTED',
            detail: null,
          });
          if (!recovered.ok) {
            return toLedger(recovered);
          }
          this.writeIntentRow(recovered.value, current.value.recordVersion + 1);
          const claims = this.replaceTargetsAndClaims(recovered.value, request.recoveredAt, false);
          if (!claims.ok) {
            return claims;
          }
          this.appendEvent(row.intent_id, 'RECOVERED', request.recoveredAt, {
            state: recovered.value.state,
          });
          recoveredIntentIds.push(row.intent_id);
        }

        return ok({
          recoveredIntentIds,
          unchangedIntentCount: total - recoveredIntentIds.length,
        });
      },
      { allowedBeforeRecovery: true },
    );

    if (result.ok) {
      // Only after the commit succeeded, so a failed sweep leaves the gate closed.
      this.recoveryCompleted = true;
    }
    return result;
  }

  runRetention(policy: RetentionPolicy): LedgerResult<RetentionReport> {
    return this.inTransaction<RetentionReport>(() => {
      // Retention deletes records, so it must not run over a ledger whose
      // projections disagree with its records: the delete decision would be made
      // on data nobody has verified.
      const preflight = this.inspectIntegritySnapshot();
      if (!preflight.ok) {
        return failure(preflight.error);
      }
      if (!preflight.value.ok) {
        return failure(
          createLedgerError({
            code: 'E_LEDGER_CORRUPT',
            message: 'retention refused because the ledger failed an integrity check',
            details: {
              problems: String(preflight.value.problems.length),
              firstProblem: preflight.value.problems[0]?.problem ?? 'none',
            },
            agentActions: ['await-human-resolution'],
          }),
        );
      }
      if (
        !Number.isSafeInteger(policy.batchSize) ||
        policy.batchSize < 1 ||
        policy.batchSize > 500
      ) {
        return failure(
          createLedgerError({
            code: 'E_SCHEMA_VALIDATION',
            message: 'retention batch size must be between 1 and 500',
            details: { batchSize: policy.batchSize },
          }),
        );
      }
      if (!Number.isSafeInteger(policy.maxFailedSafeAgeDays) || policy.maxFailedSafeAgeDays < 0) {
        return failure(
          createLedgerError({
            code: 'E_SCHEMA_VALIDATION',
            message: 'retention age must be a non-negative whole number of days',
            details: { days: policy.maxFailedSafeAgeDays },
          }),
        );
      }
      const retainedKey = parseTimestampOrderingKey(policy.retainedAt);
      if (retainedKey === null) {
        return failure(
          createLedgerError({
            code: 'E_SCHEMA_VALIDATION',
            message: 'retention timestamp must be a UTC RFC 3339 instant',
          }),
        );
      }
      const cutoff = retainedKey - BigInt(policy.maxFailedSafeAgeDays) * NANOS_PER_DAY;

      // Only records that were never dispatched are eligible. Everything else
      // carries collision or evidence history that must survive. Ordering is
      // oldest-first, so an eligibility window is not arbitrary: the oldest rows
      // are considered before the newest ones.
      const rows = this.db
        .prepare(
          `SELECT ${INTENT_ROW_COLUMNS}
           FROM intents
           WHERE ${RETENTION_ELIGIBLE_PREDICATE}
           ORDER BY updated_at LIMIT ?`,
        )
        .all(policy.batchSize * 4) as IntentRow[];

      const compactedIntentIds: Identifier[] = [];
      let renewalDeadline: { nextAtMs: number };
      try {
        renewalDeadline = { nextAtMs: this.nowMs() + this.heartbeatIntervalMs };
      } catch {
        // A clock fault proves nothing about ownership, so this fences the
        // sweep only: ownership is not latched and a later renewal can proceed.
        return failure(clockFailure());
      }
      for (const row of rows) {
        const renewed = this.renewOwnershipIfDue(renewalDeadline);
        if (!renewed.ok) {
          return renewed;
        }
        const updatedKey = parseTimestampOrderingKey(row.updated_at);
        const eligible = updatedKey !== null && updatedKey <= cutoff;
        if (!eligible) {
          continue;
        }
        if (compactedIntentIds.length >= policy.batchSize) {
          break;
        }
        const digest = digestOfRecordJson(row.record_json);
        // Tombstone first, delete second, one transaction: a failure leaves either
        // the untouched original or the complete compacted state, never a digest
        // describing a record that is still present.
        if (row.state === 'FAILED_SAFE') {
          this.db
            .prepare(
              `INSERT INTO failed_safe_tombstones (
                 intent_id, terminal_state, final_updated_at, compacted_at,
                 record_version, record_digest
               ) VALUES (?, 'FAILED_SAFE', ?, ?, ?, ?)`,
            )
            .run(row.intent_id, row.updated_at, policy.retainedAt, row.record_version, digest);
        } else {
          const current = this.parseRow(row);
          if (!current.ok) {
            return current;
          }
          const terminal = current.value.record.state;
          if (terminal !== 'RECONCILED_ABSENT' && terminal !== 'ABORTED') {
            return failure(
              createLedgerError({
                code: 'E_LEDGER_INVARIANT',
                message: 'retention selected a record that is not in a compactable state',
                details: { intentId: row.intent_id, state: terminal },
                agentActions: ['await-human-resolution'],
              }),
            );
          }
          this.db
            .prepare(
              `INSERT INTO retained_record_tombstones (
                 intent_id, terminal_state, record_json, record_version, record_digest,
                 supersedes_intent_id, final_updated_at, compacted_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              row.intent_id,
              terminal,
              row.record_json,
              row.record_version,
              digest,
              current.value.record.supersedesIntentId,
              row.updated_at,
              policy.retainedAt,
            );
          const insertConstraint = this.db.prepare(
            `INSERT INTO retained_key_constraints (
               natural_key, tombstone_intent_id, target_id, disposition,
               evidence_digest, final_updated_at
             ) VALUES (?, ?, ?, 'REQUIRES_AUTHORIZATION', NULL, ?)`,
          );
          for (const target of current.value.record.targets) {
            insertConstraint.run(target.naturalKey, row.intent_id, target.targetId, row.updated_at);
          }
        }
        this.db.prepare('DELETE FROM intents WHERE intent_id = ?').run(row.intent_id);
        this.appendEvent(row.intent_id, 'COMPACTED', policy.retainedAt, {
          state: row.state,
          recordDigest: digest,
        });
        compactedIntentIds.push(row.intent_id);
      }

      // The remaining count is a query, not a count of what happened to fit in
      // the fetch window. Reporting a lower bound as a total would make an
      // operator believe retention had almost finished when it had not.
      const remainingEligibleCount = this.countEligibleCompactableBefore(cutoff);

      return ok({ compactedIntentIds, remainingEligibleCount });
    });
  }

  private countEligibleCompactableBefore(cutoff: bigint): number {
    const rows = this.db
      .prepare(`SELECT updated_at FROM intents WHERE ${RETENTION_ELIGIBLE_PREDICATE}`)
      .all() as { updated_at: string }[];
    let count = 0;
    for (const row of rows) {
      const updatedKey = parseTimestampOrderingKey(row.updated_at);
      if (updatedKey !== null && updatedKey <= cutoff) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Walks the supersession chain from `ownerIntentId` looking for `ancestorIntentId`.
   *
   * Bounded by the number of stored records and by a visited set, so a forged
   * cycle in `supersedes_intent_id` is reported rather than looping forever.
   */
  private supersessionAncestry(
    ownerIntentId: string,
    ancestorIntentId: string,
    naturalKey: NaturalKey,
    records: ReadonlyMap<string, IntentRecord>,
  ): 'DESCENDANT' | 'UNRELATED' | 'BROKEN' | 'CYCLE' | 'INELIGIBLE_LINK' {
    const visited = new Set<string>();
    let current = records.get(ownerIntentId);
    while (current !== undefined) {
      if (visited.has(current.intentId)) {
        return 'CYCLE';
      }
      visited.add(current.intentId);
      if (visited.size > records.size) {
        return 'CYCLE';
      }
      const parentId = current.supersedesIntentId;
      if (parentId === null) {
        return 'UNRELATED';
      }
      if (parentId === ancestorIntentId) {
        return 'DESCENDANT';
      }
      const parent = records.get(parentId);
      if (parent === undefined) {
        return 'BROKEN';
      }
      // Cycle before eligibility: a loop is a structural corruption and must be
      // named as one, not reported as an ineligible link that happens to appear
      // first in traversal order.
      if (visited.has(parent.intentId)) {
        return 'CYCLE';
      }
      // Every record between the ancestor and the live owner must have released
      // this key legitimately. Only an absent or aborted target may hand a key on;
      // a committed or still-unresolved intermediate could never have done so, and
      // accepting the chain on lineage alone would launder committed history into a
      // retryable state.
      if (!supersededTargetPermitsTransfer(parent, naturalKey)) {
        return 'INELIGIBLE_LINK';
      }
      current = parent;
    }
    return 'UNRELATED';
  }

  /**
   * Verifies the stored projections and claims against the authoritative records.
   *
   * A claim is *moved*, not copied, when an operator authorizes a retry: the
   * superseding intent becomes the owner of the natural key. Integrity therefore
   * checks "exactly one live owner per natural key", rather than requiring every
   * record to still own its own targets' claims. Without that distinction the
   * sweep reports a problem on every legitimate retry, which would make it
   * useless as a startup gate.
   */
  inspectIntegrity(): LedgerResult<IntegrityReport> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    // One read transaction gives the sweep a consistent snapshot. Without it a
    // concurrent commit between the intents read and a per-intent targets read
    // can produce a mismatch that never existed.
    try {
      this.db.exec('BEGIN DEFERRED');
    } catch (error) {
      return failure(mapEngineError(error));
    }
    let snapshot: LedgerResult<IntegrityReport>;
    try {
      snapshot = this.inspectIntegritySnapshot();
    } catch (error) {
      snapshot = failure(mapEngineError(error));
    }
    this.rollbackAfterFailure();
    return snapshot;
  }

  private inspectIntegritySnapshot(): LedgerResult<IntegrityReport> {
    const rows = this.db
      .prepare(`SELECT ${INTENT_ROW_COLUMNS} FROM intents ORDER BY intent_id`)
      .all() as IntentRow[];
    const problems: IntegrityProblem[] = [];

    // Two passes, and the order matters. A claim may be owned by an intent that
    // sorts *after* the record it was moved from, so resolving ownership while
    // building the map would report CLAIM_OWNER_MISSING purely because of row
    // order. Parse everything first, then verify.
    const records = new Map<string, IntentRecord>();
    const parsedRows: { readonly row: IntentRow; readonly record: IntentRecord }[] = [];
    for (const row of rows) {
      const current = this.parseRow(row);
      if (!current.ok) {
        problems.push({ intentId: row.intent_id, problem: current.error.code });
        continue;
      }
      records.set(current.value.record.intentId, current.value.record);
      parsedRows.push({ row, record: current.value.record });
    }

    // Supersession chains outlive compaction: a retained tombstone can be the next
    // link after a live record, so ancestry has to be resolved over both. Using the
    // live map alone reported `MISSING_CLAIM` on every intermediate generation whose
    // key had moved into a compacted successor.
    const ancestryGraph = new Map<string, IntentRecord>(records);
    // Parse each tombstone once. The per-target constraint audit below consumes the same
    // parsed records, so the table is queried and decoded a single time per inspection.
    const parsedRetained: { readonly intentId: string; readonly record: IntentRecord }[] = [];
    const retainedRows = this.db
      .prepare(`SELECT intent_id, record_json, record_digest FROM retained_record_tombstones`)
      .all() as { intent_id: string; record_json: string; record_digest: string }[];
    for (const tomb of retainedRows) {
      if (digestOfRecordJson(tomb.record_json) !== tomb.record_digest) {
        problems.push({ intentId: tomb.intent_id, problem: 'RETAINED_DIGEST_MISMATCH' });
        continue;
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(tomb.record_json);
      } catch {
        problems.push({ intentId: tomb.intent_id, problem: 'E_LEDGER_CORRUPT' });
        continue;
      }
      const parsed = parseIntentRecord(decoded);
      if (!parsed.ok) {
        problems.push({ intentId: tomb.intent_id, problem: 'E_LEDGER_CORRUPT' });
        continue;
      }
      if (parsed.value.intentId !== tomb.intent_id) {
        // A tombstone whose payload names a different intent must not vouch for it.
        problems.push({ intentId: tomb.intent_id, problem: 'E_LEDGER_CORRUPT' });
        continue;
      }
      ancestryGraph.set(parsed.value.intentId, parsed.value);
      parsedRetained.push({ intentId: tomb.intent_id, record: parsed.value });
    }

    for (const { row, record } of parsedRows) {
      if (row.state !== record.state) {
        problems.push({ intentId: row.intent_id, problem: 'STATE_PROJECTION_MISMATCH' });
      }
      if (
        row.contract_version !== record.version ||
        row.operation !== record.operation ||
        row.adapter !== record.adapter ||
        row.surface !== record.surface ||
        row.payload_storage !== record.payload.storage ||
        row.payload_sha256 !== record.payload.sha256 ||
        row.created_at !== record.createdAt ||
        row.updated_at !== record.updatedAt ||
        row.dispatched_at !== (record.dispatch?.dispatchedAt ?? null) ||
        row.supersedes_intent_id !== record.supersedesIntentId ||
        row.superseded_by_intent_id !== record.supersededByIntentId
      ) {
        problems.push({ intentId: row.intent_id, problem: 'RECORD_PROJECTION_MISMATCH' });
      }
      const targetRows = this.db
        .prepare(`SELECT target_id, natural_key, target_state FROM targets WHERE intent_id = ?`)
        .all(row.intent_id) as {
        target_id: string;
        natural_key: string;
        target_state: string;
      }[];
      if (targetRows.length !== record.targets.length) {
        problems.push({ intentId: row.intent_id, problem: 'TARGET_COUNT_MISMATCH' });
        continue;
      }
      const targetRowsById = new Map(
        targetRows.map((targetRow) => [targetRow.target_id, targetRow]),
      );
      for (const target of record.targets) {
        const projected = targetRowsById.get(target.targetId);
        if (
          projected?.natural_key !== target.naturalKey ||
          projected.target_state !== target.targetState
        ) {
          problems.push({ intentId: row.intent_id, problem: 'TARGET_PROJECTION_MISMATCH' });
          break;
        }
        const disposition = claimDispositionFor(target.targetState);
        const claim = this.claimRow(target.naturalKey);
        if (disposition === null) {
          if (claim?.intent_id === row.intent_id) {
            problems.push({ intentId: row.intent_id, problem: 'STALE_CLAIM' });
          }
          continue;
        }
        if (claim === null) {
          // The key may have moved into a compacted successor. That is the same
          // "owned by a descendant" situation as a live claim, just across the
          // tombstone boundary, so it must not be reported as a lost claim.
          const retained = this.retainedConstraintRow(target.naturalKey);
          if (
            retained !== null &&
            this.supersessionAncestry(
              retained.tombstone_intent_id,
              row.intent_id,
              target.naturalKey,
              ancestryGraph,
            ) === 'DESCENDANT'
          ) {
            continue;
          }
          problems.push({ intentId: row.intent_id, problem: 'MISSING_CLAIM' });
          continue;
        }
        if (claim.intent_id !== row.intent_id) {
          // A claim owned by another intent is legitimate when that intent is a
          // descendant through the supersession chain. Checking only the direct
          // parent rejected a perfectly legal A -> B -> C retry chain and, because
          // recovery refuses on integrity problems, made that ledger unopenable.
          const ancestry = this.supersessionAncestry(
            claim.intent_id,
            row.intent_id,
            target.naturalKey,
            ancestryGraph,
          );
          if (ancestry === 'INELIGIBLE_LINK') {
            problems.push({ intentId: row.intent_id, problem: 'CLAIM_DISPOSITION_MISMATCH' });
            continue;
          }
          if (ancestry === 'CYCLE') {
            problems.push({ intentId: row.intent_id, problem: 'SUPERSESSION_CYCLE' });
            continue;
          }
          if (ancestry === 'BROKEN') {
            problems.push({ intentId: row.intent_id, problem: 'CLAIM_OWNER_MISSING' });
            continue;
          }
          if (ancestry === 'UNRELATED') {
            problems.push({ intentId: row.intent_id, problem: 'CLAIM_OWNERSHIP_MISMATCH' });
            continue;
          }
          const owner = records.get(claim.intent_id);
          const ownerTarget = owner?.targets.find(
            (candidate) => candidate.naturalKey === target.naturalKey,
          );
          if (owner === undefined || ownerTarget === undefined) {
            problems.push({ intentId: row.intent_id, problem: 'CLAIM_OWNER_MISSING' });
            continue;
          }
          const ownerDisposition = claimDispositionFor(ownerTarget.targetState);
          if (ownerDisposition === null || claim.disposition !== ownerDisposition) {
            problems.push({ intentId: row.intent_id, problem: 'CLAIM_DISPOSITION_MISMATCH' });
          }
          continue;
        }
        if (claim.disposition !== disposition) {
          problems.push({ intentId: row.intent_id, problem: 'CLAIM_DISPOSITION_MISMATCH' });
        }
      }
      if (problems.length >= MAX_INTEGRITY_PROBLEMS) {
        break;
      }
    }

    // Every claim must resolve to a real target of the intent that owns it.
    const orphanClaims = this.db
      .prepare(
        `SELECT c.natural_key AS natural_key, c.intent_id AS intent_id
         FROM natural_key_claims c
         LEFT JOIN targets t
           ON t.intent_id = c.intent_id AND t.target_id = c.target_id
           AND t.natural_key = c.natural_key
         WHERE t.target_id IS NULL`,
      )
      .all() as { natural_key: string; intent_id: string }[];
    for (const orphan of orphanClaims) {
      problems.push({ intentId: orphan.intent_id, problem: 'ORPHAN_CLAIM' });
    }

    // A tombstone must never coexist with a live record of the same identity.
    const resurrected = this.db
      .prepare(
        `SELECT t.intent_id AS intent_id FROM failed_safe_tombstones t
         JOIN intents i ON i.intent_id = t.intent_id
         UNION ALL
         SELECT r.intent_id AS intent_id FROM retained_record_tombstones r
         JOIN intents i ON i.intent_id = r.intent_id`,
      )
      .all() as { intent_id: string }[];
    for (const row of resurrected) {
      problems.push({ intentId: row.intent_id, problem: 'RESURRECTED_INTENT' });
    }

    // A retained constraint must resolve to a target inside its own tombstone.
    const orphanConstraints = this.db
      .prepare(
        `SELECT c.natural_key AS natural_key, c.tombstone_intent_id AS intent_id
         FROM retained_key_constraints c
         LEFT JOIN retained_record_tombstones r ON r.intent_id = c.tombstone_intent_id
         WHERE r.intent_id IS NULL`,
      )
      .all() as { natural_key: string; intent_id: string }[];
    for (const row of orphanConstraints) {
      problems.push({ intentId: row.intent_id, problem: 'ORPHAN_RETAINED_CONSTRAINT' });
    }

    // A key must be constrained exactly once. Two rows for one key would mean two
    // compacted records disagree about an object that can only have one outcome.
    const duplicated = this.db
      .prepare(
        `SELECT c.natural_key AS natural_key, c.tombstone_intent_id AS intent_id
         FROM retained_key_constraints c
         JOIN natural_key_claims k ON k.natural_key = c.natural_key`,
      )
      .all() as { natural_key: string; intent_id: string }[];
    for (const row of duplicated) {
      problems.push({ intentId: row.intent_id, problem: 'DUPLICATE_KEY_CONSTRAINT' });
    }

    // And a compacted record's targets must each still be constrained, otherwise
    // retention has quietly released a key that must keep requiring authorization.
    for (const { intentId, record } of parsedRetained) {
      for (const target of record.targets) {
        const constraint = this.retainedConstraintRow(target.naturalKey);
        if (constraint?.tombstone_intent_id !== intentId) {
          problems.push({ intentId, problem: 'MISSING_RETAINED_CONSTRAINT' });
        } else if (constraint.target_id !== target.targetId) {
          problems.push({ intentId, problem: 'RETAINED_CONSTRAINT_MISMATCH' });
        }
      }
      const retainedConstraints = this.db
        .prepare(
          `SELECT natural_key, target_id
           FROM retained_key_constraints
           WHERE tombstone_intent_id = ?`,
        )
        .all(intentId) as { natural_key: string; target_id: string }[];
      for (const constraint of retainedConstraints) {
        const matches = record.targets.some(
          (target) =>
            target.naturalKey === constraint.natural_key &&
            target.targetId === constraint.target_id,
        );
        if (!matches) {
          problems.push({ intentId, problem: 'EXTRA_RETAINED_CONSTRAINT' });
        }
      }
    }

    return ok({
      ok: problems.length === 0,
      intentCount: rows.length,
      claimCount: this.count('natural_key_claims'),
      tombstoneCount:
        this.count('failed_safe_tombstones') + this.count('retained_record_tombstones'),
      problems: problems.slice(0, MAX_INTEGRITY_PROBLEMS),
    });
  }

  private count(
    table:
      | 'intents'
      | 'natural_key_claims'
      | 'failed_safe_tombstones'
      | 'retained_record_tombstones'
      | 'retained_key_constraints',
  ): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as
      { total: number } | undefined;
    return row?.total ?? 0;
  }

  /** Builds the descriptor a worker isolate needs. Fails unless this handle owns. */
  describeMember(): LedgerResult<MemberDescriptor> {
    if (this.lease === null || !this.isLeaseHolder) {
      return failure(
        createLedgerError({
          code: 'E_LEDGER_OWNERSHIP_HELD',
          message: 'only the owning handle can describe a member connection',
          details: { reason: 'NOT_OWNER' },
          agentActions: ['await-human-resolution'],
        }),
      );
    }
    return ok(describeMember(this.databasePath, this.lease, this.ttlMs));
  }

  describe(): LedgerResult<LedgerEngineInfo> {
    return this.guard(() => {
      const row = this.db.prepare('SELECT sqlite_version() AS version').get() as
        { version: string } | undefined;
      return ok({
        engine: 'better-sqlite3',
        engineVersion: row?.version ?? 'unknown',
        schemaVersion: LEDGER_SCHEMA_VERSION,
        dispatchProtocolVersion: DISPATCH_PROTOCOL_VERSION,
      });
    });
  }

  close(): LedgerResult<void> {
    if (this.closed) {
      return ok(undefined);
    }
    // A lease belongs to the process, not to one handle. Releasing on every close
    // evicted the owner that other handles in the same process were still using, so the
    // registry decides: only the last close in the process releases, and only after
    // every member has gone. A stale close cannot evict a successor either, because
    // release is scoped to owner, process key, and fencing token.
    let releaseFailure: LedgerError | null = null;
    if (this.lease !== null && this.slot !== null && this.isLeaseHolder) {
      // A lease belongs to the process, not to one handle. Releasing on every close
      // evicted the owner that other handles in the same process were still using, so the
      // registry decides: only the last close in the process releases.
      //
      // The slot carries the generation, so a handle from a superseded generation
      // decrements nothing and releases nothing - its lease is already gone. A stale close
      // cannot evict a successor either, because release is scoped to owner, process key,
      // and fencing token.
      const outcome = removeHolder(this.slot);
      if (outcome.releaseNow) {
        const released = releaseOwnership(this.db, this.lease);
        if (!released.ok) {
          releaseFailure = released.error;
        }
      }
    }
    try {
      this.db.close();
      this.closed = true;
      return releaseFailure === null ? ok(undefined) : failure(releaseFailure);
    } catch (error) {
      return failure(mapEngineError(error));
    }
  }
}

/**
 * Closes a handle during failed startup without replacing the real failure.
 *
 * A close can fail (a busy WAL, a locked file on Windows). If that escaped, the
 * caller would see a cleanup error instead of the reason the database could not be
 * opened, which is the one piece of information that matters.
 */
function closeQuietly(db: Database.Database): void {
  try {
    db.close();
  } catch {
    // Intentionally ignored: the open failure is the one being reported.
  }
}

/**
 * Bounded failure for an ownership table this build cannot reason about.
 *
 * Guessing at an unrecognised shape is worse than refusing: a table missing `owner_id`
 * or the fencing token cannot be upgraded additively, and a table with an extra unknown
 * column may encode a newer contract.
 */
function malformedOwnershipError(columns: readonly string[]): LedgerError {
  return createLedgerError({
    code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
    message: 'the ledger ownership table is not one this build understands',
    details: { reason: 'UNKNOWN_OWNERSHIP_SHAPE', columns: columns.join(',') },
    agentActions: ['await-human-resolution'],
  });
}

/**
 * Refuses a database written by a newer build before anything is written to it.
 *
 * This runs ahead of the compatibility step and of bootstrap, not only inside `migrate`.
 * Ordering is the whole point: the compatibility step adds a column and records a
 * version, so a newer-database check that ran afterwards would have already modified a
 * database it must not touch.
 */
function assertSupportedSchemaVersion(db: Database.Database): LedgerResult<void> {
  let highest: number;
  try {
    const table = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)
      .get() as { name: string } | undefined;
    if (table === undefined) {
      return ok(undefined);
    }
    const rows = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
    highest = rows.reduce((max, row) => Math.max(max, row.version), 0);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (highest > SUPPORTED_SCHEMA_VERSION) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message: 'the ledger database was written by a newer schema version',
        details: { found: highest, supported: SUPPORTED_SCHEMA_VERSION },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  return ok(undefined);
}

/** Migration version that introduces `ledger_ownership`, and therefore owns the history. */
const OWNERSHIP_SCHEMA_VERSION = 4;

/**
 * Refuses a database whose ownership history was lost.
 *
 * Migration version 4 is what creates `ledger_ownership`, so a database recording version 4
 * or later owes both the table and its singleton row. Without them, bootstrap would
 * *recreate* them: the row would start at fencing token 1, the token would silently reset,
 * and damaged ownership history would be indistinguishable from a fresh database. That is
 * the exact failure the "token never resets" rule exists to prevent.
 *
 * Deleting the row is a change a privileged local attacker could make, and that attacker is
 * out of scope. What is *in* scope is an operator inspection, a partial restore from a
 * backup, or a file copied without its ownership state - all of which produce this same
 * shape through no fault of the owner. Refusing is the conservative outcome: it states that
 * the history is gone, instead of inventing new history.
 *
 * Runs before the journal-mode switch, so a database in this state is not written at all.
 */
function assertOwnershipHistory(db: Database.Database): LedgerResult<void> {
  let highest: number;
  try {
    const table = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)
      .get() as { name: string } | undefined;
    if (table === undefined) {
      // Never opened by a build that had migrations: bootstrap creates the tables.
      return ok(undefined);
    }
    const rows = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
    highest = rows.reduce((max, row) => Math.max(max, row.version), 0);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (highest < OWNERSHIP_SCHEMA_VERSION) {
    return ok(undefined);
  }

  let shape: OwnershipSchemaShape;
  try {
    shape = inspectOwnershipSchema(db);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (shape === 'ABSENT') {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message:
          'the ledger records a schema version that requires an ownership table, and it is missing',
        details: { reason: 'MISSING_OWNERSHIP_TABLE', found: highest },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  if (shape === 'MALFORMED') {
    // Same refusal the upgrade path applies after the WAL flip, moved before it: an
    // ownership table this build cannot read must fail closed, not get its journal mode
    // migrated first.
    return failure(malformedOwnershipError(ownershipColumns(db)));
  }

  let row: { id: number } | undefined;
  try {
    row = db.prepare('SELECT id FROM ledger_ownership WHERE id = 1').get() as
      { id: number } | undefined;
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (row === undefined) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message:
          'the ledger records a schema version that requires an ownership record, and it is missing',
        details: { reason: 'MISSING_OWNERSHIP_RECORD', found: highest },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  return ok(undefined);
}

/**
 * Upgrades a pre-process-identity ownership table **before** bootstrap writes to it.
 *
 * Bootstrap and acquisition both write `process_key`, so a version-4 table without the
 * column must gain it first. The alternative - editing version 4 in place - was the
 * defect this replaces: it made schema version 4 name two different shapes, and it left
 * no way for an older build to recognise a newer database.
 *
 * This runs in its own `BEGIN IMMEDIATE` transaction, before ownership is acquired, and
 * that is safe precisely because it transfers nothing: it adds a nullable column, keeps
 * `owner_id` and the fencing token exactly as they are, and so a live lease still blocks
 * a newcomer. A lock timeout or failure here changes no ownership state at all.
 */
function upgradeLegacyOwnershipSchema(
  db: Database.Database,
  appliedAt: string,
): LedgerResult<void> {
  let shape: OwnershipSchemaShape;
  try {
    shape = inspectOwnershipSchema(db);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (shape === 'ABSENT' || shape === 'CURRENT') {
    return ok(undefined);
  }
  if (shape === 'MALFORMED') {
    return failure(malformedOwnershipError(ownershipColumns(db)));
  }

  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    return failure(mapEngineError(error));
  }
  try {
    // Re-inspect under the write lock: a concurrent opener may have completed this same
    // upgrade while this connection waited, in which case there is nothing left to do.
    if (inspectOwnershipSchema(db) === 'MALFORMED') {
      db.exec('ROLLBACK');
      return failure(malformedOwnershipError(ownershipColumns(db)));
    }
    ensureProcessKeyColumn(db);
    db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         applied_at TEXT NOT NULL
       )`,
    );
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
      PROCESS_KEY_MIGRATION_VERSION,
      appliedAt,
    );
    db.exec('COMMIT');
    return ok(undefined);
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Intentionally ignored: the upgrade failure is the reported one.
    }
    return failure(mapEngineError(error));
  }
}

/**
 * Postcondition: after migration the ownership table must express both identities.
 *
 * Defense in depth rather than the mechanism. Migration is what produces the shape; this
 * refuses to hand back a writable store if that did not happen, so a future migration
 * defect fails closed at open instead of as a confusing error on the first write.
 */
function assertOwnershipSchema(db: Database.Database): LedgerResult<void> {
  let shape: OwnershipSchemaShape;
  try {
    shape = inspectOwnershipSchema(db);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  if (shape === 'CURRENT') {
    return ok(undefined);
  }
  if (shape === 'MALFORMED') {
    return failure(malformedOwnershipError(ownershipColumns(db)));
  }
  return failure(
    createLedgerError({
      code: 'E_LEDGER_INVARIANT',
      message: 'the ownership table was not migrated to process-scoped identity',
      details: { reason: 'OWNERSHIP_NOT_MIGRATED', shape },
      agentActions: ['await-human-resolution'],
    }),
  );
}

/** Applies pending migrations and refuses an unknown newer schema. */
function migrate(db: Database.Database, appliedAt: string): LedgerResult<void> {
  let highest: number;
  let applied: Set<number>;
  try {
    db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         applied_at TEXT NOT NULL
       )`,
    );
    const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
      version: number;
    }[];
    applied = new Set(rows.map((row) => row.version));
    highest = rows.reduce((max, row) => Math.max(max, row.version), 0);
  } catch (error) {
    return failure(mapEngineError(error));
  }

  if (highest > SUPPORTED_SCHEMA_VERSION) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message: 'the ledger database was written by a newer schema version',
        details: { found: highest, supported: SUPPORTED_SCHEMA_VERSION },
        agentActions: ['await-human-resolution'],
      }),
    );
  }

  for (const migration of LEDGER_MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      return failure(mapEngineError(error));
    }
    try {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      migration.apply?.(db);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        migration.version,
        appliedAt,
      );
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Intentionally ignored: the migration failure is the reported one.
      }
      return failure(mapEngineError(error));
    }
  }
  return ok(undefined);
}

/**
 * Applies the pragmas that are scoped to this connection and write nothing.
 *
 * Deliberately separate from {@link enableWriteAheadLogging}, and run before the
 * supported-version check, because `busy_timeout` is what gives a concurrent opener a
 * chance to wait instead of failing. None of these persist: they configure the connection
 * only, so a database that is about to be refused is not modified by them.
 */
function applyConnectionPragmas(db: Database.Database): LedgerResult<void> {
  let synchronous: unknown;
  try {
    // `busy_timeout` is set first, not last. Acquiring the WAL journal needs a
    // lock like any other write, so without a wait budget two processes opening
    // a fresh database at the same instant can fail spuriously. The other
    // pragmas are then already protected by that budget.
    db.pragma(`busy_timeout = ${String(DEFAULT_BUSY_TIMEOUT_MS)}`);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    db.pragma('trusted_schema = OFF');
    synchronous = db.pragma('synchronous', { simple: true });
  } catch (error) {
    return failure(mapEngineError(error));
  }

  if (synchronous !== 2) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_IO',
        message: 'the ledger could not enable full synchronous durability',
        details: { synchronous: String(synchronous) },
      }),
    );
  }
  return ok(undefined);
}

/**
 * Applies the connection-scoped, non-writing pragmas on the read-only path.
 *
 * Separate from {@link applyConnectionPragmas} because a read-only connection
 * cannot (and must not be asked to) configure durability settings it has no
 * authority to change: `busy_timeout` avoids spurious lock errors while a
 * writer is active, and `trusted_schema = OFF` refuses schema expressions that
 * could execute during a read. Neither writes to the database.
 */
function applyReadOnlyConnectionPragmas(db: Database.Database): LedgerResult<void> {
  try {
    db.pragma(`busy_timeout = ${String(DEFAULT_BUSY_TIMEOUT_MS)}`);
    db.pragma('trusted_schema = OFF');
  } catch (error) {
    return failure(mapEngineError(error));
  }
  return ok(undefined);
}

/**
 * Switches the database to write-ahead logging.
 *
 * This is the **only** durability setting that persists in the file: `journal_mode` is
 * mode `wal` after one successful switch. It therefore runs after the supported-version
 * check, so a database written by an unknown build is refused before its header changes.
 * That distinction was found by probing: schema and versions stayed untouched, but the
 * journal mode had already flipped, which made "refused before anything is written" false.
 */
function enableWriteAheadLogging(db: Database.Database): LedgerResult<void> {
  let journal: unknown;
  try {
    db.pragma('journal_mode = WAL');
    journal = db.pragma('journal_mode', { simple: true });
  } catch (error) {
    return failure(mapEngineError(error));
  }

  if (journal !== 'wal') {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_IO',
        message: 'the ledger could not enable write-ahead logging',
        details: { journalMode: String(journal) },
      }),
    );
  }
  return ok(undefined);
}

/**
 * Maps a fault in the injected clock to a bounded envelope. A clock fault is a
 * defect in an injected dependency, not an engine or storage error, and its
 * exception must never escape a `LedgerResult` API as a synchronous throw. The
 * original error text is deliberately not copied: like the engine mapper, this
 * envelope carries a fixed, bounded reason only.
 */
function clockFailure(): LedgerError {
  return createLedgerError({
    code: 'E_LEDGER_IO',
    message: 'the ledger clock could not be read',
    details: { reason: 'CLOCK_FAILURE' },
    agentActions: ['await-human-resolution'],
  });
}

/**
 * Adds the promise surface the ports declare.
 *
 * The engine is synchronous, so the core is synchronous. Every method here is a
 * direct delegation wrapped in `Promise.resolve`: no policy, no retry, and no
 * hidden work. Keeping the adapter explicit means the async boundary is visible
 * in one place instead of being implied by twenty `async` keywords with no
 * awaits behind them.
 */
function adaptLedgerStore(core: SqliteLedgerCore): LedgerStore {
  return {
    prepareIntent: (request) => Promise.resolve(core.prepareIntent(request)),
    getIntent: (request) => Promise.resolve(core.getIntent(request)),
    recordDispatchStart: (request) => Promise.resolve(core.recordDispatchStart(request)),
    commitDispatchedIntent: (request) => Promise.resolve(core.commitDispatchedIntent(request)),
    markFailedSafe: (request) => Promise.resolve(core.markFailedSafe(request)),
    markUnknownOutcome: (request) => Promise.resolve(core.markUnknownOutcome(request)),
    recordInconclusiveProbe: (request) => Promise.resolve(core.recordInconclusiveProbe(request)),
    reconcileCommit: (request) => Promise.resolve(core.reconcileCommit(request)),
    reconcileAbsent: (request) => Promise.resolve(core.reconcileAbsent(request)),
    applyTargetEvidence: (request) => Promise.resolve(core.applyTargetEvidence(request)),
    evaluateIntentCollision: (request) => Promise.resolve(core.evaluateIntentCollision(request)),
    listClaims: (intentId) => Promise.resolve(core.listClaims(intentId)),
    requestHumanResolution: (request) => Promise.resolve(core.requestHumanResolution(request)),
    resolveHuman: (request) => Promise.resolve(core.resolveHuman(request)),
    registerRetryAuthorization: (request) =>
      Promise.resolve(core.registerRetryAuthorization(request)),
    createSupersedingIntent: (request) => Promise.resolve(core.createSupersedingIntent(request)),
    runRecovery: (request) => Promise.resolve(core.runRecovery(request)),
    runRetention: (policy) => Promise.resolve(core.runRetention(policy)),
    inspectIntegrity: () => Promise.resolve(core.inspectIntegrity()),
    describe: () => Promise.resolve(core.describe()),
    describeMember: () => Promise.resolve(core.describeMember()),
    heartbeat: () => Promise.resolve(core.heartbeat()),
    close: () => Promise.resolve(core.close()),
  };
}

const MEMORY_PATH = ':memory:';

/** Resolves caller-supplied ownership options against the defaults. */
function resolveOwnership(options: Partial<OwnershipOptions> | undefined): OwnershipOptions {
  const ttlMs = options?.ttlMs ?? DEFAULT_OWNERSHIP_TTL_MS;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  return {
    ownerId: options?.ownerId ?? processOwnerId(),
    ttlMs,
    heartbeatIntervalMs,
    nowMs: options?.nowMs ?? Date.now,
  };
}

/**
 * Creates the bootstrap tables an uninitialised database needs before ownership can
 * be arbitrated, and the ownership row itself.
 */
function createBootstrapTables(db: Database.Database): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       applied_at TEXT NOT NULL
     )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS ledger_ownership (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       owner_id TEXT,
       process_key TEXT,
       fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
       acquired_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (acquired_at_ms >= 0),
       heartbeat_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (heartbeat_at_ms >= 0),
       expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (expires_at_ms >= 0)
     )`,
  );
  db.exec('INSERT OR IGNORE INTO ledger_ownership (id) VALUES (1)');
}

/**
 * Opens a ledger database for writing and claims exclusive ownership.
 *
 * Order is load-bearing: ownership is acquired **before** migrations, inside the
 * transaction that creates the bootstrap tables. A fresh database has no ownership
 * row to arbitrate with, so "migrate then acquire" would let two processes migrate
 * concurrently.
 */
export function openLedgerStore(
  options: OpenLedgerStoreOptions,
  appliedAt: string,
): LedgerResult<LedgerStore> {
  if (options.databasePath === MEMORY_PATH) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_IO',
        message: 'an in-memory database cannot satisfy the ledger durability contract',
        details: { reason: 'UNSUPPORTED_IN_MEMORY' },
        agentActions: ['await-human-resolution'],
      }),
    );
  }

  const ownership = resolveOwnership(options.ownership);
  if (!isValidHeartbeatCadence(ownership.ttlMs, ownership.heartbeatIntervalMs)) {
    return failure(
      createLedgerError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'heartbeat interval must be at most one third of the lease lifetime',
        details: { ttlMs: String(ownership.ttlMs) },
      }),
    );
  }

  try {
    mkdirSync(dirname(options.databasePath), { recursive: true, mode: 0o700 });
  } catch (error) {
    return failure(mapEngineError(error));
  }

  let db: Database.Database;
  try {
    db = new Database(options.databasePath);
  } catch (error) {
    return failure(mapEngineError(error));
  }

  // Connection-scoped settings only. Nothing here persists, so a database that is about to
  // be refused is not modified by them.
  const connection = applyConnectionPragmas(db);
  if (!connection.ok) {
    closeQuietly(db);
    return failure(connection.error);
  }

  // The version check precedes every write, including the journal-mode switch: `wal` is
  // recorded in the file header, so switching it before refusing would modify a database
  // written by a build this one does not understand.
  const supported = assertSupportedSchemaVersion(db);
  if (!supported.ok) {
    closeQuietly(db);
    return failure(supported.error);
  }

  // Ownership history is checked before the journal switch too, so a database whose history
  // is gone is refused without a single write rather than being silently re-initialised.
  const history = assertOwnershipHistory(db);
  if (!history.ok) {
    closeQuietly(db);
    return failure(history.error);
  }

  const journal = enableWriteAheadLogging(db);
  if (!journal.ok) {
    closeQuietly(db);
    return failure(journal.error);
  }

  // Compatibility before bootstrap. Bootstrap and acquisition both write `process_key`,
  // so a version-4 table that predates the column must gain it first; otherwise the very
  // first statement fails as an opaque engine error. This is a no-op for a fresh
  // database (bootstrap creates the current shape) and for an already-current one.

  const upgraded = upgradeLegacyOwnershipSchema(db, appliedAt);
  if (!upgraded.ok) {
    closeQuietly(db);
    return failure(upgraded.error);
  }

  // Identity is canonicalised before it is used as a registry key. Two spellings of one
  // file would otherwise be two entries, and two entries are two reference counts for one
  // database - so closing one releases a lease the other still uses.
  const canonicalPath = canonicalDatabasePath(options.databasePath);

  // One clock sample per open. Bootstrap, the joined-expiry decision, and the final
  // acquisition must judge the row against the same instant: sampling separately let a
  // clock that crossed the lease expiry between two reads make those decisions
  // disagree - a joined registry entry replaced, a token bumped against a live lease.
  // The trade-off is that a migration outliving the lease no longer refreshes with a
  // fresh read; the open returns the lease bootstrap wrote, which may already be near
  // its expiry at return time. That fails closed at the first fence instead of
  // silently reacquiring from a stale read, and the degradation path reacquires.
  let nowMs: number;
  try {
    nowMs = ownership.nowMs();
  } catch {
    // A clock fault must not escape as a synchronous throw, and the handle
    // opened above must not leak with it.
    closeQuietly(db);
    return failure(clockFailure());
  }

  // One process, one owner per database. A second open joins the live entry rather than
  // acquiring again, which keeps the fencing token stable and makes the first close a
  // reference-count decrement instead of a release.
  //
  // The candidate is only a candidate until the row agrees, because bootstrap may have
  // reacquired a lease this open had already lost: the entry is judged by the row, not by
  // an expiry this process computed for itself.
  const joining = findEntry(canonicalPath, ownership.ownerId);

  const bootstrapped = bootstrapOwnership(
    db,
    {
      ownerId: ownership.ownerId,
      processKey: processKey(),
      ttlMs: ownership.ttlMs,
      nowMs,
    },
    () => {
      createBootstrapTables(db);
    },
  );
  if (!bootstrapped.ok) {
    closeQuietly(db);
    return failure(bootstrapped.error);
  }

  // The row is the authority, not this process's own bookkeeping. Bootstrap may have
  // reacquired a lease this open's entry had already lost, so the entry is only joined
  // when the row still names the same generation.
  const current = readOwnership(db);
  if (current === null) {
    closeQuietly(db);
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message: 'the ledger has no ownership record after bootstrap',
        agentActions: ['await-human-resolution'],
      }),
    );
  }

  const joined =
    current.lease.fencingToken === joining?.lease.fencingToken &&
    current.lease.processKey === joining.lease.processKey &&
    current.expiresAtMs > nowMs;

  // The slot is created before any further fallible step so that cleanup has something to
  // undo: bootstrap has already written a lease, and an open that fails afterwards must
  // put it back.
  const slot = joined
    ? joinEntry(joining)
    : recordAcquisition(canonicalPath, current.lease, current.expiresAtMs);

  const migrated = migrate(db, appliedAt);
  if (!migrated.ok) {
    abandonStartup(db, slot, current.lease);
    return failure(migrated.error);
  }

  const schema = assertOwnershipSchema(db);
  if (!schema.ok) {
    abandonStartup(db, slot, current.lease);
    return failure(schema.error);
  }

  const lease = acquireOwnership(db, {
    ownerId: ownership.ownerId,
    processKey: processKey(),
    ttlMs: ownership.ttlMs,
    nowMs,
  });
  if (!lease.ok) {
    abandonStartup(db, slot, current.lease);
    return failure(lease.error);
  }

  // Synchronised from a fresh read, not from the value captured before migrations. Final
  // acquisition can renew or reacquire, and seeding the registry with a pre-migration expiry
  // would make this process's own next open treat a live lease as expired.
  const settled = readOwnership(db);
  renewEntry(slot, settled?.lease ?? lease.value, settled?.expiresAtMs ?? current.expiresAtMs);

  return ok(
    adaptLedgerStore(
      new SqliteLedgerCore(
        db,
        {
          lease: lease.value,
          ttlMs: ownership.ttlMs,
          heartbeatIntervalMs: ownership.heartbeatIntervalMs,
          nowMs: ownership.nowMs,
        },
        false,
        { databasePath: canonicalPath, slot },
      ),
    ),
  );
}

/**
 * Undoes an open that failed after bootstrap had already written a lease.
 *
 * Releases only a lease this open owns. Releasing unconditionally was the defect: an open
 * that joined an existing handle would evict the live owner from its own database, which is
 * why `removeHolder` is consulted instead of the bootstrap lease being released directly.
 */
function abandonStartup(db: Database.Database, slot: HolderSlot, lease: OwnershipLease): void {
  const outcome = removeHolder(slot);
  if (outcome.releaseNow) {
    releaseOwnership(db, lease);
  }
  closeQuietly(db);
}

/**
 * Opens a ledger database for reading only.
 *
 * Performs no writes of any kind: it does not create the file or its directory, does
 * not migrate, does not change persistent pragmas, and does not touch the lease. A
 * reader that silently mutated the database would defeat the point of a read-only
 * path, and a reader that migrated could race the owner.
 */
export function openLedgerStoreReadOnly(
  options: OpenLedgerStoreOptions,
): LedgerResult<LedgerStore> {
  if (options.databasePath === MEMORY_PATH) {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_IO',
        message: 'an in-memory database cannot satisfy the ledger durability contract',
        details: { reason: 'UNSUPPORTED_IN_MEMORY' },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  let db: Database.Database;
  try {
    db = new Database(options.databasePath, { readonly: true, fileMustExist: true });
  } catch (error) {
    return failure(mapEngineError(error));
  }
  const connection = applyReadOnlyConnectionPragmas(db);
  if (!connection.ok) {
    closeQuietly(db);
    return failure(connection.error);
  }
  let version: number;
  try {
    const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
      { version: number | null } | undefined;
    version = row?.version ?? 0;
  } catch (error) {
    closeQuietly(db);
    return failure(mapEngineError(error));
  }
  if (version === 0) {
    closeQuietly(db);
    return failure(
      createLedgerError({
        code: 'E_LEDGER_NOT_FOUND',
        message: 'the ledger database has no schema to read',
        details: { databasePath: 'redacted' },
      }),
    );
  }
  if (version > SUPPORTED_SCHEMA_VERSION) {
    closeQuietly(db);
    return failure(
      createLedgerError({
        code: 'E_LEDGER_UNSUPPORTED_SCHEMA',
        message: 'the ledger database was written by a newer schema version',
        details: { found: String(version), supported: String(SUPPORTED_SCHEMA_VERSION) },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  return ok(adaptLedgerStore(new SqliteLedgerCore(db, null, true)));
}

/**
 * Opens a **member** connection for a worker isolate.
 *
 * Members cannot be requested with a boolean. A caller needs a `MemberDescriptor`, which
 * only a live holder produces, so "declare yourself subordinate" is not an option the
 * API offers.
 *
 * A member shares the owner's identity and verifies the fence on every write, but it
 * never renews, never releases, and never runs recovery: those are the owner's job, and
 * a member sweep would promote the owner's live work to `UNKNOWN_OUTCOME`.
 */
export function openMemberLedgerStore(
  descriptor: MemberDescriptor,
  options?: { readonly nowMs?: () => number },
): LedgerResult<LedgerStore> {
  let db: Database.Database;
  try {
    db = new Database(descriptor.databasePath);
  } catch (error) {
    return failure(mapEngineError(error));
  }
  const connection = applyConnectionPragmas(db);
  if (!connection.ok) {
    closeQuietly(db);
    return failure(connection.error);
  }

  // Same write boundary as the owning open. A member cannot migrate, so it must be able to
  // read the schema it is handed: if the database has been replaced or upgraded between the
  // descriptor being issued and this connection being used, the member has to refuse rather
  // than switch a database it does not understand into WAL mode and then fail.
  const supported = assertSupportedSchemaVersion(db);
  if (!supported.ok) {
    closeQuietly(db);
    return failure(supported.error);
  }
  const history = assertOwnershipHistory(db);
  if (!history.ok) {
    closeQuietly(db);
    return failure(history.error);
  }

  const journal = enableWriteAheadLogging(db);
  if (!journal.ok) {
    closeQuietly(db);
    return failure(journal.error);
  }

  // Membership is proven by the lease, not by process memory. A worker isolate has its
  // own module registry, so an in-process lookup would refuse a legitimate member and
  // accept nothing at all. Verifying the lease is also the stronger check: a descriptor
  // for an expired or superseded lease is refused wherever it is presented.
  // The clock is injectable because the lease was issued against the holder's clock.
  // A member judging expiry with a different clock would refuse a healthy lease in
  // tests and, in production, could disagree with the owner about the same instant.
  const nowMs = options?.nowMs ?? Date.now;
  let sampled: number;
  try {
    sampled = nowMs();
  } catch {
    // A clock fault must not escape as a synchronous throw, and the handle
    // opened above must not leak with it.
    closeQuietly(db);
    return failure(clockFailure());
  }
  const live = verifyOwnership(db, descriptor.lease, sampled);
  if (!live.ok) {
    closeQuietly(db);
    return failure(live.error);
  }
  return ok(
    adaptLedgerStore(
      new SqliteLedgerCore(
        db,
        {
          lease: descriptor.lease,
          ttlMs: descriptor.ttlMs,
          nowMs,
        },
        false,
        {
          isLeaseHolder: false,
          // Canonical, so a member and the holder that created it agree on the database
          // they are both talking about.
          databasePath: canonicalDatabasePath(descriptor.databasePath),
        },
      ),
    ),
  );
}

/**
 * Produces the descriptor a worker isolate needs.
 *
 * Deliberately a store method rather than a free function: it is available only on a
 * handle that actually holds the lease.
 */
export function describeMemberFor(
  databasePath: string,
  lease: OwnershipLease,
  ttlMs: number,
): MemberDescriptor {
  return describeMember(databasePath, lease, ttlMs);
}

/** Ports re-exported for adapters that accept a store as one of them. */
export type { AgentLedgerPort, OperatorLedgerPort };
