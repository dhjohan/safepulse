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

The reasoning and rejected alternatives behind this section are recorded in
[`docs/adr/0006-daemon-lifecycle.md`](../adr/0006-daemon-lifecycle.md). The admission matrix
below is normative; the ADR explains why it has this shape.

```text
Lifecycle:
CREATED → ACQUIRING → RECOVERING → READY

READY → QUIESCING → RECOVERING → READY
READY → QUIESCING → READY            (explicit resume; no recovery performed)

READY → QUIESCING → STOPPING → STOPPED
READY → STOPPING → STOPPED            (only when nothing is outstanding)

Lease health, independently of lifecycle:
HEALTHY → DEGRADED                    (ownership loss, including heartbeat failure)
DEGRADED → HEALTHY                    (only after operator reacquisition and recovery)
```

**Lifecycle and lease health are separate dimensions.** A coordinator has one lifecycle value
and one health value. `DEGRADED` is not a lifecycle state, because replacing `QUIESCING` with
`DEGRADED` would forget the outstanding work that quiescence was already waiting for. Losing a
lease while quiescing therefore produces `lifecycle = QUIESCING, health = DEGRADED`: new work is
refused, but the existing dispatches can still settle.

An available lease does not restore health by itself. Health remains `DEGRADED` until the
operator-triggered reacquisition below completes, even if another process could now acquire the
row.

**`ACQUIRING` and `RECOVERING` are phases of one startup attempt, not two states to fail
between.** They share one failure path: any startup step either completes and reaches `READY`,
or fails and returns to `CREATED` - or, for reacquisition, to the previous lifecycle with health
still `DEGRADED`. A second `start()` while an attempt is in flight is refused with
`E_DAEMON_ALREADY_RUNNING` rather than becoming a second owner.

They are phases rather than independent states because their admission rule is always "nothing
until the attempt completes or fails". Giving each its own state transitions would invent
half-recovered paths such as `ACQUIRING → DEGRADED → RECOVERING`, which have no safe meaning.

`RECOVERING` during quiescence is different in kind: it is an explicit operator-requested
recovery, not a startup phase. Its admission rule is given below.

| Lifecycle/phase | Reads   | Mutations       | Notes                                 |
| :-------------- | :------ | :-------------- | :------------------------------------ |
| `CREATED`       | no      | no              | before ownership                      |
| `ACQUIRING`     | no      | no              | startup phase: open and migrate       |
| `RECOVERING`    | limited | no              | startup phase: integrity and recovery |
| `READY`         | yes     | yes, if healthy | normal operation                      |
| `QUIESCING`     | yes     | settlement only | new work refused                      |
| `STOPPING`      | no      | settlement only | draining and closing                  |
| `STOPPED`       | no      | no              | terminal                              |

| Health     | New work | Reads   | Settlement | Reacquisition  |
| :--------- | :------- | :------ | :--------- | :------------- |
| `HEALTHY`  | yes      | yes     | yes        | not applicable |
| `DEGRADED` | no       | limited | yes        | operator-only  |

A status response reports both values, plus the number of outstanding dispatches. No single
`state = DEGRADED` flag is sufficient.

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

### Degradation and reacquisition

Ownership loss sets health to `DEGRADED` immediately and stops new writes, regardless of the
current lifecycle. A heartbeat that loses the lease is the same event as a write that discovers
it: either one degrades the coordinator. There is no automatic restart.

Reads stay available: an operator must be able to inspect an intent before deciding to recover.
**Settlement stays available too.** The caller that had a mutation in flight when the lease was
lost can still reach `commitDispatchedIntent` and `markUnknownOutcome`, for the same reason
quiescence permits them: an unknown outcome cannot be made safe by refusing to record it, and a
dispatch that cannot be settled cannot be reclaimed.

`DEGRADED` and `QUIESCING` therefore have the same rule for ledger operations: refuse new work,
finish old work. Their _causes_ differ, and so does what the operator may do next. Quiescence
can be resumed; degradation requires reacquisition and recovery.

A quiescence in flight during degradation **completes before reacquisition begins**. The
operator sees `E_DAEMON_DISPATCHES_OUTSTANDING` until the in-flight work settles, which is the
same refusal quiescence itself gives. Reacquiring over an unsettled quiescence would promote
the very dispatches the operator is still trying to finish.

Reacquisition is an explicit operator action, never a timer:

```text
DEGRADED → ACQUIRING → RECOVERING → READY + HEALTHY
```

It closes the old store, opens a new one, verifies integrity, and recovers once. Recovery is
required and cannot be skipped: a lease that was lost mid-dispatch means the ledger may hold
records that need promoting, and reacquiring without a sweep would write over live work.

A failed reacquisition leaves health `DEGRADED` and restores the previous lifecycle. It never
reports `READY`, and it never retries automatically.

## Startup ordering

