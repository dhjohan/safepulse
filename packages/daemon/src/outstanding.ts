/**
 * The outstanding-dispatch set.
 *
 * Keyed by `(intentId, requestId)`. The version is deliberately not part of the key: recovery
 * advances `recordVersion`, and an entry keyed at dispatch time would stop matching the ledger
 * precisely after the event the coordinator most needs to survive — a lease loss. The ledger
 * stays the authority on state and version; this set only counts work in flight.
 *
 * The design rule is that the set cannot drift below the work actually in flight. There is no
 * `clear()`, no `removeAll()`, and no bulk mutation: `settle` is the only path that removes an
 * entry, and it removes at most one, only on success.
 */

export interface OutstandingEntry {
  readonly intentId: string;
  readonly requestId: string;
  /** When the dispatch start was accepted. Diagnostics only. */
  readonly startedAtMs: number;
}

export interface OutstandingSet {
  /** Records a dispatch. Returns an errcode-style conflict on a duplicate requestId. */
  record(
    entry: OutstandingEntry,
  ): { readonly ok: true } | { readonly ok: false; reason: 'DuplicateRequest' };
  /**
   * Removes an entry, if present.
   *
   * Returns whether an entry was actually removed, so a caller that settles something unknown
   * learns the truth instead of assuming success.
   */
  settle(intentId: string, requestId: string): boolean;
  isOutstanding(intentId: string, requestId: string): boolean;
  /** An ordered copy, so a quiescence reading it during a settlement sees a consistent view. */
  snapshot(): readonly OutstandingEntry[];
  /** Live count of entries. */
  count(): number;
  /** True when no dispatch is in flight — the condition quiescence waits for. */
  isEmpty(): boolean;
}

function keyOf(intentId: string, requestId: string): string {
  return `${intentId}\u0000${requestId}`;
}

export function createOutstandingSet(): OutstandingSet {
  const entries = new Map<string, OutstandingEntry>();

  return {
    record(entry) {
      const key = keyOf(entry.intentId, entry.requestId);
      if (entries.has(key)) {
        return { ok: false, reason: 'DuplicateRequest' };
      }
      entries.set(key, entry);
      return { ok: true };
    },
    settle(intentId, requestId) {
      return entries.delete(keyOf(intentId, requestId));
    },
    isOutstanding(intentId, requestId) {
      return entries.has(keyOf(intentId, requestId));
    },
    snapshot() {
      return [...entries.values()].sort((left, right) => {
        if (left.intentId !== right.intentId) {
          return left.intentId < right.intentId ? -1 : 1;
        }
        return left.requestId < right.requestId ? -1 : 1;
      });
    },
    count() {
      return entries.size;
    },
    isEmpty() {
      return entries.size === 0;
    },
  };
}
