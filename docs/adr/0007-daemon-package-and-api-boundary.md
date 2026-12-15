# ADR 0007 — Daemon package and API boundary

- **Status:** accepted — amended by ADR 0008 (lifecycle operations are operator-only)
- **Date:** precedes E2 implementation
- **Context:** `packages/daemon` is a new workspace package implementing `docs/contracts/daemon-v1.md` and ADR 0006

## Context

E2 introduces the daemon: the process that owns a ledger database and knows what is
outstanding. Three implementation-shaping questions had to be settled before any code, because
each one changes the public surface and cannot be revised cheaply later:

1. does E2 carry an IPC surface?
2. where does the daemon live in the workspace?
3. how is its configuration validated?

Each was settled by asking which answer makes the _safety property_ structural rather than
courteous.

## Decision

### 1. In-process typed API only; two facades, never a role parameter

E2 exposes an in-process API. No listener, no framing, no credentials.

The important part is the shape. ADR 0005 says the **listener**, not the request, determines
authority. In-process there is no listener, so that principle must be preserved structurally
or it is lost. It is preserved by exposing **two typed facades from one coordinator**:

- `AgentCoordinator` prepares, dispatches, settles, reconciles, and reads;
- `OperatorCoordinator` resolves humans, grants retries, supersedes, recovers, retains, and
  inspects integrity.

Neither accepts a role. `AgentCoordinator` cannot name `resolveHuman` or `runRetention`, so an
agent action is not filtered at runtime — it is not expressible in the type. E3 will map
agent-listener frames onto the agent facade and operator-listener frames onto the operator
facade, which reproduces ADR 0005's rule rather than re-implementing it.

The coordinator derives the operation from **which method the caller reached**, so a
caller-supplied role is unrepresentable rather than validated.

Where the boundary falls:

- **Both facades** carry `getIntent`, `listClaims`, `heartbeat`, and the lifecycle operations
  (`quiesce`, `resume`, `reacquire`, `status`, `shutdown`). These refuse or stop work rather
  than grant it, and refusing work must not require a privileged surface. A host embedding the
  daemon needs `heartbeat` from wherever it is holding the coordinator.
  _(Lifecycle placement superseded by ADR 0008: `resume` re-enables mutations and `reacquire`
  runs recovery, so lifecycle operations moved to the operator facade; both facades keep
  `getIntent`, `listClaims`, `heartbeat`, and `status`.)_
- **Operator only** are the operations that authorize a mutation (`requestHumanResolution`,
  `resolveHuman`, `registerRetryAuthorization`, `createSupersedingIntent`) and the destructive
  one (`runRetention`).
- **Agent only** is the normal mutation path.

`shutdown(timeoutMs?)` takes a number, not an options object: an options object can later grow
a `force` flag, and a forced close is the exact failure mode shutdown exists to avoid.

E3's transport work is therefore additive. Adding a listener must not change a single admission
rule.

### 2. A new workspace package, with a purity boundary identical to the ledger's

`packages/daemon`, root purity enforced by an import-graph walk from `src/index.ts`.

The alternatives were rejected for concrete reasons, not symmetry:

- **Extending `packages/ledger`** would require the daemon's `/node` adapter to import
  `@safepulse/ledger/node` _from inside the ledger package_, which the ledger's own purity
  guard forbids. The fix — an exception — would widen a guard that was rewritten as an import
  walk precisely because a file allowlist can be widened silently. That single exception is
  the whole reason for a separate package.
- **Building on `@safepulse/core`** would either revive or delete a vestigial package (D-6)
  inside an unrelated PR, widening its blast radius.

The daemon's pure root depends on `@safepulse/ledger` (pure) and `@safepulse/schema` for types.
Its `/node` adapter depends on `@safepulse/ledger/node` and `node:*`. That import _direction_
is the boundary, and the guard enforces the direction rather than a list of filenames.

### 3. Validated, injectable configuration — and construction has no side effects

```ts
interface DaemonOptions {
  readonly databasePath: string;
  readonly ownerId?: string;
  readonly ownershipTtlMs?: number; // default DEFAULT_OWNERSHIP_TTL_MS
  readonly heartbeatIntervalMs?: number; // default DEFAULT_HEARTBEAT_INTERVAL_MS
  readonly quiescenceTimeoutMs?: number; // default 30_000
  readonly nowMs?: () => number;
  readonly scheduler?: HeartbeatScheduler;
}
```

Three rules, in order:

1. `isValidHeartbeatCadence(ttl, heartbeat)` — the ledger's predicate, reused so the two can
   never disagree about what is legal.
2. `quiescenceTimeoutMs` a positive safe integer.
3. A clock and scheduler are injected together, never half-injected.

All three are checked **before the database is opened**, in `createCoordinator`, which validates
and returns a `CREATED` coordinator. `start()` is the only function that opens a store.

This split is the consequence that matters: a configuration error cannot leave a lease being
renewed on behalf of a daemon that never started. The daemon is cancellable by construction
rather than by cleanup, and cleanup paths are where leases leak.

The quiescence timeout is intentionally uncapped. A caller waiting four minutes for their own
dispatches is not unsafe, and any ceiling would be arbitrary.

## Consequences

- E2 adds no network, pipe, or filesystem surface beyond what `@safepulse/ledger/node` already
  performs on the daemon's behalf. Credentials, transports, and 256 KiB framing remain E3.
- The pure root holds lifecycle types, the admission model, the outstanding-set, and errors —
  all unit-testable with no clock and no store.
- A caller that holds only `AgentCoordinator` cannot reach an operator operation, and the type
  checker is the enforcement.
- The daemon owns the cadence; the ledger owns the fence.

## Alternatives rejected

| Alternative                                       | Why rejected                                                                                                                                              |
| :------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One untyped in-process API with a role argument   | A role parameter makes authority runtime-filtered rather than structural, and violates ADR 0005's "the listener decides" at the first caller that guesses |
| Include IPC framing in E2                         | Transport concerns shape state semantics, and the 250-cell admission matrix gains a dimension that cannot be tested without a socket                      |
| Extend `packages/ledger` instead of a new package | Requires a purity-guard exception so the ledger can import itself; the guard was rewritten to eliminate exactly that                                      |
| Build on `@safepulse/core`                        | Revives or deletes a vestigial package inside an unrelated PR                                                                                             |
| Validate configuration in `start()`               | A rejected configuration would already have created, or nearly created, a lease                                                                           |
| Cap the quiescence timeout                        | Arbitrary, and a long wait is the caller's own business                                                                                                   |