The ordering is a single function with seven numbered steps, not a pipeline of independent
components. It is one `openLedgerStore` call followed by the daemon's own sequence; "acquire,
then migrate" was the abbreviated version and is wrong as written, because migrations are part
of that call and follow acquisition inside it.

1. validate configuration and paths;
2. `openLedgerStore` — inside it: supported-version check → connection pragmas → journal mode →
   ownership-history check → compatibility migration → bootstrap and acquisition → remaining
   migrations → final acquisition;
3. verify integrity;
4. run recovery once;
5. bind listeners;
6. start heartbeat;
7. mark `READY`.

`RECOVERING` above is the startup phase during steps 3–4, not a separate lifecycle state.

A failure at any step means: never ready, never bound, close what was opened, and release only
the lease this process actually owns. Retention never runs at startup.

Steps 5–6 are deliberately ordered this way: a listener accepting a connection before the
heartbeat runs would let a caller in while the lease was unrenewed and about to expire, and an
unready daemon would accept work it could not finish. Heartbeat starts after binding so that a
listener that cannot bind never leaves a lease being renewed on behalf of a daemon that never
accepted a request.

The heartbeat timer lives in the daemon, not in the ledger. A ledger timer would keep the
process alive, would have to be cancelled, and would fire during a sweep that should be fencing
itself. The daemon owns the cadence; the ledger owns the fence.

In E2 there are no listeners yet: step 5 is an explicit no-op, and `READY` follows the start of
the heartbeat. The step remains in the contract so E3 cannot bind a listener earlier in the
sequence without changing the contract deliberately.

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
`describe`, plus lifecycle operations: `quiesce`, `resume`, `reacquire`, `shutdown`, and
`status`.

An operator operation attempted on the agent listener returns
`E_DAEMON_OPERATION_NOT_FOUND` and changes nothing.

## Admission matrix

The matrix is normative. If prose and this table disagree, this table wins - prose explains,
the table admits.

| Operation                      | READY + HEALTHY | QUIESCING + HEALTHY | DEGRADED, any active lifecycle    | STOPPING, any health | Notes                       |
| :----------------------------- | :-------------- | :------------------ | :-------------------------------- | :------------------- | :-------------------------- |
| `prepareIntent`                | yes             | no                  | no                                | no                   | new work                    |
| `recordDispatchStart`          | yes             | no                  | no                                | no                   | starts an outstanding entry |
| `commitDispatchedIntent`       | yes             | yes                 | yes                               | yes                  | settlement                  |
| `markUnknownOutcome`           | yes             | yes                 | yes                               | yes                  | settlement                  |
| `markFailedSafe`               | yes             | no                  | no                                | no                   | not an outstanding dispatch |
| `getIntent`, `listClaims`      | yes             | yes                 | yes                               | no                   | reads stay available        |
| `inspectIntegrity`, `describe` | yes             | yes                 | yes                               | no                   | operator reads              |
| `evaluateIntentCollision`      | yes             | no                  | no                                | no                   | depends on new work         |
| `recordInconclusiveProbe`      | yes             | no                  | no                                | no                   | probe of new work           |
| `reconcileCommit`              | yes             | no                  | no                                | no                   | reconciliation is new work  |
| `reconcileAbsent`              | yes             | no                  | no                                | no                   | reconciliation is new work  |
| `applyTargetEvidence`          | yes             | no                  | no                                | no                   | evidence for new work       |
| `requestHumanResolution`       | yes             | no                  | no                                | no                   | operator new work           |
| `resolveHuman`                 | yes             | no                  | no                                | no                   | operator new work           |
| `registerRetryAuthorization`   | yes             | no                  | no                                | no                   | operator new work           |
| `createSupersedingIntent`      | yes             | no                  | no                                | no                   | operator new work           |
| `runRetention`                 | yes             | no                  | no                                | no                   | maintenance                 |
| `runRecovery`                  | no              | after drain         | through `reacquire` only          | no                   | never while `READY`         |
| `quiesce`                      | yes             | no-op               | no-op only if already `QUIESCING` | no                   | idempotent                  |
| `resume`                       | yes             | yes                 | no                                | no                   | no recovery performed       |
| `shutdown`                     | yes             | yes                 | yes                               | no-op                | drains, then closes         |
| `reacquire`                    | no              | no                  | after settle                      | no                   | explicit operator action    |
| `status`                       | yes             | yes                 | yes                               | yes                  | never refuses a status read |
| `heartbeat`                    | timer           | timer               | stopped                           | stopped              | daemon-owned cadence        |

Three deliberate asymmetries:

1. **`runRecovery` is refused in `READY`.** Recovery promotes live work to `UNKNOWN_OUTCOME`,
   so running it during normal operation is indistinguishable from a crash. It is admitted only
   after a drain, which is the proof that nothing is in flight.
