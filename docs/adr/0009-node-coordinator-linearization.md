# ADR 0009 — Node coordinator linearization

- **Status:** accepted
- **Date:** E2 Step 6
- **Context:** `docs/contracts/daemon-v1.md`, ADR 0006, finding D-9

## Context

The pure lifecycle model correlates attempts and recoveries by id, but the Node adapter
executed effects recursively and kept attempt/recovery outcomes in shared mutable slots.
Across `await` boundaries that allowed operations to race the model's own rules: a dispatch
could be durable in the ledger before the coordinator recorded it outstanding, a concurrent
call could clear another attempt's failure, and a thrown `stop-heartbeat` effect was assumed
successful because the model had already marked the heartbeat stopped.

E3 adds many simultaneous local callers. Linearization must therefore be established in the
in-process coordinator first, without changing facade authority or admission semantics.

## Decision

The Node adapter executes admitted operations, reducer transitions, and resource effects in
one FIFO turn order:

- Every public store operation and lifecycle event is admitted and applied at its turn.
- A store call and its immediate outstanding-set bookkeeping complete before the next queued
  operation begins.
- Effect completions are queued rather than recursively interleaved. Close may therefore be
  admitted between attempt effects, while an executing SQLite call is never cancelled by
  assumption.
- Drain waiters live outside the queue, so settlement can enter while quiescence or shutdown
  waits.

Two different sets are tracked in the adapter:

- **Executing/queued store requests** — internal correlation only. They include queued work,
  not just the one currently executing.
- **Outstanding dispatches** — durable external work already recorded by the ledger and not
  yet settled. This remains the pure-model set.

Operator recovery requires both sets to be empty. Reacquisition waits only for admitted store
bookkeeping to finish; it remains deliberately ungated on outstanding dispatches (ADR 0006),
because a revoked fence makes such a drain impossible.

Results are scoped by their correlation id:

- attempt outcomes are keyed by attempt id;
- operator recovery requests and results are keyed by recovery id;
- store handles are keyed by the attempt that opened them;
- ownership-loss observations apply only when their source generation is still current.

A stale caller still receives its own ledger error unchanged, but that observation cannot
degrade a replacement generation.

Heartbeat stopping is completion-based. The model enters `STOPPING` when the stop effect is
issued and enters `STOPPED` only on its correlated completion. A failed stop leaves the
coordinator non-terminal and retries only on an explicit later `close`; listener/store cleanup
does not proceed while termination is uncertain.

Repeated `shutdown` while `STOPPING` remains refused with `E_DAEMON_NOT_READY`. The first
shutdown owns the drain; a repeated call is not a no-op that silently reports completion.

## Consequences

- Ordinary operations are serialized. Production SQLite calls are already synchronous, so the
  practical cost is small; parallel reads require a separate proof and are not added here.
- Internal operation ids are correlation metadata only: no durable request journal, replay,
  deduplication, or exactly-once claim is introduced.
- The pure model changes only for heartbeat-stop completion. Facades, admission outcomes for
  ordinary operations, ledger errors, and error codes are unchanged apart from the D-10
  contract correction.
- E3 inherits one ordering discipline for agent and operator frames. Transport timeouts become
  unknown-outcome handling at the IPC boundary; they do not create a second linearization model.
