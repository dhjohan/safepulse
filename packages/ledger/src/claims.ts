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
 * The `UNKNOWN_OUTCOME` and `NEEDS_HUMAN_RESOLUTION` rows retain `UNRESOLVED`,
 * which blocks every candidate including an authorized one: an unknown outcome
 * is never retryable on a grant alone, because retrying a mutation of unknown
 * outcome risks executing it twice. The operator path is reconciliation first -
 * to `RECONCILED_ABSENT` (proven absence, which an authorization can then cover)
 * or `RECONCILED_COMMIT` (already committed) - and an authorized retry only
 * after that. This matches `docs/contracts/intent-v1.md` and the schema's
 * `evaluateIntentCollision` authority (D-1 closed).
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
