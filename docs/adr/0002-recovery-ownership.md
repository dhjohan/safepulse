# ADR 0002 — Recovery ownership and the mutation gate

- **Status:** accepted
- **Date:** applies to ledger storage contract version 1
- **Context:** `docs/contracts/ledger-v1.md`, `docs/deferred-findings.md` D-5

## Context

The ledger contract states that `runRecovery` "runs before the store accepts new
mutations". The storage core shipped without enforcing that ordering, so a store
opened over a crash-interrupted database accepted new mutations immediately with
unfinished records present. That was recorded as D-5.

The obvious fix — call `runRecovery` automatically inside `openLedgerStore` —
is wrong, and the crash suite proved why while it was being written.

Recovery promotes every `INTENT_PREPARED` and `DISPATCHED` record to
`UNKNOWN_OUTCOME`. Those states are not merely "left over": they are the two states
a **live** owner passes through while dispatching. A process that is preparing an
intent and is about to invoke a mutation is indistinguishable, from the database's
point of view, from a process that crashed one second earlier.

So automatic recovery on every open means: open a second connection, and you have
just destroyed the first connection's in-flight work, converting a mutation that
may be about to land into an `UNKNOWN_OUTCOME` that nobody caused. This was
observed directly during PR C development: a race fixture created before the
workers recovered was promoted out from under them by their own sweeps.

## Decision

Recovery is **explicit and per store instance**.

1. A newly opened store starts with the mutation gate **closed**.
2. Reads remain available: `getIntent`, `evaluateIntentCollision`, `listClaims`,
   `inspectIntegrity`, `describe`.
3. Every mutating operation returns `E_LEDGER_RECOVERY_REQUIRED` until
   `runRecovery` commits successfully.
4. The gate opens only after that commit succeeds. A failed sweep leaves it closed.
5. The gate lives in `inTransaction`, the single write path, so a future method
   cannot forget to check it.
6. `runRecovery` verifies integrity **inside the same transaction** first. A
   damaged record blocks the whole sweep; it is never skipped.

The gate is a per-instance property, not a per-database one. Two processes may open
the same database; each must recover its own instance. That is only safe when the
database has a single owner.

## Consequences

- **Callers must recover before mutating.** This is a breaking change for any
  existing caller and is recorded as such in the commit footer.
- **Single-owner assumption is now explicit.** The daemon that owns the ledger must
  acquire ownership, run recovery once after a crash or confirmed quiescence, and
  only then accept dispatch work. Running recovery while another process has live
  work is an operational error, not a supported configuration. This is tracked as
  D-7 in `docs/deferred-findings.md` until the daemon enforces ownership with a
  lock.
- **Correctness beats convenience.** Automatic recovery would have been one line
  and would have silently corrupted live dispatch, which is the exact failure the
  product exists to prevent.
- **Retention inherits the gate** and additionally refuses when integrity does not
  hold, because deleting rows based on unverified projections is worse than
  refusing to delete.

## Alternatives rejected

| Alternative                                | Why rejected                                                                                                                    |
| :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| Recover automatically in `openLedgerStore` | Destroys a live owner's in-flight work; observed empirically.                                                                   |
| Expose a `skipRecovery` option             | A bypass on the safety gate would eventually be used by a caller in a hurry.                                                    |
| Make the gate per-database via a lock row  | Closer to the eventual design, but it belongs with the daemon's ownership handling, not with the storage adapter.               |
| Gate only `recordDispatchStart`            | Preparation itself is durable state that recovery rewrites; leaving it ungated would allow new work to interleave with a sweep. |
