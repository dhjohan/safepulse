/**
 * The intent state machine and its immutable transition functions.
 *
 * Every transition is a pure function: it takes a validated record plus
 * explicit, already-produced timestamps and returns either a new record or a
 * stable error. No function mutates its input, reads the clock, generates an
 * identifier, or performs I/O. An ambiguous outcome is always promoted to
 * `UNKNOWN_OUTCOME`; it is never treated as unsent.
 */

import { z } from 'zod';

import {
  LEGAL_TRANSITIONS,
  SCHEMA_LIMITS,
  TERMINAL_INTENT_STATES,
  type AgentAction,
  type IntentState,
  type IntentOperation,
  type InterceptionSurface,
  type StateReasonCode,
  INTENT_STATES,
} from './constants.js';
import type { SchemaErrorCode } from './errors.js';
import {
  type DomainResult,
  createSchemaError,
  createValidationError,
  failure,
  ok,
  okVoid,
} from './errors.js';
import {
  type Identifier,
  isTimestampNotBefore,
  type NaturalKey,
  type UtcTimestamp,
} from './identifiers.js';
import {
  type AgentIdentity,
  type DispatchRecord,
  type IntentPayload,
  type IntentRecord,
  type ReconciliationEvidence,
  type ResolutionRecord,
  RetryAuthorizationSchema,
  type RetryAuthorization,
  type StateReason,
  type Target,
  evidenceTimestamp,
  parseIntentRecord,
} from './records.js';
import {
  deriveIntentStateFromTargets,
  findTarget,
  targetNaturalKeys,
  targetStateForEvidence,
} from './targets.js';

/** Timestamp carrying the type-level RFC 3339 UTC guarantee. */
type Timestamp = UtcTimestamp;

/** Changes applied to a record alongside a state change. */
interface IntentRecordChanges {
  readonly targets?: readonly Target[] | undefined;
  readonly evidence?: readonly ReconciliationEvidence[] | undefined;
  readonly resolution?: readonly ResolutionRecord[] | undefined;
  readonly dispatch?: DispatchRecord | null | undefined;
  readonly retryAuthorization?: RetryAuthorization | null | undefined;
  readonly supersededByIntentId?: Identifier | null | undefined;
}

/** A single state-machine transition request. */
interface TransitionRequest {
  readonly intent: IntentRecord;
  readonly nextState: IntentState;
  readonly occurredAt: Timestamp;
  readonly stateReason: StateReason;
  readonly changes?: IntentRecordChanges | undefined;
}

/** Conservative next action recommended for a given intent state. */
export function recommendedAgentActions(state: IntentState): readonly AgentAction[] {
  switch (state) {
    case 'INTENT_PREPARED':
      return ['none'];
    case 'DISPATCHED':
      return ['reconcile-read-only'];
    case 'UNKNOWN_OUTCOME':
      return ['reconcile-read-only'];
    case 'NEEDS_HUMAN_RESOLUTION':
      return ['await-human-resolution'];
    case 'FAILED_SAFE':
      return ['amend-intent', 'create-superseding-intent'];
    case 'COMMITTED':
      return ['none'];
    case 'RECONCILED_COMMIT':
      return ['none'];
    case 'RECONCILED_ABSENT':
      return ['request-retry-authorization', 'create-superseding-intent'];
    case 'ABORTED':
      return ['abandon-intent'];
  }
}

/** True when `value` is a known intent state. */
export function isIntentState(value: unknown): value is IntentState {
  return z.enum(INTENT_STATES).safeParse(value).success;
}

/** True when `state` is terminal and admits no further transition. */
export function isTerminalState(state: IntentState): boolean {
  return TERMINAL_INTENT_STATES.some((candidate) => candidate === state);
}

/** Legal successors of a state. Terminal states return an empty list. */
export function legalTransitionsFrom(state: IntentState): readonly IntentState[] {
  return LEGAL_TRANSITIONS[state];
}

/** True when the matrix permits moving from `from` to `to`. */
export function isTransitionLegal(from: IntentState, to: IntentState): boolean {
  return legalTransitionsFrom(from).some((candidate) => candidate === to);
}

/** True when a mutation is asserted to have landed upstream. */
export function isCommittedState(state: IntentState): boolean {
  return state === 'COMMITTED' || state === 'RECONCILED_COMMIT';
}

/** True when a mutation is asserted to be absent upstream. */
export function isAbsentState(state: IntentState): boolean {
  return state === 'RECONCILED_ABSENT';
}

/** True when the outcome of a mutation is unknown. */
export function isUnknownOutcomeState(state: IntentState): boolean {
  return state === 'UNKNOWN_OUTCOME';
}

/** True when a human must decide the outcome. */
export function isHumanResolutionState(state: IntentState): boolean {
  return state === 'NEEDS_HUMAN_RESOLUTION';
}

/** True when SafePulse refused to dispatch at all. */
export function isFailedSafeState(state: IntentState): boolean {
  return state === 'FAILED_SAFE';
}

