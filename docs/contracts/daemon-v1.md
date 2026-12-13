# SafePulse Daemon Contract — Version 1

The daemon is the process that owns a ledger database and exposes it over a local
control plane. It exists because the ledger's safety properties assume a single owner,
and because the agent and operator surfaces must be separate in practice, not only in
the type system.

## What the daemon is not

| Question                                         | Answer                                                                    |
| :----------------------------------------------- | :------------------------------------------------------------------------ |
| Does it dispatch mutations on a caller's behalf? | No. It records dispatch and settlement; the caller performs the mutation. |
| Does it retry mutations?                         | Never, on any path.                                                       |
| Does it reconcile?                               | No. Reconcilers are a later phase.                                        |
| Does it intercept CLI, MCP, or HTTP?             | No. Interception is a later phase.                                        |
| Does it expose a network listener?               | No. Local transports only.                                                |
| Is it highly available?                          | No. One owner, no leader election.                                        |

## Lifecycle

```text
CREATED → ACQUIRING → RECOVERING → READY

READY → QUIESCING → RECOVERING → READY
READY → QUIESCING → READY            (explicit resume; no recovery performed)
READY → STOPPING → STOPPED

any active state → DEGRADED
```

| State        | Reads   | Mutations       | Notes                                  |
| :----------- | :------ | :-------------- | :------------------------------------- |
| `CREATED`    | no      | no              | before ownership                       |
| `ACQUIRING`  | no      | no              | lease acquisition and migration        |
| `RECOVERING` | limited | no              | integrity check, then recovery         |
| `READY`      | yes     | yes             | normal operation                       |
| `QUIESCING`  | yes     | settlement only | see below                              |
| `DEGRADED`   | limited | no              | ownership lost; requires reacquisition |
| `STOPPING`   | no      | no              | draining and closing                   |
| `STOPPED`    | no      | no              | terminal                               |

### Quiescence

While quiescing, **new** work is refused: prepares, dispatch starts, grant
registration, retry creation, and maintenance.

Operations that settle an **already-outstanding** intent remain permitted:

- `commitDispatchedIntent`
- `markUnknownOutcome`

These finish external attempts that were already authorized; they do not authorize a
new mutation. Blocking them would deadlock quiescence, because the coordinator waits
for exactly the operations it would be refusing.

If outstanding dispatches do not settle before the timeout, return
`E_DAEMON_DISPATCHES_OUTSTANDING`, remain quiescing, and change nothing. Recovery stays
blocked.

### Recovery is not an operator convenience

`runRecovery` is allowed only:

- during startup, and
- after quiescence has drained the request queue and every outstanding dispatch has
  settled.

A recovery requested while `READY` is refused. Recovery promotes live work to
`UNKNOWN_OUTCOME`, so running it during dispatch is indistinguishable from a crash.

### Degradation

Ownership loss stops writes immediately and moves the daemon to `DEGRADED`. Returning
to service requires operator reacquisition, quiescence, and a fresh recovery. There is
no automatic restart.

## Startup ordering

1. validate configuration and paths;
2. acquire ownership (bootstrap, before migrations);
3. migrate;
4. verify integrity;
5. run recovery once;
6. bind listeners;
7. start heartbeat;
8. mark `READY`.

A failure at any step means: never ready, never bound, close what was opened, and
release only the lease this process actually owns. Retention never runs at startup.

## Ownership

The lease, fencing rules, and limits are specified in
[`docs/adr/0004-exclusive-ownership.md`](../adr/0004-exclusive-ownership.md). In
summary:

- one owner per database;
- fencing token never resets, even on graceful release;
- fencing checked at transaction start, at long-operation checkpoints, and before
  commit;
- lease and ledger writes share one SQLite connection.

Initial timing: 15-second TTL, 5-second heartbeat, heartbeat ≤ TTL / 3.

## Protocol

### Transport

- Windows: named pipe `\\.\pipe\safepulse-<instance>`.
- POSIX: Unix domain socket in an owner-only runtime directory outside the repository.
- No TCP.

### Handshake

