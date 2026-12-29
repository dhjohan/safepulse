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

READY → QUIESCING → READY            (explicit resume; no recovery performed)
QUIESCING admits runRecovery once drained

READY     → STOPPING → STOPPED       (shutdown; drains first)
QUIESCING → STOPPING → STOPPED       (same drain, entered from a drain)

CREATED     → STOPPING → STOPPED     (close; nothing opened yet)
any active  → STOPPING → STOPPED     (close; cancels an attempt in flight)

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

### Attempt identity and resource completion

Every startup or reacquisition attempt has a coordinator-local monotonic id. Open, recovery,
listener, and heartbeat effects and their completions carry that id. Operator recovery uses a
separate recovery id from the same sequence. An event from an old attempt cannot advance a
replacement attempt.

The store is modeled as `NONE`, `OPENING`, `OPEN`, or `CLOSING`; listeners and heartbeat have
explicit pending and live states. Admission considers these resource states and whether recovery
or cleanup is already in flight, rather than treating `startup = IDLE` as sufficient evidence
that another operation is safe.

A late success creates a cleanup obligation. A late `open-succeeded` emits `close-store` for its
own attempt id; a late `listeners-bound` is unbound; a late `heartbeat-started` is stopped. Stale
failures and stale close completions are inert. An `open-failed`, `listeners-bind-failed`, or
`heartbeat-start-failed` completion is definitive for that resource; a timeout while open is
still possible is not a definitive `open-failed`.

Stopping the heartbeat is likewise completion-based: the resource enters `STOPPING` when the
stop is issued and `STOPPED` only on its correlated `heartbeat-stopped` completion. Listener
and store cleanup waits for that terminal state. A `heartbeat-stop-failed` completion leaves the
coordinator in `STOPPING`; only an explicit later `close` retries the stop (the same discipline
as `store-close-failed`). Listener unbind is completion-based in the same shape: a
`listeners-unbind-failed` completion keeps the listener `UNBINDING`, leaves cleanup pending, and
never publishes `STOPPED` over a still-bound listener; the failed unbind is retried like a failed
store close - any explicit cleanup that reaches resource teardown re-emits it - and only a
correlated `listeners-unbound` completion clears the obligation. The Node adapter linearizes
admitted operations and completions in one FIFO order (ADR 0009), so a store call and its
outstanding-set bookkeeping cannot be overtaken by a later-arriving quiesce or recovery.

`READY + HEALTHY` requires an open store, bound listeners, a running heartbeat, and no active
attempt. A failed attempt sets `DEGRADED`, cleans up every resource it created, and only then
restores its origin lifecycle. `STOPPED` is absorbing in every field and emits no effects.

| Lifecycle/phase | Reads | Mutations       | Notes                                 |
| :-------------- | :---- | :-------------- | :------------------------------------ |
| `CREATED`       | no    | no              | before ownership                      |
| `ACQUIRING`     | no    | no              | startup phase: open and migrate       |
| `RECOVERING`    | no    | no              | startup phase: integrity and recovery |
| `READY`         | yes   | yes, if healthy | normal operation                      |
| `QUIESCING`     | yes   | settlement only | new work refused                      |
| `STOPPING`      | no    | settlement only | draining and closing                  |
| `STOPPED`       | no    | no              | terminal                              |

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

Recovery reports _which_ intents it promoted. The coordinator matches those ids against its
identity-bearing outstanding entries and emits one `settle-recovered-intent` effect per match.
Each matching `recovered-intent-settled` removes exactly that `intentId`; the count never moves
wholesale. An id the set cannot match is preserved as divergence, and later recovery does not
overwrite earlier divergence.

Out-of-band recovery begins with a correlated `recovery-requested` while `QUIESCING`, healthy,
fully drained, and with no other recovery or resource cleanup in flight. Only the completion
for that recovery id is accepted. It records evidence without changing the lifecycle, and a
stale completion cannot replace newer evidence.

The caller's result reports the **actual ledger operation**. If the store recovery commits but
`resume`, `shutdown`, or `close` removes the coordinator's local recovery record before its
completion event is applied, the completion is stale for lifecycle purposes while the report
still describes a recovery that really happened. Cancellation does not retroactively turn a
committed recovery into a failure, and no cancellation error is synthesized. A genuine ledger
failure is returned unchanged.

### Degradation and reacquisition

Ownership loss sets health to `DEGRADED` immediately and stops new writes, regardless of the
current lifecycle. A heartbeat that loses the lease is the same event as a write that discovers
it: either one degrades the coordinator. There is no automatic restart.

Reads stay available: an operator must be able to inspect an intent before deciding to
recover. This remains true while the lease-loss heartbeat stop is pending or has failed: the
store is still open, so reads and admitted settlement do not wait for timer teardown. A failed
stop leaves teardown pending and health `DEGRADED`; it does not revoke admission. The fence,
not the coordinator's admission check, answers the settlement.