/** True when an operator deliberately ended the intent. */
export function isAbortedState(state: IntentState): boolean {
  return state === 'ABORTED';
}

function composeRecord(request: TransitionRequest): IntentRecord {
  const changes = request.changes;
  const base: IntentRecord = {
    ...request.intent,
    targets: [...(changes?.targets ?? request.intent.targets)],
    evidence: [...(changes?.evidence ?? request.intent.evidence)],
    resolution: [...(changes?.resolution ?? request.intent.resolution)],
    dispatch: changes?.dispatch === undefined ? request.intent.dispatch : changes.dispatch,
    retryAuthorization:
      changes?.retryAuthorization === undefined
        ? request.intent.retryAuthorization
        : changes.retryAuthorization,
    supersededByIntentId:
      changes?.supersededByIntentId === undefined
        ? request.intent.supersededByIntentId
        : changes.supersededByIntentId,
  };
  return {
    ...base,
    state: request.nextState,
    stateReason: request.stateReason,
    updatedAt: request.occurredAt,
  };
}

/**
 * Applies a state transition after checking the frozen matrix. The matrix is
 * the only authority on legality; timestamp monotonicity and the resulting
 * record's own validity are enforced by {@link applyUpdate}.
 */
function applyTransition(request: TransitionRequest): DomainResult<IntentRecord> {
  if (!isTransitionLegal(request.intent.state, request.nextState)) {
    return failure(
      createSchemaError({
        code: 'E_INVALID_STATE_TRANSITION',
        message: 'state transition is not legal in intent contract version 1',
        details: {
          fromState: request.intent.state,
          toState: request.nextState,
        },
        agentActions: recommendedAgentActions(request.intent.state),
      }),
    );
  }
  return applyUpdate(request);
}

/** Dispatch-time blockers. `null` means dispatch may proceed. */
export const DISPATCH_BLOCKERS: Readonly<Record<IntentState, SchemaErrorCode | null>> = {
  INTENT_PREPARED: null,
  DISPATCHED: 'E_INFLIGHT_MUTATION',
  FAILED_SAFE: 'E_RETRY_NOT_AUTHORIZED',
  COMMITTED: 'E_ALREADY_COMMITTED',
  UNKNOWN_OUTCOME: 'E_RECONCILIATION_REQUIRED',
  RECONCILED_COMMIT: 'E_ALREADY_COMMITTED',
  RECONCILED_ABSENT: 'E_RETRY_NOT_AUTHORIZED',
  NEEDS_HUMAN_RESOLUTION: 'E_HUMAN_RESOLUTION_REQUIRED',
  ABORTED: 'E_RETRY_NOT_AUTHORIZED',
};

/** Collision blockers keyed by the state of the pre-existing intent. */
export const COLLISION_BLOCKERS: Readonly<Record<IntentState, SchemaErrorCode | null>> = {
  INTENT_PREPARED: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
  DISPATCHED: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
  FAILED_SAFE: null,
  COMMITTED: 'E_ALREADY_COMMITTED',
  UNKNOWN_OUTCOME: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
  RECONCILED_COMMIT: 'E_ALREADY_COMMITTED',
  RECONCILED_ABSENT: 'E_RETRY_NOT_AUTHORIZED',
  NEEDS_HUMAN_RESOLUTION: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
  ABORTED: 'E_RETRY_NOT_AUTHORIZED',
};

/**
 * Decides whether a record may be dispatched right now. A never-dispatched
 * intent is eligible; anything else requires reconciliation, resolution, or a
 * new authorized intent.
 */
export function evaluateDispatchEligibility(intent: IntentRecord): DomainResult<void> {
  const validated = parseIntentRecord(intent);
  if (!validated.ok) {
    return validated;
  }
  const current = validated.value;
  const blocker = DISPATCH_BLOCKERS[current.state];
  if (blocker === null) {
    return okVoid();
  }
  return failure(
    createSchemaError({
      code: blocker,
      message: 'intent is not eligible for a new mutating dispatch',
      details: { state: current.state },
      agentActions: recommendedAgentActions(current.state),
    }),
  );
}

function collisionFailure(target: Target, blocker: SchemaErrorCode): DomainResult<never> {
  return failure(
    createSchemaError({
      code: blocker,
      message: 'candidate intent collides with an existing target outcome',
      details: { state: target.targetState, naturalKey: target.naturalKey },
      agentActions:
        blocker === 'E_RETRY_NOT_AUTHORIZED'
          ? ['request-retry-authorization', 'create-superseding-intent']
          : recommendedAgentActions(target.targetState),
    }),
  );
}

/**
 * Decides whether candidate natural keys collide with existing target outcomes.
 * Committed targets always block. An unknown-outcome or human-resolution target
 * also always blocks: retrying a mutation of unknown outcome risks executing it
 * twice, so no authorization may cover it - the operator must reconcile first.
 * Only administratively ended targets (a proven absence or an abortion) may
 * proceed under a valid operator authorization; abortion alone never proves
 * absence.
 */
