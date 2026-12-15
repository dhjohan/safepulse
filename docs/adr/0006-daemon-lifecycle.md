# ADR 0006 — Daemon lifecycle, draining, and recovery

- **Status:** accepted
- **Date:** applies to daemon contract version 1, before E2 implementation
- **Context:** `docs/contracts/daemon-v1.md`, ADR 0004, ADR 0005

## Context

The first daemon contract used one lifecycle enum containing `READY`, `QUIESCING`, `DEGRADED`,
`STOPPING`, and startup states. Three questions were not safely answerable from that model:

1. What happens to outstanding dispatches when shutdown begins?
2. What happens when ownership is lost while quiescence is already waiting for them?
3. Where exactly do acquisition, migration, and heartbeat fit into startup?

The wrong answers all have the same shape: the coordinator forgets work that is still in flight,
or treats an unavailable response as proof that the work did not happen.

## Decision

### 1. Lifecycle and lease health are separate dimensions

A coordinator has both:

- a lifecycle: `CREATED`, `ACQUIRING`, `RECOVERING`, `READY`, `QUIESCING`, `STOPPING`, or
  `STOPPED`;
- lease health: `HEALTHY` or `DEGRADED`.

`DEGRADED` is not a lifecycle state. Losing a lease while quiescing produces
`QUIESCING + DEGRADED`, preserving both the drain already in progress and the fact that new
work must stop.

An available lease does not restore health. Only explicit operator reacquisition, integrity
verification, and recovery do.

### 2. Startup is one attempt with phases, not independent recoverable states

`ACQUIRING` and `RECOVERING` describe observer-visible phases of one startup attempt. Their only
admission rule is "nothing until the attempt completes or fails", so they share one failure path
rather than having independent restart transitions.

A startup failure never reaches `READY`. A reacquisition failure returns to the previous
lifecycle with health still `DEGRADED`. A second start while one is in flight is refused.

Every attempt has a coordinator-local monotonic id. Its open, recovery, listener, and heartbeat
effects and completions carry that id, so a late completion cannot be attributed to a replacement
attempt. The store is an explicit resource (`NONE`, `OPENING`, `OPEN`, or `CLOSING`), not a
boolean; listeners and heartbeat have corresponding pending and live states.

A failure after acquisition closes the store, unbinds listeners, and stops the heartbeat. The
attempt remains present through cleanup, and health is `DEGRADED` before the origin lifecycle is
restored. A retry is admitted only after those resources are terminal. A failed reacquisition
therefore cannot return `READY + HEALTHY` with no store.

A late success is a real resource, not an inert event. A late open is closed by its own attempt
id, a late listener bind is unbound, and a late heartbeat start is stopped. A definitive open,
bind, heartbeat-start, recovery, or close failure has its own completion event; a timeout must
not be presented as a definitive open failure while the open can still succeed.

`close` during an attempt requests cancellation but waits for the attempt's resources to reach
a terminal state. `shutdown` during an attempt is refused with `E_DAEMON_ALREADY_RUNNING`, and
`STOPPED` is absorbing in every field with no emitted effects.

### 2a. Reacquisition is not gated on a drain

A degraded coordinator's fence is revoked, so no settlement can succeed and no drain can ever
complete. Gating reacquisition on a completed drain was therefore a wedge: the operator could
neither drain nor reacquire, and the only exit was abandoning the coordinator. The outstanding
dispatches are resolved by the reacquisition's own recovery, which promotes them, and the
operator is shown the outstanding count so that promotion is a consent.

### 2b. Recovery is evidence, not a decision

`recovery-completed-with` carries a recovery id and the intent identifiers the ledger reported
as promoted. The coordinator partitions those ids against its identity-bearing outstanding set:
matched entries settle one at a time by `recovered-intent-settled`, while unmatched ids persist
as divergence. There is no `clear` or `removeAll`, no numeric-only settlement, and no overwrite
of earlier divergence by later recovery evidence.

Out-of-band recovery has its own correlated `recovery-requested` and completion pair. It is
admitted only during healthy quiescence after a completed drain, with no other recovery or
resource cleanup in flight. Its completion cannot be replayed into a newer recovery and does
not change the lifecycle.

### 2c. Close is teardown, and it is always available

`close` is admitted in every lifecycle and health, including during a startup attempt. It is the
one operation allowed to interrupt an attempt, and it is completion-based: repeated close
requests are inert while close is pending, and `STOPPED` follows terminal store, listener, and
heartbeat state rather than the request itself. A failed close remains `STOPPING`; only an
explicit later close retries it. A coordinator with no resources can reach `STOPPED` directly.

Any transition leaving a drain with work outstanding resolves that drain as abandoned, never as
"still outstanding".

### 3. Shutdown drains through its own `STOPPING` lifecycle

`QUIESCING` is an operator-initiated, resumable drain. Shutdown reuses the same outstanding-set
mechanics, but it is not the same state: it stops the heartbeat and admits only settlement and
`status`. Making shutdown a distinct lifecycle avoids a boolean flag on `QUIESCING` that could
desynchronise from the phase and be used to resume into a coordinator whose heartbeat had
already stopped.