**Settlement is admitted by the coordinator and refused by the fence.** The coordinator still
admits `commitDispatchedIntent` and `markUnknownOutcome` for a recorded outstanding dispatch,
and passes the caller's outcome through unchanged - it is never translated into success, into
`FAILED_SAFE`, or into a retry authorisation. It does not, however, grant write access the
store no longer grants. A lost fence fails the settlement with `E_LEDGER_OWNERSHIP_LOST`, which
is the correct and only safe answer: writing to a database another process now owns is the
exact fencing violation the ownership model exists to prevent. A daemon that promised settlement
while degraded would have to weaken that fence to keep its word.

The honest chain for a dispatch that was in flight when the lease was lost:

1. the caller attempts settlement, either before or after the loss is discovered;
2. the store refuses with `E_LEDGER_OWNERSHIP_LOST`, and the outstanding entry survives;
3. an operator reacquires, integrity is verified, and recovery promotes the record from
   `DISPATCHED` to `UNKNOWN_OUTCOME`;
4. `COMMITTED` is then no longer a legal transition - `UNKNOWN_OUTCOME` admits only
   `RECONCILED_COMMIT`, `RECONCILED_ABSENT`, and `NEEDS_HUMAN_RESOLUTION` - so the caller's
   path is reconciliation or explicit human resolution, never a retry.

`E_LEDGER_OWNERSHIP_LOST` passes through unchanged. It is never remapped to
`E_DAEMON_OUTCOME_UNKNOWN` or `E_DAEMON_NOT_READY`: those codes describe different faults and
would send an operator to a different remediation.

`DEGRADED` therefore differs from `QUIESCING` in a way that matters. In quiescence the fence
still admits settlement, so draining can actually finish. In degradation the fence does not, so
the outstanding entry cannot settle until reacquisition and recovery complete - and even then
it settles as reconciliation, not as a commit. `QUIESCING` is drainable; `DEGRADED` is not.
That is not a relaxation of the caller's obligations: an unsettled dispatch stays outstanding,
and the coordinator never declares it finished on the caller's behalf.

Reacquisition is **not gated on a drain**, and that is a correction rather than a relaxation.
A degraded coordinator's fence is revoked, so no settlement can succeed and no drain can ever
complete: gating reacquisition on a drain left the operator with neither, a permanent wedge
whose only exit was abandoning the coordinator.

The outstanding dispatches are resolved by the reacquisition's own recovery, which promotes
them to `UNKNOWN_OUTCOME`. The operator is shown the outstanding count before the action, so
that promotion is a consent they give rather than something that happens underneath them.

Reacquisition is an explicit operator action, never a timer:

```text
DEGRADED → ACQUIRING → RECOVERING → READY + HEALTHY
```

It unbinds the old listeners and closes the old store before opening a replacement, then
verifies integrity and recovers once. If close is requested during that cleanup, no replacement
is opened. Recovery is required and cannot be skipped: a lease that was lost mid-dispatch means
the ledger may hold records that need promoting, and reacquiring without a sweep would write
over live work.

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

A failure at any step means: never ready, no listener left bound, no heartbeat left running,
close what was opened, and release only the lease this process actually owns. Retention never
runs at startup. Cleanup is model-enforced through explicit resource states and correlated
completions, not left as a wrapper convention. The attempt remains present until cleanup has
finished, so a caller cannot race it with a replacement attempt.

A definitive open failure before a store exists emits no close. A failure after acquisition
closes that store. A close requested while open is pending waits for the definitive failure or
late success; the late success is closed by its own attempt id. Listener-bind and heartbeat-start
failures likewise clear their pending resource before the rest of cleanup proceeds.

Health is proven by `open-succeeded`, because that is the event meaning bootstrap acquired the
lease. A lease lost during any attempt phase fails and cleans up the attempt. `READY` is never
published over a lost lease or over a store that has already closed.

Steps 5–6 are deliberately ordered this way: a listener accepting a connection before the
heartbeat runs would let a caller in while the lease was unrenewed and about to expire, and an
unready daemon would accept work it could not finish. Heartbeat starts after binding so that a
listener that cannot bind never leaves a lease being renewed on behalf of a daemon that never
accepted a request.

The heartbeat timer lives in the daemon, not in the ledger. A ledger timer would keep the
process alive, would have to be cancelled, and would fire during a sweep that should be fencing
itself. The daemon owns the cadence; the ledger owns the fence.

E3.3 wires the transport into this step. A coordinator created with an IPC configuration
binds real listeners as the `bind-listeners` effect - after recovery, before the heartbeat -
and unbinds them as the model directs, including the late-bind obligation. Credentials are
loaded and validated before the coordinator or database is created; the factory itself stays
synchronous. Each attempt binds its own listener set because a closed set cannot be
re-listened, and reacquisition unbinds the old set before the replacement opens. A failed
unbind is completion-based like the store and heartbeat (see resource completion above):
`STOPPED` is never published over a listener whose unbind failed, and only an explicit later
close retries it.

