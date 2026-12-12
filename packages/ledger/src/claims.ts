/**
 * Natural-key claim disposition rules, as a pure function.
 *
 * The claim table is the storage-layer second line of defense against a race
 * that the intent contract's collision check would otherwise decide. Keeping the
 * mapping here — pure, exported, and testable — means the storage layer and the
 * intent contract can be compared mechanically instead of by reading two files.
 *
 * `null` means "no claim is retained", which is only true for `FAILED_SAFE`:
 * nothing was ever dispatched, so the key carries no collision history.
 */

import type { IntentState } from '@safepulse/schema';

import type { NaturalKeyClaimDisposition } from './constants.js';

/**
 * Disposition retained for a target in the given state.
 *
 * Note the deliberate `UNKNOWN_OUTCOME` and `NEEDS_HUMAN_RESOLUTION` rows. The
 * intent contract (`docs/contracts/intent-v1.md`) states that a valid operator
 * authorization *can* cover unknown and human-resolution targets. This package
 * currently retains those keys as `UNRESOLVED`, which blocks every candidate
 * including an authorized one. That divergence is frozen here, asserted by
 * `claims.test.ts`, and tracked in `docs/deferred-findings.md` until the
 * collision semantics are decided once rather than in two places.
 */
export function claimDispositionFor(state: IntentState): NaturalKeyClaimDisposition | null {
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
