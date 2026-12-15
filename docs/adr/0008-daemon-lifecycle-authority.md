# ADR 0008 — Daemon lifecycle operations are operator-only

- **Status:** accepted
- **Date:** E2 Step 5, command and compatibility parity
- **Context:** `docs/contracts/daemon-v1.md`, ADR 0005, ADR 0006, ADR 0007 (amended in part)

## Context

ADR 0007 placed the lifecycle operations (`quiesce`, `resume`, `reacquire`, `shutdown`) on both
in-process facades, reasoning that they "refuse or stop work rather than grant it."
`docs/contracts/daemon-v1.md` simultaneously listed those operations only on the operator
surface, and described reacquisition as an explicit operator action. The two sources disagreed,
and the ADR 0007 reasoning does not survive inspection:

- `resume` re-enables new mutations after an operator asked for quiescence;
- `reacquire` closes and reopens the store and runs recovery, which promotes outstanding
  dispatches to `UNKNOWN_OUTCOME`;
- `shutdown` drives the coordinator to `STOPPED`.

None of these is a read, and two of them grant or re-grant authority to mutate. Exposing them
through the agent facade would let an agent undo an operator's quiescence or trigger the
recovery that settles its own outstanding work.

## Decision

This ADR amends ADR 0007 section 1 (only) as follows:

- **Operator only:** `quiesce`, `resume`, `reacquire`, `shutdown`, and every administrative
  operation.
- **Both facades:** `status`, `heartbeat`, and the safe reads `getIntent` and `listClaims`.
  An operator must be able to inspect an intent while degraded before deciding to reacquire.
- **Host only:** `start()` and `close()` on the coordinator object returned by
  `createCoordinator`. Neither facade can start or tear down the coordinator it is a view of.
- **No role parameter** is introduced anywhere. Authority remains structural: a method that is
  not on the facade cannot be reached through it.

Everything else in ADR 0007 stands: the separate workspace package, the purity boundary, and
side-effect-free validated configuration.

`docs/contracts/daemon-v1.md` "Operation surfaces" is updated to name the in-process facades
explicitly. E3 maps agent-listener frames onto `AgentCoordinator` and operator-listener frames
onto `OperatorCoordinator` (ADR 0005); whether `heartbeat` is exposed on a listener at all is
an E3 transport decision and does not change this authority split.

## Consequences

- The private pre-alpha facade API changes: agent callers lose the four lifecycle methods.
  There are no published consumers, so no compatibility shim is warranted.
- An agent can still ask `status` and can still settle its recorded dispatches while
  quiescing; it cannot change the coordinator's lifecycle.
- Existing daemon tests move lifecycle calls to the operator facade; ledger and lifecycle-model
  behavior are unchanged.