The client sends the protocol version and its role credential once. The server compares
in constant time and closes with `E_DAEMON_UNAUTHORIZED` on failure. Subsequent frames
on that connection omit the credential.

The listener, not the request, determines authority.

### Framing

One JSON object per line.

```json
{ "v": 1, "id": "request-0001", "operation": "prepareIntent", "args": {} }
```

Success:

```json
{ "v": 1, "id": "request-0001", "result": { "ok": true, "value": {} } }
```

Bounded failure:

```json
{
  "v": 1,
  "id": "request-0001",
  "result": {
    "ok": false,
    "error": { "code": "E_LEDGER_CONFLICT", "message": "...", "details": {}, "agentActions": [] }
  }
}
```

Ambiguous outcome:

```json
{
  "v": 1,
  "id": "request-0001",
  "outcome": "UNKNOWN",
  "error": { "code": "E_DAEMON_OUTCOME_UNKNOWN" }
}
```

### Limits

| Limit                      | Value   |
| :------------------------- | :------ |
| Request size               | 256 KiB |
| Connections per listener   | 16      |
| Queued mutations, global   | 128     |
| Default response timeout   | 30 s    |
| Maximum operation duration | 5 min   |

Unknown fields are rejected. Unknown operations return
`E_DAEMON_OPERATION_NOT_FOUND` and change nothing.

### Timeouts and retries

A timeout means the outcome is unknown:

- the operation is not cancelled;
- nothing is rolled back by assumption;
- the intent is not moved to `FAILED_SAFE`;
- retry is not authorized;
- "no response" is never read as "did not happen".

Callers establish state with `getIntent`, `listClaims`, `inspectIntegrity`, or
read-only reconciliation. Request identifiers are correlation-only; this version makes
no exactly-once claim.

## Operation surfaces

### Agent listener

`prepareIntent`, `getIntent`, `recordDispatchStart`, `commitDispatchedIntent`,
`markFailedSafe`, `markUnknownOutcome`, `recordInconclusiveProbe`, `reconcileCommit`,
`reconcileAbsent`, `applyTargetEvidence`, `evaluateIntentCollision`, `listClaims`, and
safe health reads.

### Operator listener

`requestHumanResolution`, `resolveHuman`, `registerRetryAuthorization`,
`createSupersedingIntent`, `runRecovery`, `runRetention`, `inspectIntegrity`,
`describe`, plus lifecycle operations: `quiesce`, `resume`, `shutdown`, and `status`.

An operator operation attempted on the agent listener returns
`E_DAEMON_OPERATION_NOT_FOUND` and changes nothing.

## Errors

```text
E_LEDGER_OWNERSHIP_HELD
E_LEDGER_OWNERSHIP_LOST
E_LEDGER_RECOVERY_REQUIRED
E_DAEMON_NOT_READY
E_DAEMON_ALREADY_RUNNING
E_DAEMON_UNAUTHORIZED
E_DAEMON_PROTOCOL
E_DAEMON_OVERLOADED
E_DAEMON_DISPATCHES_OUTSTANDING
E_DAEMON_OPERATION_NOT_FOUND
E_DAEMON_TIMEOUT
E_DAEMON_OUTCOME_UNKNOWN
```

An envelope may carry a bounded message, at most 8 detail entries, and bounded action
hints. It may never carry SQL, a substituted statement, raw engine text, a filesystem
path, a credential, a raw payload, or a stack trace.

## Credentials

- 32 random bytes per role, generated with `node:crypto`.
- Stored outside the repository in a protected runtime file.
- Owner-only permissions on POSIX; Windows ACL inheritance is documented rather than
  assumed equivalent.
- Never written to the ledger, logs, envelopes, or audit events.
- Rotation requires a coordinated restart in version 1.

## Explicit exclusions

Daemon version 1 does not:

- dispatch or reconcile upstream;
- intercept CLI, MCP, or HTTP traffic;
- listen on TCP;
- run as a Windows service or systemd unit;
- rotate credentials without a restart;
- journal requests durably or guarantee exactly-once IPC delivery;
- provide HA, leader election, or multi-owner coordination;
- protect against a privileged local attacker who edits the database directly.
