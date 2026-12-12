# ADR 0003 — Retention and immutable authorization history

- **Status:** accepted
- **Date:** applies to ledger storage schema version 2
- **Context:** `docs/contracts/ledger-v1.md`, `docs/deferred-findings.md` C-6

## Context

Version 1 tied `retry_authorizations` to `intents` with foreign keys. Retention
therefore could not delete any record a grant referenced, and the two obvious ways
out were both wrong:

- `ON DELETE SET NULL` cleared the consumption marker. `NULL` means "never
  consumed", so compacting a spent successor turned a one-time authorization back
  into an unspent one. Replaying it succeeded.
- `ON DELETE RESTRICT` made the sweep fail permanently whenever a `FAILED_SAFE`
  original had ever been authorized, with an opaque `E_LEDGER_INVARIANT`.

Both treat an authorization as a _reference to current state_. It is not. It is a
record of a decision that was made, and decisions do not stop having been made when
the object they were about is deleted.

## Decision

Authorization rows are **immutable history**, and history outlives the records it
names.

1. `retry_authorizations` no longer has foreign keys to `intents`. The identifiers
   are historical facts, not referential obligations.
2. Triggers refuse deletion and refuse any update other than the single permitted
   transition: `consumed_by_intent_id` from `NULL` to an identifier. Consumption
   can never be cleared, changed, or re-pointed.
3. Retention may therefore compact a grant-referenced `FAILED_SAFE` record,
   because deleting the row cannot resurrect the grant.
4. Two exclusions remain, and they are about _current_ state rather than history:
   - an original of an **unconsumed** grant is not compactable, because deleting it
     would leave an operator holding a grant that can never be used;
   - a record with an **unresolved direct successor** is not compactable, because a
     successor that later ends `FAILED_SAFE` returns its borrowed claim to the
     original, and that read must not fail.

## Consequences

- Migration version 2 rebuilds the table, preserves every row and every marker
  exactly, and adds `failed_safe_tombstones`.
- A compacted `FAILED_SAFE` intent leaves a tombstone carrying its identity, final
  state, final update time, record version, and a SHA-256 of the exact stored
  record bytes. The identity is spent: `prepareIntent` refuses to reuse it.
- Compaction is tombstone-then-delete inside one transaction, so a failure leaves
  either the untouched original or the complete compacted state.
- `IntegrityReport` gains `tombstoneCount`, and integrity reports a
  `RESURRECTED_INTENT` problem if a tombstone and a live record ever share an
  identity.
- `FAILED_SAFE` remains the only compactable state. Absent and aborted records still
  hold collision-relevant proof and are the next phase's problem.

## Alternatives rejected

| Alternative                                         | Why rejected                                                                                                                    |
| :-------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| Keep `SET NULL` and block the specific delete       | Fixes one symptom; the next delete path reopens it. The invariant belongs in the engine.                                        |
| Keep `RESTRICT` and accept wedged retention         | An operator cannot distinguish "nothing to do" from "permanently blocked".                                                      |
| Store authorization history in `ledger_events` only | Events are append-only prose with no uniqueness or consumption semantics; replay checks would become string parsing.            |
| Move grants to a separate database                  | Correct long-term, but a separate durability domain introduces a two-phase problem that is far worse than the one being solved. |
| Compact absent/aborted records in the same change   | Their collision semantics need retained-key constraints and rehydration; bundling them would make one unreviewable migration.   |