E3.4 makes the bound listeners answer. One dispatcher is created per coordinator and shared
by every listener set, including the set bound after a reacquisition, so the unresolved-mutation
budget is coordinator-wide rather than per listener. The dispatcher routes each validated
request to exactly one facade method and adds no second execution queue: the coordinator's
FIFO remains the only ordering and admission point, and a mutation admitted by the dispatcher
is admitted to that FIFO as an ordinary facade call. Before invocation, a mutation reserves
one of the 128 unresolved-mutation slots (the executing mutation included); the slot is held
until the facade operation actually settles - a client timeout, a server operation deadline, a
disconnect, or a listener close does not release it - and released exactly once. Safe reads
consume no slot. When the budget is exhausted the request is refused before invocation with
`E_DAEMON_OVERLOADED` carrying `details: { "retryable": "false" }` and no agent actions; an
overload refusal never authorizes a retry. If an operation is still pending when the
maximum-operation-duration deadline (5 minutes) expires, the server answers `UNKNOWN` with
`E_DAEMON_OUTCOME_UNKNOWN`; the operation is not cancelled, no slot is released, no second
response is ever written for the request, and the late settlement only frees the slot.
Parser-produced `E_DAEMON_PROTOCOL` failures are session failures: one bounded frame, the
connection latches closed, and no later request on that connection is dispatched. Ordinary
refusals (overload, admission, ledger conflicts) are per-request responses and never close a
session. Without an IPC configuration, step 5 remains the explicit no-op it was through E2.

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

- Windows: named pipes `\\.\pipe\safepulse-<instance>-agent` and
  `\\.\pipe\safepulse-<instance>-operator`.
- POSIX: Unix domain sockets named `safepulse-<instance>-agent.sock` and
  `safepulse-<instance>-operator.sock` in an owner-only runtime directory outside the repository.
- `<instance>` is 1–48 characters matching `[A-Za-z0-9][A-Za-z0-9_-]*`. It is an endpoint
  selector only; it carries no authority.
- No TCP.
- Agent and operator credentials are separate files outside the repository, each containing
  the 43-character canonical credential text with at most one trailing newline. POSIX
  credential files must grant nothing to group or other users (mode `0600`); on Windows the
  file ACL is the deployer's responsibility. A deployment that provisions no operator
  credential gets no operator listener — never an unauthenticated one. Credential files are
  loaded and validated before the coordinator or database is created.
- The POSIX runtime directory is created with mode `0700` when absent and refused when it is
  a symlink, not a directory, accessible to group or other users, or the repository root
  itself (equal to the current working directory). Socket paths over 100 UTF-8 bytes are
  refused before binding.
- A pre-existing POSIX socket file is probed before binding, and only after ledger ownership
  has been acquired by the embedding process. Only a conclusive refused-connection probe
  licenses removing it; timeouts, authentication failures, malformed responses, and every
  other inconclusive result fail closed and remove nothing. The probe captures the socket
  file's device/inode identity before it connects, and a stale result licenses removal only
  against that exact identity: a file that replaced the path between probe and removal fails
  the identity check and is left as found. On shutdown only the socket file whose
  device/inode identity this process bound is removed; a replaced file is left alone.
- Listener teardown never reports unconfirmed success: if a stash, restore, or removal
  step during `close()` fails, `close()` returns a bounded failure, the set stays
  retryable, and a later `close()` redoes only the unconfirmed steps - a stashed
  replacement file is retried back to its path rather than lost. Concurrent `close()`
  calls share one attempt. A failed bind rollback that cannot confirm endpoint cleanup
  keeps the original bind failure and marks it `rollbackCleanup: "incomplete"`; no
  endpoint path or credential appears in either error.

### Handshake

The first frame on a connection is exactly
`{ "v": 1, "credential": "<43 chars>" }`. The credential text is the canonical unpadded
base64url encoding of exactly 32 bytes. The server compares the decoded bytes in constant
time and closes with `E_DAEMON_UNAUTHORIZED` on failure. A malformed handshake shape is
`E_DAEMON_PROTOCOL`; a well-formed but wrong credential is authentication failure, not a
second handshake.

Subsequent frames omit the credential. A later `credential` or `role` field is an unknown
field and is rejected as malformed. No request frame carries authority. Handshake failure is
reported as one bounded failure frame with `id: "handshake"` carrying
`E_DAEMON_UNAUTHORIZED` (wrong credential) or `E_DAEMON_PROTOCOL` (malformed handshake),
after which the server closes the connection.

