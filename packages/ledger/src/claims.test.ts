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
 * The two layers agree on every state (D-1 closed): a valid operator
 * authorization may cover a reconciled-absent or aborted target, and never an
 * unknown-outcome or human-resolution target. Those unknown states retain an
 * `UNRESOLVED` claim, which blocks every candidate including an authorized one,
 * matching the schema's fail-closed `evaluateIntentCollision`.
 */

import { describe, expect, test } from 'vitest';

import { COLLISION_BLOCKERS, INTENT_STATES, type IntentState } from '@safepulse/schema';

import { claimDispositionFor } from './claims.js';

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
        collisionBlocks(state) &&
        !claimBlocksWithoutAuthorization(state) &&
        !claimIsClearableByAuthorization(state),
    );
    expect(offenders).toEqual([]);
  });

  test('a grant clears exactly the administratively ended targets, never an unknown outcome', () => {
    // The contract's rule (D-1 closed): a grant may cover reconciled-absent and
    // aborted targets only. An unknown outcome or a pending human resolution is
    // never retryable on a grant alone; the operator must reconcile first.
    const clearableByContract = INTENT_STATES.filter(
      (state) => collisionBlocks(state) && (state === 'RECONCILED_ABSENT' || state === 'ABORTED'),
    );
    const clearableByLedger = INTENT_STATES.filter((state) =>
      claimIsClearableByAuthorization(state),
    );
    expect([...clearableByLedger].sort()).toEqual([...clearableByContract].sort());
    expect([...clearableByContract].sort()).toEqual(['ABORTED', 'RECONCILED_ABSENT']);

    for (const state of ['UNKNOWN_OUTCOME', 'NEEDS_HUMAN_RESOLUTION'] as const) {
      expect(collisionBlocks(state)).toBe(true);
      expect(claimBlocksWithoutAuthorization(state)).toBe(true);
      expect(claimIsClearableByAuthorization(state)).toBe(false);
    }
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