export function evaluateIntentCollision(
  existing: IntentRecord,
  candidateNaturalKeys: readonly NaturalKey[],
  authorization?: RetryAuthorization,
): DomainResult<void> {
  const validated = parseIntentRecord(existing);
  if (!validated.ok) {
    return validated;
  }
  const current = validated.value;
  const overlapping = current.targets.filter((target) =>
    candidateNaturalKeys.some((key) => key === target.naturalKey),
  );
  if (overlapping.length === 0) {
    return okVoid();
  }

  const committed = overlapping.find((target) => isCommittedState(target.targetState));
  if (committed !== undefined) {
    return collisionFailure(committed, 'E_ALREADY_COMMITTED');
  }
  const notRetryable = overlapping.find(
    (target) => target.targetState === 'INTENT_PREPARED' || target.targetState === 'DISPATCHED',
  );
  if (notRetryable !== undefined) {
    return collisionFailure(notRetryable, 'E_INTENT_COLLISION_UNKNOWN_OUTCOME');
  }

  const blocked = overlapping.filter((target) => COLLISION_BLOCKERS[target.targetState] !== null);
  if (blocked.length === 0) {
    return okVoid();
  }

  if (authorization !== undefined) {
    const grant = validateRetryAuthorization({ authorization, originalIntent: current });
    if (!grant.ok) {
      return grant;
    }
    for (const target of blocked) {
      // Fail-closed collision semantics (D-1): an unknown outcome or a pending
      // human resolution is never retryable on a grant alone, because retrying a
      // mutation of unknown outcome risks executing it twice. The operator must
      // reconcile first - to a proven absence (which an authorization can then
      // cover) or a proven commit - so a grant naming these targets cannot cover
      // them, however valid it is otherwise.
      if (
        target.targetState === 'UNKNOWN_OUTCOME' ||
        target.targetState === 'NEEDS_HUMAN_RESOLUTION'
      ) {
        return collisionFailure(target, 'E_INTENT_COLLISION_UNKNOWN_OUTCOME');
      }
      if (!grant.value.authorizedTargetNaturalKeys.includes(target.naturalKey)) {
        return collisionFailure(target, 'E_RETRY_NOT_AUTHORIZED');
      }
    }
    return okVoid();
  }

  for (const target of blocked) {
    const blocker = COLLISION_BLOCKERS[target.targetState];
    if (blocker !== null) {
      return collisionFailure(target, blocker);
    }
  }
  return okVoid();
}

/** Evidence appended by a transition, bounded and never silently truncated. */
function appendEvidence(
  existing: readonly ReconciliationEvidence[],
  evidence: ReconciliationEvidence,
): DomainResult<readonly ReconciliationEvidence[]> {
  if (existing.some((entry) => entry.evidenceId === evidence.evidenceId)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'evidence identifier is already attached to the intent',
        details: { evidenceId: evidence.evidenceId },
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (existing.length >= SCHEMA_LIMITS.maxEvidenceEntries) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'intent evidence bound is reached',
        agentActions: ['amend-intent'],
      }),
    );
  }
  return ok([...existing, evidence]);
}

/** Resolutions appended by an operator, bounded and never silently truncated. */
function appendResolution(
  existing: readonly ResolutionRecord[],
  resolution: ResolutionRecord,
): DomainResult<readonly ResolutionRecord[]> {
  if (existing.some((entry) => entry.resolutionId === resolution.resolutionId)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'resolution identifier is already attached to the intent',
        details: { resolutionId: resolution.resolutionId },
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (existing.length >= SCHEMA_LIMITS.maxResolutionEntries) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'intent resolution bound is reached',
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  return ok([...existing, resolution]);
}

/** Evidence attached to a single target, bounded and never silently truncated. */
function appendTargetEvidenceRef(
  target: Target,
  evidenceId: Identifier,
): DomainResult<readonly Identifier[]> {
  if (target.evidenceRefs.length >= SCHEMA_LIMITS.maxTargetEvidenceRefs) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'target evidence reference bound is reached',
        agentActions: ['amend-intent'],
      }),
    );
  }
  return ok([...target.evidenceRefs, evidenceId]);
}

function validateEvidenceAdapter(
  intent: IntentRecord,
  evidence: ReconciliationEvidence,
): DomainResult<void> {
  if (evidence.adapter !== intent.adapter) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'evidence was produced by a different adapter than the intent',
        details: { adapter: intent.adapter },
        agentActions: ['amend-intent'],
      }),
    );
  }
  return okVoid();
}

function validateTargetAnchor(
  target: Target,
  evidence: ReconciliationEvidence,
): DomainResult<void> {
  if (evidence.kind === 'inconclusive' && evidence.anchorRef === null) {
    return okVoid();
  }
  if (target.anchorRef === null || evidence.anchorRef !== target.anchorRef) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'reconciliation evidence anchor does not match the target anchor',
        details: { targetId: target.targetId },
        agentActions: ['amend-intent'],
      }),
    );
  }
  return okVoid();
}

