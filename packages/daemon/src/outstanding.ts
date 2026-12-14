/**
 * The outstanding-dispatch set.
 *
 * Keyed by `intentId`, and deliberately not by `recordVersion` — recovery advances the version,
 * so an entry keyed at dispatch time would stop matching the ledger precisely after the event
 * the coordinator most needs to survive, a lease loss. The ledger stays the authority on state
 * and version; this set only counts work in flight.
 *
 * An intent can be dispatched at most once in its lifetime: `INTENT_PREPARED -> DISPATCHED` is
 * the only incoming edge to `DISPATCHED`, and neither `UNKNOWN_OUTCOME -> DISPATCHED` nor any
 * other path returns to it. A retry produces a superseding intent with a different id, so
 * `intentId` is a sound key and a `requestId` would buy no disambiguation.
 *
 * `requestId` remains on the entry as caller-supplied correlation, which is how it keeps the
 * value the IPC contract already claims for request identifiers, without becoming eligibility
 * for a key the ledger's own invariants already make unnecessary.
 *
 * The design rule is that the set cannot drift below the work actually in flight. There is no
 * `clear()`, no `removeAll()`, and no bulk mutation: `settle` is the only path that removes an
 * entry, it removes at most one per call, and the coordinator calls it once per intent the
 * ledger reports. So recovery can empty the set only by naming the dispatches it promoted.
 */

export interface OutstandingEntry {
  readonly intentId: string;
  readonly requestId: string;
  /** When the dispatch start was accepted. Diagnostics only. */
  readonly startedAtMs: number;
}

export interface OutstandingSet {
  /**
   * Records a dispatch.
   *
   * Refuses when the intent already has an outstanding entry, which the ledger would refuse
   * anyway at its own state check. The daemon-side refusal is earlier and daemon-coded, so a
   * host learns "this intent is already outstanding" rather than a storage conflict.
   */
  record(
    entry: OutstandingEntry,
  ): { readonly ok: true } | { readonly ok: false; reason: 'AlreadyOutstanding' };
  /**
   * Removes the entry for an intent, if present.
   *
   * Returns whether an entry was actually removed, so a caller that settles something unknown
   * learns the truth instead of assuming success.
   */
  settle(intentId: string): boolean;
  isOutstanding(intentId: string): boolean;
  /** An ordered copy, so a quiescence reading it during a settlement sees a consistent view. */
  snapshot(): readonly OutstandingEntry[];
  /** Live count of entries. */
  count(): number;
  /** True when no dispatch is in flight — the condition quiescence waits for. */
  isEmpty(): boolean;
}

function keyOf(intentId: string): string {
  return intentId;
}

export function createOutstandingSet(): OutstandingSet {
  const entries = new Map<string, OutstandingEntry>();

  return {
    record(entry) {
      if (entries.has(keyOf(entry.intentId))) {
        return { ok: false, reason: 'AlreadyOutstanding' };
      }
      entries.set(keyOf(entry.intentId), entry);
      return { ok: true };
    },
    settle(intentId) {
      return entries.delete(keyOf(intentId));
    },
    isOutstanding(intentId) {
      return entries.has(keyOf(intentId));
    },
    snapshot() {
      return [...entries.values()].sort((left, right) => (left.intentId < right.intentId ? -1 : 1));
    },
    count() {
      return entries.size;
    },
    isEmpty() {
      return entries.size === 0;
    },
  };
}