`handshake` is a reserved request id: it names the server's own bounded handshake-failure
frames and is therefore not a legal request correlation id. A request frame whose `id` is
`handshake` is malformed (`E_DAEMON_PROTOCOL`, field `id`) on both sides — the client refuses
to send it, and the server parser rejects it, taking the same latched session-failure path as
any other malformed frame. The response decoder accepts the reserved id only in the server's
bounded failure shape; a success or UNKNOWN-outcome envelope carrying it is malformed. The
client consumes the server's `id: "handshake"` frame as a handshake control frame and never
correlates it to a request.

Any session failure latches the connection: once a protocol or authentication failure has
written its single bounded failure frame, the session decodes no further frames and starts
no new handler invocation, even for requests already decoded and queued when the failure
occurred. This covers protocol failures detected by the transport (framing, handshake) and
parser-produced `E_DAEMON_PROTOCOL` failures reported by the dispatcher: both take the same
latched path, and in both cases the one bounded frame is the only frame the connection ever
receives for that failure. Ordinary refusals are not session failures and never close the
session. Operations already running are not cancelled; their responses may be lost with
the closed connection, which clients treat as unknown outcome.

On the client, a fatal data error — a framing or response-parse failure, or a handshake
rejection frame — terminates the connection synchronously: `closed` becomes true before the
socket's close event is observed, and pending calls settle with that specific failure. Any
later `call()` resolves as `E_DAEMON_OUTCOME_UNKNOWN`, or as the latched handshake failure
after a handshake rejection; a closed client never writes another request.

An unauthenticated connection that does not complete its handshake within the contract's
handshake timeout - 10 seconds by default, configurable per listener set and rejected as
invalid configuration outside the positive-safe-integer range - is failed with the same
bounded `id: "handshake"` failure frame carrying `E_DAEMON_PROTOCOL`, then closed. Idle
connections therefore cannot occupy connection slots indefinitely. The deadline is cleared
once the handshake is authenticated and by any session failure.

Writing a session-failure frame and closing the socket is bounded by
`DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS` (5 seconds by default). If the socket has not drained
or closed when that bound expires, the server unparks any drain waiters and destroys the
socket, so a stalled or half-open peer cannot pin a connection slot or an in-flight frame
slot. The flush bound applies to every session failure - handshake, framing, protocol, and
handler-requested `failSession` alike.

Ordinary response writes carry the same bound under `DAEMON_IPC_RESPONSE_FLUSH_TIMEOUT_MS`
(5 seconds by default, configurable per listener set): a backpressured write parks the
writer for at most that long, after which the server unparks every drain waiter and
destroys the socket. A half-open peer that never reads and never closes therefore cannot
pin an in-flight frame slot through the normal response path either. A session that is
already closing owns its teardown through the failure flush bound alone, so a failure frame
never carries a second response bound.

The listener, not the request, determines authority.

### Framing

