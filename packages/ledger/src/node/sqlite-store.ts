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
import { LEDGER_MIGRATIONS, SUPPORTED_SCHEMA_VERSION } from './migrations.js';

const NANOS_PER_DAY = 86_400_000_000_000n;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_INTEGRITY_PROBLEMS = 32;

interface IntentRow {
  readonly intent_id: string;
  readonly record_json: string;
  readonly record_version: number;
  readonly state: string;
  readonly updated_at: string;
}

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
  /** Absolute path, or `:memory:` for tests. Never inside the repository tree. */
  readonly databasePath: string;
}

function toLedger<T>(result: SchemaResult<T>): LedgerResult<T> {
  return result.ok ? ok(result.value) : failure(fromSchemaError(result.error));
}

function claimDispositionFor(state: IntentState): NaturalKeyClaimDisposition | null {
  switch (state) {
    case 'INTENT_PREPARED':
    case 'DISPATCHED':
    case 'UNKNOWN_OUTCOME':
    case 'NEEDS_HUMAN_RESOLUTION':
      return 'UNRESOLVED';
    case 'COMMITTED':
    case 'RECONCILED_COMMIT':
      return 'COMMITTED';
    case 'RECONCILED_ABSENT':
    case 'ABORTED':
      return 'REQUIRES_AUTHORIZATION';
    case 'FAILED_SAFE':
      return null;
  }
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

  constructor(db: Database.Database) {
    this.db = db;
  }

  /* ---------------------------------------------------------------- *
   * Transaction and engine helpers
   * ---------------------------------------------------------------- */

  private inTransaction<T>(work: () => LedgerResult<T>): LedgerResult<T> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    try {
      this.db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      return failure(mapEngineError(error));
    }
    let result: LedgerResult<T>;
    try {
      result = work();
    } catch (error) {
      this.rollbackAfterFailure();
      return failure(mapEngineError(error));
    }
    if (!result.ok) {
      this.rollbackAfterFailure();
      return result;
    }
    try {
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.rollbackAfterFailure();
      return failure(mapEngineError(error));
    }
  }

  /**
   * Rolls back after a failed statement.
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
      .prepare(
        `SELECT intent_id, record_json, record_version, state, updated_at
         FROM intents WHERE intent_id = ?`,
      )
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
        continue;
      }
      const existing = this.claimRow(target.naturalKey);
      if (existing !== null && existing.intent_id !== record.intentId && !allowTakeover) {
        const blocker: CollisionBlocker = {
          naturalKey: target.naturalKey,
          intentId: existing.intent_id,
          state: target.targetState,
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
      if (claim.disposition === 'COMMITTED') {
        blockers.push({
          naturalKey,
          intentId: claim.intent_id,
          state: 'COMMITTED',
          code: 'E_ALREADY_COMMITTED',
        });
        continue;
      }
      if (claim.disposition === 'UNRESOLVED') {
        blockers.push({
          naturalKey,
          intentId: claim.intent_id,
          state: 'UNKNOWN_OUTCOME',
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
          state: 'ABORTED',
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
    const original = this.readIntent(originalIntentId);
    if (!original.ok) {
      return original;
    }
    const validated = validateRetryAuthorization({
      authorization,
      originalIntent: original.value.record,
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

  getIntent(request: GetIntentRequest): LedgerResult<LedgerIntent> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    return this.readIntent(request.intentId);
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
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    return this.evaluateClaims(request.candidateNaturalKeys, null, request.authorization);
  }

  listClaims(intentId: Identifier): LedgerResult<readonly LedgerClaim[]> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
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
      const original = this.readIntent(authorization.originalIntentId);
      if (!original.ok) {
        return original;
      }
      const validated = validateRetryAuthorization({
        authorization,
        originalIntent: original.value.record,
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

  runRecovery(request: RecoveryRequest): LedgerResult<RecoveryReport> {
    return this.inTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT intent_id, record_json, record_version, state, updated_at
           FROM intents WHERE state IN ('INTENT_PREPARED', 'DISPATCHED')
           ORDER BY intent_id`,
        )
        .all() as IntentRow[];
      const total = this.count('intents');
      const recoveredIntentIds: Identifier[] = [];

      for (const row of rows) {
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
    });
  }

  runRetention(policy: RetentionPolicy): LedgerResult<RetentionReport> {
    return this.inTransaction(() => {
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
      // carries collision or evidence history that must survive.
      const rows = this.db
        .prepare(
          `SELECT intent_id, record_json, record_version, state, updated_at
           FROM intents WHERE state = 'FAILED_SAFE' ORDER BY updated_at LIMIT ?`,
        )
        .all(policy.batchSize * 4) as IntentRow[];

      const compactedIntentIds: Identifier[] = [];
      let remainingEligibleCount = 0;
      for (const row of rows) {
        const updatedKey = parseTimestampOrderingKey(row.updated_at);
        const eligible = updatedKey !== null && updatedKey <= cutoff;
        if (!eligible) {
          continue;
        }
        if (compactedIntentIds.length >= policy.batchSize) {
          remainingEligibleCount += 1;
          continue;
        }
        this.db.prepare('DELETE FROM intents WHERE intent_id = ?').run(row.intent_id);
        this.appendEvent(row.intent_id, 'COMPACTED', policy.retainedAt, { state: row.state });
        compactedIntentIds.push(row.intent_id);
      }

      return ok({ compactedIntentIds, remainingEligibleCount });
    });
  }

  inspectIntegrity(): LedgerResult<IntegrityReport> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    const rows = this.db
      .prepare(
        `SELECT intent_id, record_json, record_version, state, updated_at FROM intents
         ORDER BY intent_id`,
      )
      .all() as IntentRow[];
    const problems: IntegrityProblem[] = [];

    for (const row of rows) {
      const current = this.parseRow(row);
      if (!current.ok) {
        problems.push({ intentId: row.intent_id, problem: current.error.code });
        continue;
      }
      const record = current.value.record;
      if (row.state !== record.state) {
        problems.push({ intentId: row.intent_id, problem: 'STATE_PROJECTION_MISMATCH' });
      }
      const targetRows = this.db
        .prepare(
          `SELECT target_id, natural_key, target_state FROM targets WHERE intent_id = ?
           ORDER BY target_id`,
        )
        .all(row.intent_id) as {
        target_id: string;
        natural_key: string;
        target_state: string;
      }[];
      if (targetRows.length !== record.targets.length) {
        problems.push({ intentId: row.intent_id, problem: 'TARGET_COUNT_MISMATCH' });
        continue;
      }
      for (const [index, target] of record.targets.entries()) {
        const projected = targetRows[index];
        if (
          projected?.target_id !== target.targetId ||
          projected.natural_key !== target.naturalKey ||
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
        if (claim?.intent_id !== row.intent_id) {
          problems.push({ intentId: row.intent_id, problem: 'MISSING_CLAIM' });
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

    return ok({
      ok: problems.length === 0,
      intentCount: rows.length,
      claimCount: this.count('natural_key_claims'),
      problems: problems.slice(0, MAX_INTEGRITY_PROBLEMS),
    });
  }

  private count(table: 'intents' | 'natural_key_claims'): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as
      { total: number } | undefined;
    return row?.total ?? 0;
  }

  describe(): LedgerResult<LedgerEngineInfo> {
    if (this.closed) {
      return failure(
        createLedgerError({ code: 'E_LEDGER_IO', message: 'the ledger store is closed' }),
      );
    }
    const row = this.db.prepare('SELECT sqlite_version() AS version').get() as
      { version: string } | undefined;
    return ok({
      engine: 'better-sqlite3',
      engineVersion: row?.version ?? 'unknown',
      schemaVersion: LEDGER_SCHEMA_VERSION,
      dispatchProtocolVersion: DISPATCH_PROTOCOL_VERSION,
    });
  }

  close(): LedgerResult<void> {
    if (this.closed) {
      return ok(undefined);
    }
    try {
      this.db.close();
      this.closed = true;
      return ok(undefined);
    } catch (error) {
      return failure(mapEngineError(error));
    }
  }
}

/** Applies pending migrations and refuses an unknown newer schema. */
function migrate(db: Database.Database, appliedAt: string): LedgerResult<void> {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       applied_at TEXT NOT NULL
     )`,
  );
  const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
    version: number;
  }[];
  const applied = new Set(rows.map((row) => row.version));
  const highest = rows.reduce((max, row) => Math.max(max, row.version), 0);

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
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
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

function applyDurabilityPragmas(db: Database.Database): LedgerResult<void> {
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('trusted_schema = OFF');
    db.pragma(`busy_timeout = ${String(DEFAULT_BUSY_TIMEOUT_MS)}`);
  } catch (error) {
    return failure(mapEngineError(error));
  }

  const journal = db.pragma('journal_mode', { simple: true });
  if (journal !== 'wal') {
    return failure(
      createLedgerError({
        code: 'E_LEDGER_IO',
        message: 'the ledger could not enable write-ahead logging',
        details: { journalMode: String(journal) },
      }),
    );
  }
  const synchronous = db.pragma('synchronous', { simple: true });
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
    close: () => Promise.resolve(core.close()),
  };
}

const MEMORY_PATH = ':memory:';

/**
 * Opens a ledger database, applies durability pragmas, and migrates it.
 *
 * `appliedAt` is supplied by the caller so this module never reads a clock.
 */
export function openLedgerStore(
  options: OpenLedgerStoreOptions,
  appliedAt: string,
): LedgerResult<LedgerStore> {
  const isMemory = options.databasePath === MEMORY_PATH;
  if (!isMemory) {
    try {
      mkdirSync(dirname(options.databasePath), { recursive: true, mode: 0o700 });
    } catch (error) {
      return failure(mapEngineError(error));
    }
  }

  let db: Database.Database;
  try {
    db = new Database(options.databasePath);
  } catch (error) {
    return failure(mapEngineError(error));
  }

  const pragmas = applyDurabilityPragmas(db);
  if (!pragmas.ok) {
    db.close();
    return failure(pragmas.error);
  }
  const migrated = migrate(db, appliedAt);
  if (!migrated.ok) {
    db.close();
    return failure(migrated.error);
  }
  return ok(adaptLedgerStore(new SqliteLedgerCore(db)));
}

/** Ports re-exported for adapters that accept a store as one of them. */
export type { AgentLedgerPort, OperatorLedgerPort };