function validateEvidenceOrder(
  intent: IntentRecord,
  evidence: ReconciliationEvidence,
  occurredAt: Timestamp,
): DomainResult<void> {
  if (!isTimestampNotBefore(occurredAt, evidenceTimestamp(evidence))) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'evidence must be observed before the transition it supports',
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (!isTimestampNotBefore(evidenceTimestamp(evidence), intent.createdAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'evidence must not predate intent creation',
        agentActions: ['amend-intent'],
      }),
    );
  }
  const observationBaseline = intent.dispatch?.dispatchedAt ?? intent.updatedAt;
  if (!isTimestampNotBefore(evidenceTimestamp(evidence), observationBaseline)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'evidence must not predate dispatch or unknown-outcome recovery',
        agentActions: ['amend-intent'],
      }),
    );
  }
  return okVoid();
}

/** Dispatch metadata supplied by the caller; SafePulse never reads a clock. */
export interface DispatchMetadata {
  readonly dispatchedAt: Timestamp;
}

/** Marks a prepared intent as dispatched and records the dispatch instant. */
export function markDispatched(
  intent: IntentRecord,
  metadata: DispatchMetadata,
): DomainResult<IntentRecord> {
  const targets = intent.targets.map((target) => ({
    ...target,
    targetState: 'DISPATCHED' as const,
  }));
  return applyTransition({
    intent,
    nextState: 'DISPATCHED',
    occurredAt: metadata.dispatchedAt,
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    changes: {
      targets,
      dispatch: {
        dispatchedAt: metadata.dispatchedAt,
        adapter: intent.adapter,
        surface: intent.surface,
      },
    },
  });
}

/** Marks a dispatched intent as directly committed upstream. */
export function commitDispatchedIntent(
  intent: IntentRecord,
  request: DetailRequest,
): DomainResult<IntentRecord> {
  const targets = intent.targets.map((target) => ({
    ...target,
    targetState: 'COMMITTED' as const,
  }));
  return applyTransition({
    intent,
    nextState: 'COMMITTED',
    occurredAt: request.occurredAt,
    stateReason: { code: 'DISPATCH_SUCCEEDED', detail: request.detail ?? null },
    changes: { targets },
  });
}

/** Pre-dispatch policy denial: nothing was ever sent. */
export function markFailedSafe(
  intent: IntentRecord,
  request: DetailRequest,
): DomainResult<IntentRecord> {
  const targets = intent.targets.map((target) => ({
    ...target,
    targetState: 'FAILED_SAFE' as const,
  }));
  return applyTransition({
    intent,
    nextState: 'FAILED_SAFE',
    occurredAt: request.occurredAt,
    stateReason: { code: 'PRE_DISPATCH_POLICY_DENIED', detail: request.detail ?? null },
    changes: { targets },
  });
}

/** Why an outcome became unknown. Never a success, never an absence. */
export const UNKNOWN_OUTCOME_CAUSES = [
  'CRASH_INTERRUPTED',
  'CANCELLED_IN_FLIGHT',
  'COMMAND_FAILED_NONZERO',
] as const;

export type UnknownOutcomeCause = (typeof UNKNOWN_OUTCOME_CAUSES)[number];

/** Request that moves an intent into the conservative unknown state. */
export interface UnknownOutcomeRequest extends DetailRequest {
  readonly cause: UnknownOutcomeCause;
}

/** Marks an intent whose real outcome cannot be established as unknown. */
export function markUnknownOutcome(
  intent: IntentRecord,
  request: UnknownOutcomeRequest,
): DomainResult<IntentRecord> {
  const targets = intent.targets.map((target) => ({
    ...target,
    targetState: 'UNKNOWN_OUTCOME' as const,
  }));
  return applyTransition({
    intent,
    nextState: 'UNKNOWN_OUTCOME',
    occurredAt: request.occurredAt,
    stateReason: { code: request.cause, detail: request.detail ?? null },
    changes: { targets },
  });
}

