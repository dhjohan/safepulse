# ADR 0005 — Local IPC boundary between agents and the daemon

- **Status:** accepted
- **Date:** applies to daemon protocol version 1
- **Context:** `docs/contracts/daemon-v1.md`, ADR 0004

## Context

The ledger already separates `AgentLedgerPort` from `OperatorLedgerPort` in the type
system. ADR 0002 recorded that this is **type-level enforcement only**: until an
authenticated boundary exists, nothing prevents a process from constructing both
ports. The daemon is that boundary.

Two things make this the right moment rather than later:

1. Ownership now exists, so there is a real question of _who_ may talk to the owner.
2. The operator surface includes recovery, retention, and human resolution. A boundary
   that lets an agent reach those is worse than no boundary, because it implies a
   guarantee it does not provide.

## Decision

### 1. Two listeners, and the listener determines authority

Separate agent and operator endpoints, each with its own credential. The role is bound
to the listener at bind time; a `role` field in a request is never trusted.

Rationale: a single listener with a client-supplied role is an authorization check that
depends on the caller telling the truth.

### 2. Local transports only

- Windows: named pipes (`\\.\pipe\safepulse-<instance>`).
- POSIX: Unix domain sockets under an owner-only runtime directory outside the
  repository.

There is no TCP listener. Binding to loopback would still be reachable by any local
process, and would add a firewall and port-allocation surface for no benefit.

### 3. Separate 32-byte credentials, compared in constant time

Per role: 32 random bytes, stored outside the repository in a protected runtime file,
compared with `timingSafeEqual`. Credentials are never written to SQLite, logs,
envelopes, or audit events.

Rotation requires a coordinated restart in version 1. Live rotation is a later
decision because it needs a second valid credential and a defined overlap window, both
of which are easy to get wrong quietly.

### 4. Bounded NDJSON, validated before invocation

Request and response are single-line JSON objects with a protocol version. Every
request is validated for version, envelope shape, known operation, and operation
arguments **before** the ledger is touched.

Initial limits:

| Limit                                | Value   |
| :----------------------------------- | :------ |
| Request size                         | 256 KiB |
| Connections per listener             | 16      |
| Queued mutations (global per daemon) | 128     |
| Default response timeout             | 30 s    |
| Maximum operation duration           | 5 min   |

The mutation queue is global rather than per-listener because the constraint being
protected — one SQLite writer — is global.

Overload returns `E_DAEMON_OVERLOADED` with `retryable: false` for mutations and
`retryable: true` only for safe reads.

### 5. A timeout means the outcome is unknown, not that it did not happen

The single most dangerous thing this layer could do is turn a timeout into a fact. A
timeout therefore:

- does not cancel SQLite work;
- does not roll anything back by assumption;
- does not mark an intent `FAILED_SAFE`;
- does not authorize retry;
- does not imply the operation was unsent.

It returns `E_DAEMON_OUTCOME_UNKNOWN`. Callers establish state through `getIntent`,
claims, `inspectIntegrity`, or read-only reconciliation.

Request identifiers are correlation-only in version 1. They are explicitly **not** a
deduplication mechanism, and this version makes no exactly-once claim. A caller that
retries a mutation after an unknown outcome is choosing to risk a duplicate mutation,
and the ledger will report `E_ALREADY_COMMITTED` or a collision rather than pretend the
second attempt is the first.

`prepareIntent` keeps its existing byte-identical idempotency, which is a property of
the ledger, not of the transport.

### 6. Endpoints are cleaned up conservatively

Only remove an existing endpoint after a conclusive dead-listener result such as
`ECONNREFUSED`, and only after ownership has been acquired. A timeout, authentication
failure, or malformed response does not prove staleness, and deleting a live endpoint
because a probe was ambiguous is a self-inflicted outage.

On shutdown, remove only endpoints created by this process.

## Consequences

- The daemon is the supported topology for multi-process use. Direct embedded use
  remains supported for single-process callers, and is documented as such rather than
  as "also fine".
- Agent and operator credentials are two files, not one. An operator deployment that
  forgets to provision the operator token gets no operator surface, which fails closed.
- The protocol must reject unknown fields. Permissive parsing is how a `role` field
  quietly becomes trusted.

## Alternatives rejected

| Alternative                              | Why rejected                                                                                                               |
| :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| Single listener with a per-request role  | Authorization based on the caller's claim about itself.                                                                    |
| TCP on loopback                          | Reachable by every local process; adds port allocation and firewall surface.                                               |
| Request IDs as deduplication in v1       | Requires durable request journaling and a defined retention window; a claim without that machinery is worse than no claim. |
| Cancelling work on timeout               | SQLite cannot be interrupted safely mid-commit, and a cancelled-looking mutation may already have landed.                  |
| One shared credential                    | Collapses the two-port separation the ledger already models.                                                               |
| Deleting a socket whenever connect fails | Ambiguity is not evidence; this deletes live endpoints under load.                                                         |