One JSON object per line, terminated by LF or CRLF. The 256 KiB request limit counts the
UTF-8 bytes of the JSON value before the terminator. Empty lines and duplicate JSON keys are
malformed, even if a permissive parser would collapse duplicates. Buffering is bounded by
the same byte limit: a peer that never sends a newline is refused as soon as its pending
line proves it must exceed the limit. Frames may be pipelined; responses correlate by `id`
and may complete out of order. The server enforces its 16 unanswered frames per connection
as a hard budget at decode time: a chunk is accepted only up to the remaining capacity, and
excess complete frames wait in the decoder's remainder instead of joining the queue,
draining as in-flight work completes. No frame is dropped or failed merely for arriving in
a burst; a peer is paused while it holds a backlog of complete frames, and the retained
backlog is byte-capped (1 MiB), so a flood faster than the consumer drains fails closed
rather than growing decoder memory. Request IDs correlate only and do not deduplicate work.
The v1 client decodes responses under the same 256 KiB bound.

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
  "error": {
    "code": "E_DAEMON_OUTCOME_UNKNOWN",
    "message": "the operation outcome is unknown; establish the actual state with a read before retrying",
    "details": {},
    "agentActions": []
  }
}
```

### Limits

| Limit                        | Value                                  |
| :--------------------------- | :------------------------------------- |
| Request size                 | 256 KiB, excluding the line terminator |
| Connections per listener     | 16                                     |
| Unresolved mutations, global | 128, including the executing mutation  |
| Default response timeout     | 30 s                                   |
| Maximum operation duration   | 5 min                                  |

Unknown fields are rejected before a facade is invoked. Unknown operations, cross-role
operations, and host-only `start`/`close` return `E_DAEMON_OPERATION_NOT_FOUND` and change
nothing. Overload classification is fixed by operation: `getIntent`, `listClaims`, `status`,
`evaluateIntentCollision`, `inspectIntegrity`, and `describe` are safe reads; every other
callable IPC operation, including `heartbeat` and lifecycle controls, is a mutation for queue
accounting. A mutation refused because the unresolved-mutation budget is exhausted is
refused before invocation with `E_DAEMON_OVERLOADED` and `retryable: "false"`; it never
authorizes a retry. Safe reads are never refused for want of a mutation slot. Every mutation
is admitted to the coordinator's single FIFO in dispatch order, and only its settlement
releases its slot, whenever that happens.

### Timeouts and retries

When the server has been waiting on an operation for the maximum operation duration (5
minutes), it answers `outcome: "UNKNOWN"` with `E_DAEMON_OUTCOME_UNKNOWN`; the operation is
not cancelled, no unresolved-mutation slot is released, and a late settlement writes no
second response. A timeout means the outcome is unknown:

- the operation is not cancelled;
- nothing is rolled back by assumption;
- the intent is not moved to `FAILED_SAFE`;
- retry is not authorized;
- "no response" is never read as "did not happen".

Callers establish state with `getIntent`, `listClaims`, `inspectIntegrity`, or
read-only reconciliation. Request identifiers are correlation-only; this version makes
no exactly-once claim.

On one IPC connection a correlation ID is single-use: once it has settled - answered,
timed out, or failed to write - the client refuses to reuse it, and a response carrying
an already-settled ID is ignored rather than matched to a newer call. Without that rule a
late response for a timed-out mutation could resolve a different operation that recycled
the same ID, reporting one operation's outcome as another's. IDs may be reused across
connections; the guarantee is per connection lifetime. To bound memory on long-lived
connections the client retains at most the 4096 most recently settled IDs; reusing an ID
that has aged out of that window is not rejected. Callers that need anti-replay beyond
the window must mint monotonically increasing IDs (a counter or a UUID per call).

## Operation surfaces

In E2 these surfaces are the two in-process facades of ADR 0007 as amended by ADR 0008:
`AgentCoordinator` and `OperatorCoordinator`. E3 maps agent-listener frames onto the agent
facade and operator-listener frames onto the operator facade; the facade split below is the
authority model either way, and no request ever carries a role.

### Agent facade (E3: agent listener)

`prepareIntent`, `recordDispatchStart`, `commitDispatchedIntent`, `markFailedSafe`,
`markUnknownOutcome`, `recordInconclusiveProbe`, `reconcileCommit`, `reconcileAbsent`,
`applyTargetEvidence`, `evaluateIntentCollision`, plus the shared safe reads below.

### Operator facade (E3: operator listener)

`requestHumanResolution`, `resolveHuman`, `registerRetryAuthorization`,
`createSupersedingIntent`, `runRecovery`, `runRetention`, `inspectIntegrity`, `describe`,
plus the lifecycle operations `quiesce`, `resume`, `reacquire`, and `shutdown`.

### Both facades

`getIntent`, `listClaims`, `status`, and `heartbeat`. `getIntent`, `listClaims`, and `status`
stay available while degraded so an operator can inspect an intent before deciding to
reacquire; `status` never refuses. `heartbeat` renews an already-healthy lease — it is not a
read, cannot reacquire ownership, and is refused while DEGRADED (the admission matrix governs).

### Host only

`start()` and `close()` exist only on the coordinator returned by `createCoordinator`. They
are on neither facade and on neither listener: whoever embeds or launches the daemon owns
startup and teardown.

The ledger's `describeMember` is deliberately not a daemon operation. It mints worker-isolate
member connections for the owning process; exposing it would widen the ownership topology the
daemon exists to keep singular.

An operator operation attempted on the agent listener returns
`E_DAEMON_OPERATION_NOT_FOUND` and changes nothing.

Argument encoding is operation-specific and strict at every nesting level:
`recordDispatchStart` carries its request fields plus `requestId`; `listClaims` carries
`{ "intentId": "..." }`; `runRecovery` requires `recoveredAt`; and `quiesce`/`shutdown` carry
either `{}` or `{ "timeoutMs": <positive safe integer> }`. Nested intent, evidence,
resolution, and retry-authorization objects use the same validation as the in-process
contract. E3.2 adds the Node transport primitives (framing, credential files, endpoint
binding, connection sessions, client). E3.4 adds the coordinator-scoped dispatcher: validated
frames are routed to the facade selected by the listener's role, and no other dispatch path
exists.

## Admission matrix

The matrix is normative. If prose and this table disagree, this table wins - prose explains,
the table admits.

| Operation                      | READY + HEALTHY | QUIESCING + HEALTHY | DEGRADED, any active lifecycle | STOPPING, any health | Notes                                          |
| :----------------------------- | :-------------- | :------------------ | :----------------------------- | :------------------- | :--------------------------------------------- |
| `prepareIntent`                | yes             | no                  | no                             | no                   | new work                                       |
| `recordDispatchStart`          | yes             | no                  | no                             | no                   | starts an outstanding entry                    |
| `commitDispatchedIntent`       | yes             | yes                 | admitted, fence refuses*       | yes                  | settlement; see degradation note               |
| `markUnknownOutcome`           | yes             | yes                 | admitted, fence refuses*       | yes                  | settlement; see degradation note               |
| `markFailedSafe`               | yes             | no                  | no                             | no                   | not an outstanding dispatch                    |
| `getIntent`, `listClaims`      | yes             | yes                 | yes                            | no                   | reads stay available                           |
| `inspectIntegrity`, `describe` | yes             | yes                 | yes                            | no                   | operator reads                                 |
| `evaluateIntentCollision`      | yes             | no                  | no                             | no                   | depends on new work                            |
| `recordInconclusiveProbe`      | yes             | no                  | no                             | no                   | probe of new work                              |
| `reconcileCommit`              | yes             | no                  | no                             | no                   | reconciliation is new work                     |
| `reconcileAbsent`              | yes             | no                  | no                             | no                   | reconciliation is new work                     |
| `applyTargetEvidence`          | yes             | no                  | no                             | no                   | evidence for new work                          |
| `requestHumanResolution`       | yes             | no                  | no                             | no                   | operator new work                              |
| `resolveHuman`                 | yes             | no                  | no                             | no                   | operator new work                              |
| `registerRetryAuthorization`   | yes             | no                  | no                             | no                   | operator new work                              |
| `createSupersedingIntent`      | yes             | no                  | no                             | no                   | operator new work                              |
| `runRetention`                 | yes             | no                  | no                             | no                   | maintenance                                    |
| `runRecovery`                  | no              | after drain         | through `reacquire` only       | no                   | never while `READY`                            |
| `quiesce`                      | yes             | no-op               | yes                            | no                   | idempotent                                     |
| `resume`                       | yes             | yes                 | no                             | no                   | no recovery performed                          |
| `shutdown`                     | yes             | yes                 | yes                            | no                   | enters `STOPPING`; drains, then closes         |
| `close`                        | yes             | yes                 | yes                            | no-op                | teardown; always available                     |
| `reacquire`                    | no              | no                  | yes, count surfaced            | no                   | explicit operator action; not gated on a drain |
| `status`                       | yes             | yes                 | yes                            | yes                  | never refuses a status read                    |
| `heartbeat`                    | timer           | timer               | stopped                        | stopped              | daemon-owned cadence                           |

**`*` In `DEGRADED` the coordinator admits settlement and the ledger then refuses it.** This is
the deliberate shape, not a contradiction: the coordinator does not own the lease, so it cannot
promise a write it does not have. `E_LEDGER_OWNERSHIP_LOST` passes through unchanged. See
[Degradation and reacquisition](#degradation-and-reacquisition) for the full chain. `STOPPING` is
the opposite case: the coordinator still holds the fence unless health is degraded, which is why
the two columns are separated.

Three deliberate asymmetries:

1. **`runRecovery` is refused in `READY`.** Recovery promotes live work to `UNKNOWN_OUTCOME`,
   so running it during normal operation is indistinguishable from a crash. It is admitted only
   after a drain, which is the proof that nothing is in flight.
2. **Settlement is admitted in `STOPPING` but reads are not.** A dispatch that can still be
   recorded must be recordable right up to close, while a read that arrives after stopping is
   simply refused. Otherwise a stopped caller could never learn whether its work landed.
3. **`quiesce` is idempotent but `reacquire` is not.** Asking twice to quiesce is a no-op;
   asking twice to reacquire would start a second attempt while the first is in flight.
   Quiesce is admitted in `READY` (and is a no-op in `QUIESCING`) because it only ever stops
   new work; it is refused in `CREATED`, `STOPPING`, and `STOPPED`, where there is no live
   coordinator to quiesce.

The settlement rows are further restricted by identity, not just by operation name:
`commitDispatchedIntent` and `markUnknownOutcome` are admitted only for an `intentId`
currently in the outstanding set (`requestId` is correlation metadata and plays no part in
identity), and the settlement is checked against the
ledger's **current** state and version, never against a version remembered at dispatch time.
A settlement for anything else is refused with `E_DAEMON_SETTLEMENT_NOT_OUTSTANDING`. Calling an allowed
operation for unrelated work is still new work.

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
`E_DAEMON_DISPATCHES_OUTSTANDING` and stays in `STOPPING`. It does not close on the
assumption that outstanding work did not happen, because the outstanding work is the whole
reason to shut down carefully.

`close` is teardown, not shutdown, and it is available in every lifecycle and health. It is the
one operation allowed to interrupt a startup attempt. Cancellation waits for the attempt's
resources: an open still in flight is not falsely recorded as absent, and its late success is
closed by its own attempt id.

Close is completion-based. `STOPPING` reaches `STOPPED` only after the store, listeners, and
heartbeat are terminal. A repeated close while cleanup is pending emits no duplicate effects
and cannot skip the wait. `store-close-failed` leaves the coordinator `STOPPING`; only an
explicit later `close` retries that close. The same discipline applies to
`heartbeat-stop-failed`: the stop is retried only by an explicit later `close`, and neither
the store nor the listeners are torn down while heartbeat termination is uncertain. Closing a
coordinator with no live or pending resources reaches `STOPPED` directly. `STOPPED` is absorbing
in every field and emits no effects, so no reacquisition or late event can reopen it. A teardown
failure is always observed by the close or shutdown that is waiting on the failed resource, even
when the store has already closed and a later reacquisition attempt is current; a failure
recorded before an explicit `close` never satisfies that close before its own retry runs.

Every effect failure leaves a correlated model event. An unexpected throw from a dependency that
was expected to return a failure Result reaches the same failure path as the dedicated catch, so
an attempt or recovery never holds an outcome while the model waits forever. The adapter's
internal waits for startup, reacquisition, operator recovery, `close`, and the final-settlement
teardown are bounded (`operationWaitTimeoutMs`, 30 seconds by default, a positive safe integer);
expiry fails closed with `E_DAEMON_INVARIANT` and is never reported as success.

A repeated `shutdown` while `STOPPING` is refused with `E_DAEMON_NOT_READY`: the first shutdown
owns the drain, and a second call neither joins it nor reports its outcome.

The shutdown heartbeat stop is not store teardown. While the stop is pending, and the store is
still `OPEN`, settlement remains admitted for an outstanding `intentId`. A successful settlement
that leaves other dispatches outstanding returns its own ledger result immediately; only the
settlement that drains the final outstanding entry waits for the already-initiated shutdown
teardown, so a sequential client cannot deadlock waiting on work it has not issued yet.

Any transition that leaves a drain with work still outstanding — or that leaves `QUIESCING` at
all, because a `quiesce` may still be waiting on admitted store requests with zero outstanding
dispatches — emits `resolve-drain-abandoned`, and the pending drain resolves with
`E_DAEMON_DRAIN_ABANDONED` — never with `E_DAEMON_DISPATCHES_OUTSTANDING`, because after a
resume the coordinator is `READY` and is not expecting anything. This applies to `resume`,
`reacquire`, `shutdown`, and `close` alike. `quiesce` registers its drain waiter inside the same
admission turn and re-checks `lifecycle === 'QUIESCING'` and a drained request set before
reporting success, so an overtaken drain is never reported as a completed quiescence.

A shutdown requested while a startup attempt is in flight is **refused**; the attempt is not
abandoned and the coordinator does not drop into `STOPPING` mid-open. The attempt must finish
or fail first, and the caller retries then. This keeps the host unable to construct a
half-open `STOPPING` that skips its own cleanup.

## Required tests for this contract

E2 must establish, at minimum, the following. Each is written against the merged ledger, not
against an in-memory stand-in.

**Quiescence**

1. An outstanding dispatch does not block `QUIESCING → READY`; a missing one does.
2. `QUIESCING` admits `commitDispatchedIntent` and `markUnknownOutcome` for a recorded entry and
   refuses them for anything else, with `E_DAEMON_SETTLEMENT_NOT_OUTSTANDING`.
3. `markFailedSafe`, `recordDispatchStart`, and every other mutating operation is refused, with
   the ledger untouched.
4. Settlement of the last outstanding dispatch permits operator `runRecovery` while quiescing.
5. Quiescence against an intent that never had a dispatch start is refused with the same code.

**Degradation**

6. Losing the lease mid-quiescence yields `QUIESCING + DEGRADED`, not a state that forgets the
   outstanding work.
7. While degraded, settlement is attempted and fails with `E_LEDGER_OWNERSHIP_LOST`, which
   arrives unchanged - never as `E_DAEMON_OUTCOME_UNKNOWN` or `E_DAEMON_NOT_READY`. Reads and
   settlement remain admitted while the lease-loss heartbeat stop is pending or has failed.
8. The outstanding entry survives that failure and all retries.
9. After reacquisition, recovery promotes the pinned record to `UNKNOWN_OUTCOME`, and
   `commitDispatchedIntent` is refused with a state error - never silently accepted.
10. `quiesce` is admitted while degraded and stops new work; `resume` is not.

**Outstanding set**

11. Entries are keyed by `intentId` alone; `requestId` is correlation metadata and plays no
    part in identity — a duplicate `intentId` is refused, a repeated `requestId` is not.
12. Admission uses the ledger's current state, not a cached version: construct a case where
    recovery advances the version and prove settlement is still evaluated correctly.
13. The outstanding count survives partial failure - an ambiguous settlement leaves the entry in
    place and a later quiescence waits for it.

**Shutdown**

14. `shutdown` with outstanding work enters `STOPPING` and stops the heartbeat; settlement is
    still admitted, including while the stop is pending. Sequential settlement of two
    outstanding dispatches returns the first result without waiting for the second, and the
    final settlement still completes the shutdown.
15. `shutdown` timing out leaves the coordinator in `STOPPING` and changes nothing on disk.
16. `shutdown` with no outstanding work enters `STOPPING` directly.
17. `resume` and `runRecovery` are refused from `STOPPING`; `status` is admitted.
18. A `shutdown` requested while a startup attempt is in flight is refused with
    `E_DAEMON_ALREADY_RUNNING`; the attempt runs to completion or failure uninterrupted.
19. `STOPPED` is absorbing; no event reopens it.

**Attempt and resource races**

20. A failed reacquisition after `open-succeeded` restores its origin with `DEGRADED` health and
    no store, and refuses mutations and heartbeat until a later reacquisition succeeds.
21. Reacquisition from `STOPPED` is inert, including the complete sequence through
    `heartbeat-started`.
22. A repeated close before `store-closed` cannot reach `STOPPED` or emit a duplicate close.
23. Close while open is pending closes the late open before reaching `STOPPED`; a stale open
    from an earlier attempt cannot advance its replacement.
24. Reacquisition emits no replacement open before the old store and listeners are gone, and
    close during that cleanup suppresses the replacement entirely.
25. An unsolicited `store-closed` is inert; repeated `shutdown-completed` emits no duplicate
    close.
26. Listener-bind and heartbeat-start failures complete cleanup without waiting for a success
    that will never arrive. Late bind and heartbeat success after close are unbound and stopped.
27. Recovery settles only matching outstanding `intentId`s, one at a time; empty or unmatched
    recovery evidence cannot drain work, and divergence survives later recoveries.
28. Operator recovery requires a correlated request after a completed drain, and a stale
    completion cannot overwrite newer evidence. A recovery whose ledger operation committed
    before `resume`, `shutdown`, or `close` still reports that actual result; cancellation does
    not synthesize a failure.
29. A failed store close remains `STOPPING` and is retried only by an explicit later close.

E4 extends that minimum through the real IPC transport and real processes (test-only; no
production code changes): unacknowledged crash windows around prepare, dispatch, and
settlement, lifecycle/budget crash windows during quiescence and shutdown, and a
deterministic scheduler/gate-driven race matrix (`packages/daemon/test/recovery/crash-windows.test.ts`,
`packages/daemon/test/recovery/lifecycle-crash-windows.test.ts`,
`packages/daemon/test/integration/ipc-race-matrix.test.ts`).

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
E_DAEMON_SETTLEMENT_NOT_OUTSTANDING
E_DAEMON_DISPATCHES_OUTSTANDING
E_DAEMON_DRAIN_ABANDONED
E_DAEMON_CONFIG
E_DAEMON_INVARIANT
E_DAEMON_UNAUTHORIZED
E_DAEMON_PROTOCOL
E_DAEMON_OPERATION_NOT_FOUND
E_DAEMON_OVERLOADED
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
and for which it has not yet recorded a settlement. Its entry carries:

- `intentId`
- the dispatch's `requestId`, assigned by the caller as correlation metadata
- `startedAtMs`, retained for diagnostics only

It is keyed by `intentId` alone. `INTENT_PREPARED → DISPATCHED` is the only incoming edge to
`DISPATCHED`, so an intent is dispatched at most once; a retry creates a superseding intent with
a different id. A repeated `requestId` therefore has no identity significance.

**The coordinator never trusts its own record of the version.** Versions move between dispatch
start and settlement - recovery in particular advances them, which is exactly the event degraded
mode outlives. Every admission of `commitDispatchedIntent` or `markUnknownOutcome` therefore
re-reads the record and decides on its **current** state and version. An entry matching only the
remembered version is not evidence that settlement is legal. The ledger remains the authority on
both; the outstanding set is only a count of work in flight.

Recording a dispatch start creates an entry keyed by `intentId`.
`commitDispatchedIntent` and `markUnknownOutcome` remove the matching entry, on success only. A
failed or ambiguous settlement leaves the entry in place: the dispatch is still outstanding, and
a later quiescence must still wait for it.

The count is derived from these entries rather than maintained as a counter. A counter drifts
when an operation fails partway; a set of outstanding records cannot drift below the work
actually in flight.

The set is coordinator-local, not a second durable dispatch journal. It starts empty on process
startup, and startup recovery promotes unfinished ledger records instead of pretending the old
coordinator's in-memory set survived. This version deliberately makes no exactly-once IPC claim.

Because recovery advances `recordVersion`, an entry surviving reacquisition still matches by
`intentId`, and the ledger's current state and version are re-read before settlement is admitted.
Keying on the start-time version would fail at exactly the recovery boundary it must survive.

Quiescence waits for this set to empty, and graceful `shutdown` waits for it to empty.
Reacquisition deliberately does not: a degraded coordinator cannot settle through its revoked
fence, so its recovery promotes the records instead. `DEGRADED` does not empty the set, and an
unmatched or ambiguous settlement leaves the entry in place until ordinary settlement or
identity-matched recovery resolves it.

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