/** Cancellation of an in-flight mutation. Cancellation is never an abort. */
export function cancelInFlight(
  intent: IntentRecord,
  request: UnknownOutcomeRequest,
): DomainResult<IntentRecord> {
  if (intent.state !== 'DISPATCHED') {
    return failure(
      createSchemaError({
        code: 'E_INVALID_STATE_TRANSITION',
        message: 'only a dispatched intent can be cancelled in flight',
        details: { fromState: intent.state, toState: 'UNKNOWN_OUTCOME' },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  return markUnknownOutcome(intent, { ...request, cause: 'CANCELLED_IN_FLIGHT' });
}

/** Interrupted or unfinished dispatch promotes the intent to unknown. */
export function recoverFromCrash(
  intent: IntentRecord,
  request: UnknownOutcomeRequest,
): DomainResult<IntentRecord> {
  if (intent.state === 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_UNKNOWN_OUTCOME',
        message: 'intent outcome is already unknown',
        details: { state: intent.state },
        agentActions: ['reconcile-read-only'],
      }),
    );
  }
  if (intent.state !== 'INTENT_PREPARED' && intent.state !== 'DISPATCHED') {
    return failure(
      createSchemaError({
        code: 'E_INVALID_STATE_TRANSITION',
        message: 'crash recovery applies only to a prepared or dispatched intent',
        details: { fromState: intent.state, toState: 'UNKNOWN_OUTCOME' },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  return markUnknownOutcome(intent, { ...request, cause: 'CRASH_INTERRUPTED' });
}

/** Appends inconclusive evidence while keeping the outcome unknown. */
export function recordInconclusiveProbe(
  intent: IntentRecord,
  request: EvidenceRequest,
): DomainResult<IntentRecord> {
  if (intent.state !== 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_RECONCILIATION_REQUIRED',
        message: 'inconclusive evidence only applies to an unknown outcome',
        details: { state: intent.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  return applyReconciliation(intent, 'RECONCILIATION_INCONCLUSIVE', request);
}

/** Escalates an unknown intent to human resolution with inconclusive evidence. */
export function escalateInconclusiveProbe(
  intent: IntentRecord,
  request: EvidenceRequest,
): DomainResult<IntentRecord> {
  if (intent.state !== 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_RECONCILIATION_REQUIRED',
        message: 'escalation only applies to an unknown outcome',
        details: { state: intent.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  return applyReconciliation(
    intent,
    'RECONCILIATION_INCONCLUSIVE',
    request,
    'NEEDS_HUMAN_RESOLUTION',
  );
}

/** Asks a human to resolve an unknown intent. */
export function requestHumanResolution(
  intent: IntentRecord,
  request: DetailRequest,
): DomainResult<IntentRecord> {
  const targets = intent.targets.map((target) =>
    target.targetState === 'UNKNOWN_OUTCOME'
      ? { ...target, targetState: 'NEEDS_HUMAN_RESOLUTION' as const }
      : target,
  );
  return applyTransition({
    intent,
    nextState: 'NEEDS_HUMAN_RESOLUTION',
    occurredAt: request.occurredAt,
    stateReason: { code: 'HUMAN_RESOLUTION_REQUIRED', detail: request.detail ?? null },
    changes: { targets },
  });
}

/** Reconciles every unknown target as committed upstream. */
export function reconcileCommit(
  intent: IntentRecord,
  request: EvidenceRequest,
): DomainResult<IntentRecord> {
  if (request.evidence.kind !== 'commit') {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'commit reconciliation requires commit evidence',
        details: { evidenceKind: request.evidence.kind },
        agentActions: ['amend-intent'],
      }),
    );
  }
  return applyReconciliation(intent, 'RECONCILED_COMMIT_OBSERVED', request, 'RECONCILED_COMMIT');
}

/** Reconciles every unknown target as absent upstream. */
export function reconcileAbsent(
  intent: IntentRecord,
  request: EvidenceRequest,
): DomainResult<IntentRecord> {
  if (request.evidence.kind !== 'absence') {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'absence reconciliation requires absence evidence',
        details: { evidenceKind: request.evidence.kind },
        agentActions: ['amend-intent'],
      }),
    );
  }
  return applyReconciliation(intent, 'RECONCILED_ABSENT_OBSERVED', request, 'RECONCILED_ABSENT');
}

/** Shared request shape for transitions that only move time forward. */
export interface DetailRequest {
  readonly occurredAt: Timestamp;
  readonly detail?: string | null | undefined;
}

/** Shared request shape for transitions that attach fresh evidence. */
export interface EvidenceRequest {
  readonly evidence: ReconciliationEvidence;
  readonly occurredAt: Timestamp;
  readonly detail?: string | null | undefined;
}

/** Per-target reconciliation request for multi-target intents. */
export interface TargetEvidenceRequest {
  readonly naturalKey: NaturalKey;
  readonly evidence: ReconciliationEvidence;
  readonly occurredAt: Timestamp;
}

/** Operator resolution request. */
export interface HumanResolutionRequest {
  readonly resolution: ResolutionRecord;
  readonly occurredAt: Timestamp;
}

/**
 * Composes and validates an update produced by a semantic operation. Both the
 * current and resulting records must satisfy every record invariant; matrix
 * legality alone is never sufficient evidence for an outcome change.
 */
function applyUpdate(request: TransitionRequest): DomainResult<IntentRecord> {
  const current = parseIntentRecord(request.intent);
  if (!current.ok) {
    return current;
  }
  if (!isTimestampNotBefore(request.occurredAt, current.value.updatedAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'transition timestamp must not precede the last record update',
        agentActions: ['amend-intent'],
      }),
    );
  }
  const validated = parseIntentRecord(composeRecord({ ...request, intent: current.value }));
  if (!validated.ok) {
    return failure(validated.error);
  }
  return ok(validated.value);
}

/**
 * Shared engine for reconciliation work. Evidence is attached to every target
 * whose outcome is still unknown, and the intent state is then derived from the
 * aggregate target outcomes rather than asserted.
 */
function applyReconciliation(
  intent: IntentRecord,
  reasonCode: StateReasonCode,
  request: EvidenceRequest,
  targetStateOverride?: IntentState,
): DomainResult<IntentRecord> {
  if (intent.state !== 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_RECONCILIATION_REQUIRED',
        message: 'reconciliation applies only to an intent with an unknown outcome',
        details: { state: intent.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  const adapterCheck = validateEvidenceAdapter(intent, request.evidence);
  if (!adapterCheck.ok) {
    return adapterCheck;
  }
  const orderCheck = validateEvidenceOrder(intent, request.evidence, request.occurredAt);
  if (!orderCheck.ok) {
    return orderCheck;
  }
  const evidenceResult = appendEvidence(intent.evidence, request.evidence);
  if (!evidenceResult.ok) {
    return evidenceResult;
  }
  const appliedTargetState = targetStateOverride ?? targetStateForEvidence(request.evidence);
  for (const target of intent.targets) {
    if (target.targetState !== 'UNKNOWN_OUTCOME') {
      continue;
    }
    const anchorCheck = validateTargetAnchor(target, request.evidence);
    if (!anchorCheck.ok) {
      return anchorCheck;
    }
    if (target.evidenceRefs.includes(request.evidence.evidenceId)) {
      return failure(
        createSchemaError({
          code: 'E_SCHEMA_VALIDATION',
          message: 'evidence is already attached to the target',
          details: { targetId: target.targetId },
          agentActions: ['amend-intent'],
        }),
      );
    }
    if (target.evidenceRefs.length >= SCHEMA_LIMITS.maxTargetEvidenceRefs) {
      return failure(
        createSchemaError({
          code: 'E_SCHEMA_VALIDATION',
          message: 'target evidence reference bound is reached',
          agentActions: ['amend-intent'],
        }),
      );
    }
  }
  const targets = intent.targets.map((target) =>
    target.targetState === 'UNKNOWN_OUTCOME'
      ? {
          ...target,
          targetState: appliedTargetState,
          evidenceRefs: [...target.evidenceRefs, request.evidence.evidenceId],
        }
      : target,
  );
  const derived = deriveIntentStateFromTargets(targets.map((target) => target.targetState));
  if (!derived.ok) {
    return derived;
  }
  const reason: StateReason = { code: reasonCode, detail: request.detail ?? null };
  return applyUpdate({
    intent,
    nextState: derived.value.state,
    occurredAt: request.occurredAt,
    stateReason: reason,
    changes: { targets, evidence: evidenceResult.value },
  });
}

/** Reconciles a single target of a multi-target intent. */
export function applyTargetEvidence(
  intent: IntentRecord,
  request: TargetEvidenceRequest,
): DomainResult<IntentRecord> {
  if (intent.state !== 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_RECONCILIATION_REQUIRED',
        message: 'reconciliation applies only to an intent with an unknown outcome',
        details: { state: intent.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  if (request.evidence.kind === 'inconclusive') {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'inconclusive evidence cannot settle a single target',
        details: { evidenceKind: request.evidence.kind },
        agentActions: ['amend-intent'],
      }),
    );
  }
  const target = findTarget(intent, request.naturalKey);
  if (target === null) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'target is not part of the intent',
        details: { naturalKey: request.naturalKey },
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (target.targetState !== 'UNKNOWN_OUTCOME') {
    return failure(
      createSchemaError({
        code: 'E_RECONCILIATION_REQUIRED',
        message: 'target outcome is already known',
        details: { targetState: target.targetState },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  const adapterCheck = validateEvidenceAdapter(intent, request.evidence);
  if (!adapterCheck.ok) {
    return adapterCheck;
  }
  const anchorCheck = validateTargetAnchor(target, request.evidence);
  if (!anchorCheck.ok) {
    return anchorCheck;
  }
  const orderCheck = validateEvidenceOrder(intent, request.evidence, request.occurredAt);
  if (!orderCheck.ok) {
    return orderCheck;
  }
  const evidenceResult = appendEvidence(intent.evidence, request.evidence);
  if (!evidenceResult.ok) {
    return evidenceResult;
  }
  const refResult = appendTargetEvidenceRef(target, request.evidence.evidenceId);
  if (!refResult.ok) {
    return refResult;
  }
  const updatedTarget: Target = {
    ...target,
    targetState: targetStateForEvidence(request.evidence),
    evidenceRefs: [...refResult.value],
  };
  const targets = intent.targets.map((candidate) =>
    candidate.naturalKey === request.naturalKey ? updatedTarget : candidate,
  );
  const derived = deriveIntentStateFromTargets(targets.map((candidate) => candidate.targetState));
  if (!derived.ok) {
    return derived;
  }
  // Reconciling one target of several is an evidence append, not a state
  // transition: the intent keeps its aggregate state while target outcomes are
  // collected. A change of aggregate state still has to pass the matrix.
  if (derived.value.state === intent.state) {
    return applyUpdate({
      intent,
      nextState: derived.value.state,
      occurredAt: request.occurredAt,
      stateReason: derived.value.stateReason,
      changes: { targets, evidence: evidenceResult.value },
    });
  }
  if (!isTransitionLegal(intent.state, derived.value.state)) {
    return failure(
      createSchemaError({
        code: 'E_INVALID_STATE_TRANSITION',
        message: 'state transition is not legal in intent contract version 1',
        details: { fromState: intent.state, toState: derived.value.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  return applyTransition({
    intent,
    nextState: derived.value.state,
    occurredAt: request.occurredAt,
    stateReason: derived.value.stateReason,
    changes: { targets, evidence: evidenceResult.value },
  });
}

/** Records an operator decision. An operator can never declare absence. */
export function resolveHuman(
  intent: IntentRecord,
  request: HumanResolutionRequest,
): DomainResult<IntentRecord> {
  if (intent.state !== 'NEEDS_HUMAN_RESOLUTION') {
    return failure(
      createSchemaError({
        code: 'E_HUMAN_RESOLUTION_REQUIRED',
        message: 'resolution applies only to an intent awaiting human resolution',
        details: { state: intent.state },
        agentActions: recommendedAgentActions(intent.state),
      }),
    );
  }
  if (!isTimestampNotBefore(request.occurredAt, request.resolution.resolvedAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'resolution must be recorded before the transition it supports',
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  if (!isTimestampNotBefore(request.resolution.resolvedAt, intent.createdAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'resolution must not predate intent creation',
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  const resolutionResult = appendResolution(intent.resolution, request.resolution);
  if (!resolutionResult.ok) {
    return resolutionResult;
  }
  const nextState = request.resolution.outcome;
  const targets = intent.targets.map((target) =>
    isTerminalState(target.targetState) ? target : { ...target, targetState: nextState },
  );
  return applyTransition({
    intent,
    nextState,
    occurredAt: request.occurredAt,
    stateReason: { code: 'HUMAN_RESOLVED', detail: null },
    changes: { targets, resolution: resolutionResult.value },
  });
}

/** True when the intent's terminal targets disagree about what happened. */
export function evaluatePartialTargetOutcome(intent: IntentRecord): DomainResult<void> {
  const families = new Set(
    intent.targets
      .filter((target) => isTerminalState(target.targetState))
      .map((target) => terminalTargetFamily(target.targetState)),
  );
  if (families.size > 1) {
    return failure(
      createSchemaError({
        code: 'E_PARTIAL_TARGET_OUTCOME',
        message: 'terminal target outcomes disagree and need a human decision',
        details: { state: intent.state },
        agentActions: ['await-human-resolution'],
      }),
    );
  }
  return okVoid();
}

function terminalTargetFamily(state: IntentState): string {
  if (isCommittedState(state)) {
    return 'committed';
  }
  if (isAbsentState(state)) {
    return 'absent';
  }
  if (isFailedSafeState(state)) {
    return 'failed-safe';
  }
  return 'aborted';
}

/** A validated retry authorization and the keys it covers. */
export interface RetryGrant {
  readonly authorizationId: Identifier;
  readonly originalIntentId: Identifier;
  readonly authorizedTargetNaturalKeys: readonly NaturalKey[];
  readonly supersedingIntentId: Identifier | null;
}

/** Request for validating an operator retry authorization. */
export interface RetryAuthorizationRequest {
  readonly authorization: RetryAuthorization;
  readonly originalIntent: IntentRecord;
}

/**
 * Validates a human retry authorization against the original intent.
 *
 * The grant only ever licenses a *new* intent. It never marks the original as
 * absent, never reopens it, and never re-dispatches it.
 */
export function validateRetryAuthorization(
  request: RetryAuthorizationRequest,
): DomainResult<RetryGrant> {
  const parsedAuthorization = RetryAuthorizationSchema.safeParse(request.authorization);
  if (!parsedAuthorization.success) {
    return failure(createValidationError(parsedAuthorization.error));
  }
  const parsedOriginal = parseIntentRecord(request.originalIntent);
  if (!parsedOriginal.ok) {
    return parsedOriginal;
  }
  const authorization = parsedAuthorization.data;
  const originalIntent = parsedOriginal.value;
  if (authorization.originalIntentId !== originalIntent.intentId) {
    return failure(
      createSchemaError({
        code: 'E_RETRY_NOT_AUTHORIZED',
        message: 'authorization references a different intent',
        details: { originalIntentId: authorization.originalIntentId },
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  if (authorization.supersedingIntentId === originalIntent.intentId) {
    return failure(
      createSchemaError({
        code: 'E_RETRY_NOT_AUTHORIZED',
        message: 'a retry authorization cannot supersede its own original',
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  if (!isTimestampNotBefore(authorization.authorizedAt, originalIntent.updatedAt)) {
    return failure(
      createSchemaError({
        code: 'E_RETRY_NOT_AUTHORIZED',
        message: 'retry authorization must not predate the latest original intent state',
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  const availableNaturalKeys = targetNaturalKeys(originalIntent);
  for (const key of authorization.originalTargetNaturalKeys) {
    if (!availableNaturalKeys.some((available) => available === key)) {
      return failure(
        createSchemaError({
          code: 'E_RETRY_NOT_AUTHORIZED',
          message: 'authorized target key is not part of the original intent',
          details: { naturalKey: key },
          agentActions: ['request-retry-authorization'],
        }),
      );
    }
  }
  return ok({
    authorizationId: authorization.authorizationId,
    originalIntentId: authorization.originalIntentId,
    authorizedTargetNaturalKeys: [...authorization.originalTargetNaturalKeys],
    supersedingIntentId: authorization.supersedingIntentId,
  });
}

/** True when an authorization covers a specific natural key of an intent. */
export function isRetryAuthorizedFor(
  authorization: RetryAuthorization,
  originalIntent: IntentRecord,
  naturalKey: NaturalKey,
): boolean {
  const validation = validateRetryAuthorization({ authorization, originalIntent });
  if (!validation.ok) {
    return false;
  }
  return validation.value.authorizedTargetNaturalKeys.some((key) => key === naturalKey);
}

/** Everything needed to build a new intent that supersedes an authorized one. */
export interface SupersedingIntentSpec {
  readonly authorization: RetryAuthorization;
  readonly originalIntent: IntentRecord;
  readonly intentId: Identifier;
  readonly operation: IntentOperation;
  readonly surface: InterceptionSurface;
  readonly agent: AgentIdentity;
  readonly payload: IntentPayload;
  readonly targets: readonly Target[];
  readonly createdAt: Timestamp;
}

/**
 * Builds the superseding intent described by a validated grant.
 *
 * The original record is never touched: it is neither re-dispatched nor marked
 * absent. The new intent links back through `supersedesIntentId`.
 */
export function buildSupersedingIntent(spec: SupersedingIntentSpec): DomainResult<IntentRecord> {
  const grantResult = validateRetryAuthorization({
    authorization: spec.authorization,
    originalIntent: spec.originalIntent,
  });
  if (!grantResult.ok) {
    return grantResult;
  }
  if (spec.authorization.supersedingIntentId !== spec.intentId) {
    return failure(
      createSchemaError({
        code: 'E_RETRY_NOT_AUTHORIZED',
        message: 'authorization must name exactly one superseding intent',
        details: { supersedingIntentId: spec.authorization.supersedingIntentId ?? 'null' },
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  const authorizedKeys = new Set(grantResult.value.authorizedTargetNaturalKeys);
  for (const target of spec.targets) {
    if (!authorizedKeys.has(target.naturalKey)) {
      return failure(
        createSchemaError({
          code: 'E_RETRY_NOT_AUTHORIZED',
          message: 'target natural key is not covered by the retry authorization',
          details: { naturalKey: target.naturalKey },
          agentActions: ['request-retry-authorization'],
        }),
      );
    }
    if (target.targetState !== 'INTENT_PREPARED') {
      return failure(
        createSchemaError({
          code: 'E_SCHEMA_VALIDATION',
          message: 'a superseding intent starts every target in prepared state',
          details: { targetId: target.targetId },
          agentActions: ['amend-intent'],
        }),
      );
    }
  }
  const collision = evaluateIntentCollision(
    spec.originalIntent,
    spec.targets.map((target) => target.naturalKey),
    spec.authorization,
  );
  if (!collision.ok) {
    return collision;
  }
  if (!isTimestampNotBefore(spec.createdAt, spec.authorization.authorizedAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'a superseding intent cannot predate its authorization',
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  if (!isTimestampNotBefore(spec.createdAt, spec.originalIntent.createdAt)) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'a superseding intent cannot predate the original intent',
        agentActions: ['request-retry-authorization'],
      }),
    );
  }
  const record: IntentRecord = {
    version: spec.originalIntent.version,
    intentId: spec.intentId,
    operation: spec.operation,
    surface: spec.surface,
    adapter: spec.originalIntent.adapter,
    agent: spec.agent,
    payload: spec.payload,
    targets: [...spec.targets],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'RETRY_AUTHORIZED_BY_OPERATOR', detail: null },
    createdAt: spec.createdAt,
    updatedAt: spec.createdAt,
    dispatch: null,
    supersedesIntentId: spec.originalIntent.intentId,
    supersededByIntentId: null,
    retryAuthorization: spec.authorization,
    evidence: [],
    resolution: [],
  };
  return parseIntentRecord(record);
}