A `shutdown` requested while a startup attempt is in flight is refused. Abandoning an attempt
mid-flight is how a half-opened store and a leaked lease are created, so the attempt finishes
or fails on its own terms and the caller retries the shutdown afterwards.

### 4. Settlement is admitted by the coordinator and refused by the fence

`commitDispatchedIntent` and `markUnknownOutcome` remain **admissible** for recorded outstanding
dispatches during `QUIESCING`, `DEGRADED`, and `STOPPING`. In `DEGRADED` the ledger refuses them
anyway: the coordinator does not own the lease, so it cannot promise a write it does not have, and
`E_LEDGER_OWNERSHIP_LOST` passes through unchanged.

This is not a contradiction, and it is not something to fix by relaxing the fence. The original
contract text claimed settlement "stays available" while degraded, which the fence makes
impossible and which, if taken literally, would invite weakening the fence to keep the sentence
true. The chain that actually holds is:

1. the caller attempts settlement, either before or after the loss is discovered;
2. the store refuses with `E_LEDGER_OWNERSHIP_LOST` and the outstanding entry survives;
3. an operator reacquires, integrity is verified, and recovery promotes the record from
   `DISPATCHED` to `UNKNOWN_OUTCOME`;
4. `COMMITTED` is then no longer a legal transition - `UNKNOWN_OUTCOME` admits only
   `RECONCILED_COMMIT`, `RECONCILED_ABSENT`, and `NEEDS_HUMAN_RESOLUTION` - so the caller's path
   is reconciliation or explicit human resolution, never a retry.

The corollary that follows from it: **`QUIESCING` is drainable; `DEGRADED` is not.** In quiescence
the coordinator still holds the fence, so draining can actually finish. In degradation it cannot,
so the outstanding entry cannot settle until reacquisition and recovery - and even then it settles
as reconciliation, not as a commit.

Outstanding identity is `intentId`; `requestId` is correlation metadata only. The ledger's
**current** state and version decide legality - never a version remembered at dispatch time,
because recovery advances the version and is exactly the event degraded mode outlives.

Identity-keyed outstanding entries, checked against the row, are what stops an allowed operation
name from smuggling in new work.

### 5. Reacquisition is operator-triggered and always recovers

The path is:

```text
DEGRADED → ACQUIRING → RECOVERING → READY + HEALTHY
```

The old listeners are unbound and the old store is closed before the replacement store is
opened; integrity is then verified and recovery runs once. If close is requested during that
cleanup, no replacement is opened. There is no automatic reacquisition and no recovery-free
return to service. Reacquisition remains ungated on an outstanding dispatch drain for the reason
in §2a.

### 6. Startup references the real ledger pipeline

The daemon calls `openLedgerStore`, whose ordering is supported-version check, connection
pragmas, WAL, ownership-history validation, compatibility migration, bootstrap/acquisition,
remaining migrations, and final acquisition. Integrity verification and recovery follow.

Listeners bind before the heartbeat starts, and `READY` follows both. In E2, listener binding is
an explicit no-op because IPC is out of scope.

The daemon owns heartbeat scheduling; the ledger owns fencing.

## Consequences

- Status must report lifecycle, health, and outstanding count. A single state field is not
  sufficient.
- Quiescence, degradation, and stopping all refuse new work but preserve settlement.
- Recovery is never admitted during ordinary `READY` operation.
- A coordinator cannot silently heal itself. Returning to service is always an operator decision.
- E2 can implement this without IPC; E3 must map agent and operator listeners onto the same
  admission rules.

## Alternatives rejected

| Alternative                                              | Why rejected                                                                                          |
| :------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| One enum with `DEGRADED` replacing `QUIESCING`           | Loses the drain already in flight and the identity of work still waiting to settle                    |
| Refuse settlement while degraded or stopping             | Deadlocks draining and hides the outcome of mutations that may already have landed                    |
| Close immediately on shutdown timeout                    | Assumes unsettled work did not happen, which is exactly the forbidden inference                       |
| Automatic reacquisition on heartbeat success             | A lease becoming available does not prove the ledger is safe to write; recovery is required           |
| Reacquire without recovery                               | Can promote nothing and can write over records left by the lost owner's in-flight work                |
| Independent `ACQUIRING` and `RECOVERING` recovery states | Creates meaningless half-startup transitions and more than one failure path                           |
| Ledger-owned heartbeat timer                             | Keeps the process alive, complicates cancellation, and fires during sweeps that must fence themselves |
| Bind listeners before starting heartbeat                 | Accepts work while the lease is unrenewed and the daemon is not yet able to finish it                 |

## Limits

- The outstanding set is coordinator-local, not a durable exactly-once request journal.
- Process restart starts with an empty set; startup recovery handles unfinished ledger records.
- The coordinator does not dispatch mutations, reconcile upstream, or cancel running SQLite work.
- A privileged local attacker who can edit the database remains outside the threat model.