2. **Settlement is admitted in `STOPPING` but reads are not.** A dispatch that can still be
   recorded must be recordable right up to close, while a read that arrives after stopping is
   simply refused. Otherwise a stopped caller could never learn whether its work landed.
3. **`quiesce` is idempotent but `reacquire` is not.** Asking twice to quiesce is a no-op;
   asking twice to reacquire would start a second attempt while the first is in flight.

The settlement rows are further restricted by identity, not just by operation name:
`commitDispatchedIntent` and `markUnknownOutcome` are admitted while draining or degraded only
for an `(intentId, recordVersion)` currently in the outstanding set. A settlement for anything
else is refused with `E_DAEMON_NOT_READY`. Calling an allowed operation for unrelated work is
still new work.

`status` is the exception to the lifecycle table: it is available in every lifecycle and health
combination, including `STOPPED`, and returns lifecycle, health, and outstanding count without
touching the store after close.

## What the coordinator must not do

Beyond the admission rules, some things are out of reach regardless of state:

- no dispatch of a mutation on a caller's behalf - the caller performs the mutation;
- no automatic retry of any failed operation, including acquisition;
- no settlement of a dispatch the coordinator has not recorded;
- no `runRecovery` outside startup or a completed drain;
- no credential, path, SQL, or engine text in an error envelope;
- no swallowing of a storage error into a success result.

A coordinator that finds it convenient to do any of these is the wrong shape, and the right
response is to change the coordinator, not to relax the boundary.

## Startup and shutdown errors

Startup has one failure path. If any step fails:

- the coordinator never becomes `READY`;
- no listener is bound;
- no heartbeat is started;
- anything opened is closed;
- only the lease this process actually owns is released;
- the error is returned to the caller rather than logged and swallowed.

A failed startup does not retry by itself. A caller that retries is a caller that has decided
why it failed and decided it is safe to try again.

Shutdown has the same shape. A `shutdown` that times out with outstanding work returns
`E_DAEMON_DISPATCHES_OUTSTANDING` and stays in its draining state. It does not close on the
assumption that outstanding work did not happen, because the outstanding work is the whole
reason to shut down carefully.

## Limits on the daemon's own claims

The daemon is not the ledger's only client, but it is the only client that owns the process
registry. A caller that bypasses the coordinator and opens the ledger directly is a second
owner by the ledger's rules, and the coordinator's admission rules cannot help it. This is
why ownership lives at the storage boundary rather than at the listener: a coordinator that
only fenced at its own boundary would leave the reachable path that produced D-7 open.

The daemon does not promise:

- exactly-once IPC delivery;
- durable request journaling;
- automatic recovery from a wedged upstream;
- that a stalled owner will be displaced on schedule;
- that a privileged local attacker cannot edit the database directly.

Each of those is a separate phase, a separate threat model, or explicitly out of scope. The
daemon's contract is the narrow one: it owns a ledger, it knows what is outstanding, and it
never confuses "I have not heard back" with "it did not happen".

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

## Outstanding dispatches

An **outstanding dispatch** is an intent for which the daemon has recorded a dispatch start
and for which it has not yet recorded a settlement. It is keyed by `(intentId, recordVersion)`,
never by intent alone: a superseding intent may reuse the identifier's history, and two
generations of one intent cannot both be outstanding.

Recording a dispatch start creates an entry. `commitDispatchedIntent` and `markUnknownOutcome`
remove it, on success only. A failed or ambiguous settlement leaves the entry in place: the
dispatch is still outstanding, and a later quiescence must still wait for it.

The count is derived from these entries rather than maintained as a counter. A counter drifts
when an operation fails partway; a set of outstanding records cannot drift below the work
actually in flight.

The set is coordinator-local, not a second durable dispatch journal. It starts empty on process
startup, and startup recovery promotes unfinished ledger records instead of pretending the old
coordinator's in-memory set survived. This version deliberately makes no exactly-once IPC claim.

Quiescence waits for this set to empty. `shutdown` waits for it to empty. Reacquisition waits
for it to empty. `DEGRADED` does not empty it: the caller that lost the lease still owes a
settlement, and the coordinator's job is to let them finish, not to declare the work settled on
their behalf.

## What "never automatically restart" means

`DEGRADED → HEALTHY` never happens without an explicit operator request. In particular:

- a heartbeat that fails does not retry until it succeeds;
- a lease that is available again is not silently reclaimed;
- no new intent is prepared or dispatched while degraded.

A coordinator may settle outstanding work while degraded. That is not a restart: it is
finishing what was already in flight, which is the only safe way to stop.

## What quiescence does not do

Quiescence does not:

- cancel any SQLite operation already running;
- roll back a write on the assumption that it did not happen;
- promote a record to `FAILED_SAFE`;
- authorize a retry;
- change any intent's state on its own.

Quiescence changes what the coordinator _admits_, not what the ledger _records_. If it fails,
nothing has changed except that the caller has been told why.
