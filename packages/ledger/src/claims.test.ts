/**
 * Cross-layer claim and collision agreement.
 *
 * The intent contract (`@safepulse/schema`) is the authority on collision
 * semantics; the ledger's claim table is the storage-layer second line of
 * defense. Those two can drift, and when they do the reviewer-visible symptom is
 * *not* a failing safety property — it is a caller getting a different answer
 * depending on which layer answered first.
 *
 * This test pins the relationship for all nine states so that a future change to
 * either side cannot quietly move the boundary.
 *
 * Note the two deliberately listed divergences: the intent contract permits a
 * valid operator authorization to cover `UNKNOWN_OUTCOME` and
 * `NEEDS_HUMAN_RESOLUTION`, while the ledger retains those keys as `UNRESOLVED`,
 * which blocks even an authorized candidate. That is a real, tracked
 * contradiction (`docs/deferred-findings.md`, D-1). It is asserted here rather
 * than silently tolerated so that closing it is a one-line change to
 * `DIVERGENT_STATES` plus the fix, instead of a rediscovery.
 */

import { describe, expect, test } from 'vitest';

import { COLLISION_BLOCKERS, INTENT_STATES, type IntentState } from '@safepulse/schema';

import { claimDispositionFor } from './claims.js';

/**
 * States where the two layers intentionally disagree today.
 *
 * Removing an entry means the layers now agree. Adding one is a safety decision
 * that needs a contract document change, not just a test edit.
 */
const DIVERGENT_STATES: readonly IntentState[] = ['UNKNOWN_OUTCOME', 'NEEDS_HUMAN_RESOLUTION'];

function collisionBlocks(state: IntentState): boolean {
  return COLLISION_BLOCKERS[state] !== null;
}

function claimBlocksWithoutAuthorization(state: IntentState): boolean {
  const disposition = claimDispositionFor(state);
  return disposition === 'UNRESOLVED' || disposition === 'COMMITTED';
}

function claimIsClearableByAuthorization(state: IntentState): boolean {
  return claimDispositionFor(state) === 'REQUIRES_AUTHORIZATION';
}

describe('claim dispositions agree with the intent contract', () => {
  test('a state that blocks without authorization is reported as blocking by both layers', () => {
    const offenders = INTENT_STATES.filter(
      (state) =>
        !DIVERGENT_STATES.includes(state) &&
        collisionBlocks(state) &&
        !claimBlocksWithoutAuthorization(state) &&
        !claimIsClearableByAuthorization(state),
    );
    expect(offenders).toEqual([]);
  });

  test('a state the contract lets an authorization clear is also clearable by claim', () => {
    // The contract's rule: a grant may cover absent, aborted, unknown, and
    // human-resolution targets.
    const clearableByContract = INTENT_STATES.filter(
      (state) =>
        collisionBlocks(state) &&
        (state === 'RECONCILED_ABSENT' ||
          state === 'ABORTED' ||
          state === 'UNKNOWN_OUTCOME' ||
          state === 'NEEDS_HUMAN_RESOLUTION'),
    );
    const clearableByLedger = clearableByContract.filter((state) =>
      claimIsClearableByAuthorization(state),
    );
    const divergent = clearableByContract.filter((state) => !clearableByLedger.includes(state));
    expect(divergent.sort()).toEqual([...DIVERGENT_STATES].sort());
  });

  test('committed keys are unblockable by any authorization in both layers', () => {
    for (const state of ['COMMITTED', 'RECONCILED_COMMIT'] as const) {
      expect(collisionBlocks(state)).toBe(true);
      expect(claimBlocksWithoutAuthorization(state)).toBe(true);
      expect(claimIsClearableByAuthorization(state)).toBe(false);
    }
  });

  test('a failed-safe key keeps no claim and collides with nothing', () => {
    expect(claimDispositionFor('FAILED_SAFE')).toBeNull();
    expect(collisionBlocks('FAILED_SAFE')).toBe(false);
  });

  test('every intent state has a defined claim disposition decision', () => {
    for (const state of INTENT_STATES) {
      const disposition = claimDispositionFor(state);
      expect(
        disposition === null ||
          ['UNRESOLVED', 'COMMITTED', 'REQUIRES_AUTHORIZATION'].includes(disposition),
        `unexpected disposition ${String(disposition)} for ${state}`,
      ).toBe(true);
    }
  });
});
