/**
 * Multi-target rules for intent version 1.
 *
 * One intent may touch one real-world object (a pull request) or many (a Git
 * push, a Kubernetes apply). Target natural keys are the deduplication anchor:
 * within one intent they name distinct real-world objects, so reworded retries
 * of the same object collide while distinct objects do not.
 */

import { STATE_REASON_CODES, type IntentState } from './constants.js';
import { type DomainResult, createSchemaError, failure, ok } from './errors.js';
import type { NaturalKey } from './identifiers.js';
import type { IntentRecord, ReconciliationEvidence, StateReason, Target } from './records.js';

export interface IntentStateOutcome {
  readonly state: IntentState;
  readonly stateReason: StateReason;
}

function anyIn(states: readonly IntentState[], candidates: readonly IntentState[]): boolean {
  return states.some((state) => candidates.some((candidate) => candidate === state));
}

function allIn(states: readonly IntentState[], candidates: readonly IntentState[]): boolean {
  return states.every((state) => candidates.some((candidate) => candidate === state));
}

function outcome(
  state: IntentState,
  code: (typeof STATE_REASON_CODES)[number],
): IntentStateOutcome {
  return { state, stateReason: { code, detail: null } };
}

/**
 * Derives the intent-level state from per-target states, applying the frozen
 * precedence rules. Any unknown or human-resolution target dominates, and a
 * mixed terminal outcome never silently resolves to success.
 */
export function deriveIntentStateFromTargets(
  targetStates: readonly IntentState[],
): DomainResult<IntentStateOutcome> {
  if (targetStates.length === 0) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'an intent must have at least one target',
        details: { field: 'targets' },
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (anyIn(targetStates, ['NEEDS_HUMAN_RESOLUTION'])) {
    return ok(outcome('NEEDS_HUMAN_RESOLUTION', 'HUMAN_RESOLUTION_REQUIRED'));
  }
  if (anyIn(targetStates, ['UNKNOWN_OUTCOME'])) {
    return ok(outcome('UNKNOWN_OUTCOME', 'RECONCILIATION_INCONCLUSIVE'));
  }
  if (anyIn(targetStates, ['DISPATCHED'])) {
    return ok(outcome('DISPATCHED', 'DISPATCH_REQUESTED'));
  }
  if (anyIn(targetStates, ['INTENT_PREPARED'])) {
    return ok(outcome('INTENT_PREPARED', 'DISPATCH_REQUESTED'));
  }
  if (allIn(targetStates, ['FAILED_SAFE'])) {
    return ok(outcome('FAILED_SAFE', 'PRE_DISPATCH_POLICY_DENIED'));
  }
  if (allIn(targetStates, ['ABORTED'])) {
    return ok(outcome('ABORTED', 'ABORTED_BY_OPERATOR'));
  }
  if (
    allIn(targetStates, ['COMMITTED', 'RECONCILED_COMMIT']) &&
    anyIn(targetStates, ['RECONCILED_COMMIT'])
  ) {
    return ok(outcome('RECONCILED_COMMIT', 'RECONCILED_COMMIT_OBSERVED'));
  }
  if (allIn(targetStates, ['COMMITTED'])) {
    return ok(outcome('COMMITTED', 'DISPATCH_SUCCEEDED'));
  }
  if (allIn(targetStates, ['RECONCILED_ABSENT'])) {
    return ok(outcome('RECONCILED_ABSENT', 'RECONCILED_ABSENT_OBSERVED'));
  }
  return ok(outcome('NEEDS_HUMAN_RESOLUTION', 'PARTIAL_TARGET_OUTCOME'));
}

/** Target state implied by a single piece of reconciliation evidence. */
export function targetStateForEvidence(evidence: ReconciliationEvidence): IntentState {
  if (evidence.kind === 'commit') {
    return 'RECONCILED_COMMIT';
  }
  if (evidence.kind === 'absence') {
    return 'RECONCILED_ABSENT';
  }
  return 'UNKNOWN_OUTCOME';
}

/** Frozen description of the aggregate precedence, for contract documents. */
export const TARGET_AGGREGATE_PRECEDENCE = [
  { match: 'any needs-human-resolution', state: 'NEEDS_HUMAN_RESOLUTION' },
  { match: 'any unknown-outcome', state: 'UNKNOWN_OUTCOME' },
  { match: 'any dispatched', state: 'DISPATCHED' },
  { match: 'any intent-prepared', state: 'INTENT_PREPARED' },
  { match: 'all failed-safe', state: 'FAILED_SAFE' },
  { match: 'all aborted', state: 'ABORTED' },
  { match: 'all committed with at least one reconciled-commit', state: 'RECONCILED_COMMIT' },
  { match: 'all directly committed', state: 'COMMITTED' },
  { match: 'all reconciled-absent', state: 'RECONCILED_ABSENT' },
  { match: 'mixed terminal outcomes', state: 'PARTIAL_TARGET_OUTCOME' },
] as const;

/** Finds a target by its natural key. */
export function findTarget(record: IntentRecord, naturalKey: NaturalKey): Target | null {
  const found = record.targets.find((target) => target.naturalKey === naturalKey);
  return found ?? null;
}

/** True when the intent already targets the given natural key. */
export function hasTarget(record: IntentRecord, naturalKey: NaturalKey): boolean {
  return findTarget(record, naturalKey) !== null;
}

/** Natural keys of every target, in declaration order. */
export function targetNaturalKeys(record: IntentRecord): readonly NaturalKey[] {
  return record.targets.map((target) => target.naturalKey);
}

/** Identifier of every piece of evidence attached to the intent. */
export function intentEvidenceIds(record: IntentRecord): readonly string[] {
  return record.evidence.map((evidence) => evidence.evidenceId);
}

/** Finds attached evidence by identifier. */
export function findEvidence(
  record: IntentRecord,
  evidenceId: string,
): ReconciliationEvidence | null {
  const found = record.evidence.find((evidence) => evidence.evidenceId === evidenceId);
  return found ?? null;
}

/** True when the intent has exactly one target. */
export function isSingleTargetIntent(record: IntentRecord): boolean {
  return record.targets.length === 1;
}

/** True when the intent has more than one target. */
export function isMultiTargetIntent(record: IntentRecord): boolean {
  return record.targets.length > 1;
}

/** Current states of every target, in declaration order. */
export function targetStates(record: IntentRecord): readonly IntentState[] {
  return record.targets.map((target) => target.targetState);
}

/** Returns a copy of the record with one target replaced, never mutating input. */
export function replaceTarget(
  record: IntentRecord,
  naturalKey: NaturalKey,
  replacement: Target,
): IntentRecord {
  const index = record.targets.findIndex((target) => target.naturalKey === naturalKey);
  if (index < 0) {
    return record;
  }
  return { ...record, targets: record.targets.with(index, replacement) };
}
