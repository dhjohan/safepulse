# SafePulse Ledger Contract — Version 1

The ledger is the durable memory that makes an ambiguous external mutation recoverable. It stores intents, natural-key claims, evidence, and retry authorizations, and it preserves the write-ahead ordering that lets a crash be interpreted conservatively.

Version 1 defines the storage boundary, the durability protocol, the concurrency rules, and the failure behaviour, and it ships a SQLite implementation behind `@safepulse/ledger/node`. The root export remains a pure contract.

## What the ledger is not

| Question                                                      | Answer                                                                                     |
| :------------------------------------------------------------ | :----------------------------------------------------------------------------------------- |
| Does the ledger decide policy?                                | No. It stores outcomes that `@safepulse/schema` already validated.                         |
| Is the ledger a daemon?                                       | No. Version 1 is a storage boundary; daemon lifecycle and IPC live in `@safepulse/daemon`. |
| Is the ledger an interception surface?                        | No. No CLI, MCP, or HTTP path touches it yet.                                              |
| Does it retry mutations?                                      | Never, on any code path.                                                                   |
| Does it authorize dispatch?                                   | It records that dispatch started. Policy eligibility stays with the intent contract.       |
| Is it a backup or durability guarantee against hardware loss? | No. See the durability limits below.                                                       |

## Package boundary

`@safepulse/ledger` publishes two entrypoints.

| Entrypoint               | Boundary                                                                                                                                                   |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@safepulse/ledger`      | Pure contract: ports, types, errors, claims, dispatch protocol. No Node built-ins, filesystem, process, clock, randomness, network, or environment access. |
| `@safepulse/ledger/node` | The only permitted home for SQLite, filesystem paths, directory creation, durability pragmas, and crash-test fixtures.                                     |

Version 1 ships both entrypoints: the pure root and the SQLite implementation behind `/node`. Keeping the boundary explicit means callers can depend on the contract without pulling in the storage engine unless they need it.

Dependency direction is one-way:

```text
ledger -> schema
ledger -X-> fingerprint
schema -X-> ledger
```

The ledger never imports the fingerprint package. A payload digest arrives as an opaque field inside an already-validated intent record.

## Dispatch durability protocol

The ordering is the safety property.

```text
1. prepareIntent(candidate)
     -> atomic natural-key collision check
     -> durable INTENT_PREPARED commit
     -> caller receives the committed record and its recordVersion

2. recordDispatchStart(intentId, expectedRecordVersion, dispatchedAt)
     -> durable DISPATCHED commit
     -> caller receives the committed record

3. only now may the caller invoke the external mutation

4. definite success  -> durable COMMITTED transition
   timeout, reset, cancellation, crash, or ambiguous failure
                     -> durable UNKNOWN_OUTCOME transition
```

Consequences that the implementation must preserve:

- A `DISPATCHED` row means dispatch was **authorized and started**, not that bytes definitely reached the upstream service.
- A crash after step 1 or step 2 is never a rollback. The intent exists durably, so the only conservative answer is that the mutation may have landed.
- `recordDispatchStart` must never be retried automatically. A retry that fails ambiguously produces two possible dispatches of one intent.
- No code path may move an unfinished intent to `FAILED_SAFE`, `ABORTED`, or any settled state. Recovery promotes to `UNKNOWN_OUTCOME` only.

`DISPATCH_PROTOCOL_STEPS` and `requiresRecovery` encode this as data so that a test can assert it rather than a reviewer having to re-read prose.

## Agent and operator boundaries

Two ports, deliberately separate.

### `AgentLedgerPort`

| Operation                 | Purpose                                                   |
| :------------------------ | :-------------------------------------------------------- |
| `prepareIntent`           | Durably create an intent, or write nothing.               |
| `getIntent`               | Read one intent.                                          |
| `recordDispatchStart`     | Commit the dispatch marker before invoking the mutation.  |
| `commitDispatchedIntent`  | Record a definite success.                                |
| `markFailedSafe`          | Record that dispatch was denied before anything was sent. |
| `markUnknownOutcome`      | Promote an ambiguous outcome to unknown.                  |
| `recordInconclusiveProbe` | Append inconclusive evidence without settling.            |
| `reconcileCommit`         | Record commit evidence from a read-only probe.            |
| `reconcileAbsent`         | Record absence evidence from a read-only probe.           |
| `applyTargetEvidence`     | Settle one target of a multi-target intent.               |
| `evaluateIntentCollision` | Ask whether candidate keys are blocked.                   |
| `listClaims`              | Read the claims held for one intent.                      |

`prepareIntent` persists only the canonical fresh-prepare shape. The candidate must already carry `stateReason` `DISPATCH_REQUESTED` with no detail, `dispatch` null, every target in `INTENT_PREPARED`, `updatedAt` equal to `createdAt`, and null or empty `supersedesIntentId`, `supersededByIntentId`, `retryAuthorization`, `evidence`, and `resolution`. A candidate carrying supersession, retry-authorization, or reconciliation metadata is rejected with `E_SCHEMA_VALIDATION` and writes nothing. That metadata enters a record only through its own operations — `createSupersedingIntent` for supersession and retry authorization, the reconciliation transitions for evidence — so an agent cannot forge an authorization, a supersession link, or an evidence trail through a prepared candidate.

### `OperatorLedgerPort`

| Operation                    | Purpose                                               |
| :--------------------------- | :---------------------------------------------------- |
| `requestHumanResolution`     | Escalate an unknown intent.                           |
| `resolveHuman`               | Record an operator decision.                          |
| `registerRetryAuthorization` | Persist a grant without consuming it.                 |
| `createSupersedingIntent`    | Consume a grant and create the new intent atomically. |
| `runRecovery`                | Promote every unfinished intent to unknown.           |
| `runRetention`               | Compact only eligible terminal records.               |
| `inspectIntegrity`           | Verify projections without mutating anything.         |

The operation lists in `AGENT_LEDGER_OPERATIONS` and `OPERATOR_LEDGER_OPERATIONS` are compile-time checked against the port interfaces in both directions, so a declared operation that is not a real method — or a real method missing from the list — breaks the build, and the two sets are asserted disjoint. The daemon's agent facade additionally carries the `listClaims` read `AGENT_LEDGER_OPERATIONS` names; `describe` remains an engine descriptor (`LedgerEngineDescriptor`), not an operator-port operation.

This separation is type-level enforcement only. Until an authenticated daemon exists, nothing prevents a process from constructing both ports. The contract exists so that the daemon boundary has a definition to enforce instead of a convention to rediscover.

## Concurrency and idempotency

Every intent carries a storage `recordVersion`, monotonic per intent. This is not the intent contract version.

Rules:

1. Every mutating call supplies `expectedRecordVersion`.
2. A mismatch returns `E_LEDGER_CONFLICT` and writes nothing. A stale writer never overwrites a newer decision.
3. Re-preparing the same `intentId` with a byte-identical record is an idempotent no-op that returns the stored record.
4. Re-preparing the same `intentId` with different content fails; identity is not reusable.
5. A transition that the intent contract rejects returns the contract's own error, not a storage error.
6. A SQLite busy or timeout condition returns `E_LEDGER_BUSY`. It must not be translated into an application-level retry of a mutating operation.

## Natural-key claims

A claim is the database's second line of defense against a race that the collision check would otherwise decide. It is not a replacement for `evaluateIntentCollision`; both run, and the unique claim is what makes the check atomic across processes.

| Target outcome                                        | Claim action                        |
| :---------------------------------------------------- | :---------------------------------- |
| prepared, dispatched, unknown, needs-human-resolution | retain as `UNRESOLVED`              |
| committed, reconciled-commit                          | retain permanently as `COMMITTED`   |
| reconciled-absent                                     | retain as `REQUIRES_AUTHORIZATION`  |
| aborted                                               | retain as `REQUIRES_AUTHORIZATION`  |
| failed-safe                                           | remove; nothing was ever dispatched |

A `REQUIRES_AUTHORIZATION` claim is the encoded form of an important rule: **abortion and proven absence both still require an explicit operator grant before a new intent may touch that natural key.** Deleting the full record must never silently convert an aborted or absent key into an unguarded retry.

A claim is **moved, not copied**, when an authorized superseding intent is created:
the successor becomes the owner of the key. If that successor then ends without
dispatching (`FAILED_SAFE`), the claim is returned to the original intent rather
than released, because the original's absence or abortion is precisely what made
the key sensitive. Ownership is therefore always exactly one live intent per
natural key, which is what `inspectIntegrity` verifies.

Collision decisions are per target, not per intent. An operator's aggregate override on a mixed outcome must not hide a committed target.

## Retry authorization

### Registration

`registerRetryAuthorization` is operator-only and must:

- validate the original intent and that every authorized key is a real target of it;
- reject an authorization timestamp that predates the original's latest state;
- bind the grant to exactly one superseding intent identifier;
- reject a bound identifier equal to the original intent;
- refuse a new grant whose bound identifier belongs to a compacted record
  (`E_LEDGER_CONFLICT`, `reason: COMPACTED_IDENTITY`), because such a grant could
  never be consumed and would only block retention of its original;
- persist the grant with `consumedByIntentId` unset.

### Consumption

`createSupersedingIntent` performs all of the following in one transaction:

1. Load the grant and require it to be unconsumed.
2. Load and validate the original intent.
3. Validate candidate targets against the authorized subset.
4. Reject any attempt to override a committed, prepared, in-flight, or unresolved
   (unknown-outcome / needs-human-resolution) target — a grant covers reconciled-absent
   or aborted keys only, and an unknown outcome must be reconciled before a retry.
5. Build the candidate through the intent contract's superseding-intent function.
6. Mark the grant consumed.
7. Insert the new intent and move only the authorized claims.
8. Append the audit entry and commit.

Two concurrent callers presenting the same grant must produce **exactly one** prepared intent. The loser receives `E_RETRY_AUTHORIZATION_CONSUMED` or the appropriate collision error. It must never receive a second intent.

Registration and consumption are separate operations on purpose: an operator may authorize a retry that is never used, and an unused grant must be visible as unused rather than silently exhausted.

## Recovery

`runRecovery(recoveredAt)` runs before the store accepts new mutations.

A newly opened store starts with its **mutation gate closed**. Reads remain
available; every mutating operation returns `E_LEDGER_RECOVERY_REQUIRED` until
`runRecovery` has committed successfully. A failed sweep leaves the gate closed.

The gate is a property of a store instance, not of the database, and it is checked
in the single write path (`inTransaction`) rather than per method. Recovery is
never run automatically on open: a second connection's sweep cannot distinguish a
crashed process from a live one, and would convert live in-flight work into an
unknown outcome that nobody caused. The reasoning is in
[`docs/adr/0002-recovery-ownership.md`](../adr/0002-recovery-ownership.md).

For every `INTENT_PREPARED` or `DISPATCHED` record, in a transaction:

1. Apply the intent contract's crash recovery operation.
2. Promote to `UNKNOWN_OUTCOME` with `CRASH_INTERRUPTED`.
3. Preserve evidence, anchors, targets, and dispatch metadata.
4. Update projections and claims.
5. Append the recovery audit entry.

Recovery must be idempotent. A second sweep changes nothing. `UNKNOWN_OUTCOME`, `NEEDS_HUMAN_RESOLUTION`, and every terminal state are left alone. Recovery never dispatches and never authorizes a retry.

If recovery cannot complete, the store must not accept new mutations. A damaged
record is not skipped: integrity is verified inside the recovery transaction first,
and any problem aborts the whole sweep with `E_LEDGER_CORRUPT`. Retention applies
the same precondition before deleting, because a delete decision made on unverified
projections destroys evidence.

### Recovery ownership

Recovery requires exclusive ownership. The store acquires and fences that lease itself, so another process cannot run the sweep while this process holds the database. A lease loss fences all later writes; the caller is never allowed to recover on top of an active peer.

## Retention

Retention is operator-only and deliberately narrow. Storage schema version 3 splits
it into two tombstone classes, because forgetting a failed-safe record and forgetting
an absence proof are not the same act (see
[`docs/adr/0003-retention-and-immutable-history.md`](../adr/0003-retention-and-immutable-history.md)).

| State                           | Retention rule                                            |
| :------------------------------ | :-------------------------------------------------------- |
| prepared, dispatched            | never eligible; recover first                             |
| unknown, needs-human-resolution | never eligible                                            |
| committed, reconciled-commit    | retain collision history permanently                      |
| reconciled-absent, aborted      | eligible; the proof survives as a retained key constraint |
| failed-safe                     | eligible, unless an exclusion below applies               |

A record is eligible only when all of these hold:

1. its age exceeds the policy cutoff;
2. **every** target is in a compactable state — `FAILED_SAFE`, `RECONCILED_ABSENT`, or
   `ABORTED`. Aggregate state alone is not enough: a `HUMAN_RESOLVED` override can
   leave an `ABORTED` intent holding a committed target, and compacting that would
   destroy committed collision history;
3. it is not the original of an **unconsumed** retry authorization — deleting it
   would leave an operator holding a grant that can never be used;
4. it has no direct successor in `INTENT_PREPARED`, `DISPATCHED`, `UNKNOWN_OUTCOME`,
   or `NEEDS_HUMAN_RESOLUTION` — a `FAILED_SAFE` successor returns its borrowed claim
   to the original, and that read must not fail;
5. for records that write a key constraint (`RECONCILED_ABSENT`, `ABORTED`), it still
   **owns** every key it targets, and no other tombstone already constrains those
   keys. A key is constrained exactly once, by whichever record last held it. Without
   this a whole multi-generation chain is selected in one sweep and the second
   tombstone collides on the natural-key primary key, aborting the transaction while
   integrity reports nothing wrong — a livelock rather than corruption, but one that
   makes retention permanently unusable.

   `FAILED_SAFE` records are exempt from condition 5 because they retain no
   constraint and therefore cannot collide.

A **consumed** grant no longer blocks compaction, because version 2 stores the
consumption marker as history rather than as a foreign key.

### Two tombstone classes

| Original state                 | Retained                                                    | Consequence                                                       |
| :----------------------------- | :---------------------------------------------------------- | :---------------------------------------------------------------- |
| `FAILED_SAFE`                  | identity, state, timestamps, version, digest                | nothing was dispatched, so nothing constrains the key             |
| `RECONCILED_ABSENT`, `ABORTED` | the full record plus one retained key constraint per target | the proof that the mutation did not land still constrains the key |

A `FAILED_SAFE` tombstone records that an identity existed. An absent or aborted
tombstone records that a **key is still blocked**, which is what retention must never
be allowed to forget: deleting the row must not convert "requires authorization" into
"free to retry".

`retained_key_constraints` is consulted by collision evaluation exactly like a live
claim with disposition `REQUIRES_AUTHORIZATION`. Without an operator grant the key
stays blocked with `E_RETRY_NOT_AUTHORIZED`; with a grant covering that key, the
constraint no longer blocks.

A collision blocker names the state of the blocking target itself - its live
`target_state` from the projection, or the tombstone's compacted `terminal_state` once
the record is gone - so `ABORTED` and `RECONCILED_ABSENT` stay distinguishable, as do
the unresolved states behind `E_INTENT_COLLISION_UNKNOWN_OUTCOME` (`DISPATCHED`,
`UNKNOWN_OUTCOME`, `NEEDS_HUMAN_RESOLUTION`). The code is what enforces the block; the
state is what distinguishes it.

### Rehydration

A retry against a compacted absent or aborted original **rehydrates** it inside the
retry transaction:

1. verify the retained record's digest;
2. write the record back with its original record version — nothing about the outcome
   changed, so nothing is re-dated;
3. rebuild targets and claims from the record;
4. delete the retained constraints and the tombstone;
5. append a `REHYDRATED` audit event;
6. then create the superseding intent and consume the grant as usual.

All of it commits or rolls back together. A rejected retry leaves the tombstone and
its constraint exactly as they were, so a failed attempt cannot half-restore a record.

### Authorization immutability

`retry_authorizations` rows cannot be deleted, and the only permitted update is
`consumed_by_intent_id` from `NULL` to an identifier. Both rules are enforced by
engine triggers, not by convention, because clearing a consumption marker is
precisely how a one-time grant became reusable in a release that passed its tests.

### Failed-safe tombstones

Compaction inserts a tombstone and deletes the record in one transaction. The
tombstone carries the intent identifier, the terminal state, the final update
timestamp, the compaction timestamp, the record version, and a SHA-256 digest of the
exact stored record bytes.

A compacted identifier is **spent**: `prepareIntent` and `createSupersedingIntent`
refuse to reuse it, and `registerRetryAuthorization` refuses to bind a new grant to
it, all with `E_LEDGER_CONFLICT` and `reason: COMPACTED_IDENTITY`. A tombstone is an
identity and audit record; it is not retryable and it does not participate in
collision decisions.

Integrity verifies that a tombstone never coexists with a live record of the same
identity (`RESURRECTED_INTENT`), and reports `tombstoneCount` so compaction is
auditable without reading the audit log.

Maintenance must not run automatically during startup recovery, must not dispatch,
must not authorize, and must fail closed on an integrity problem.

## Ownership

Every writable store holds an exclusive lease; there is no production unowned write
path. The rules and their reasoning are in
[`docs/adr/0004-exclusive-ownership.md`](../adr/0004-exclusive-ownership.md).

- `ledger_ownership` is a singleton row with a `fencing_token` that never resets, even
  across a graceful release.
- Ownership has **two** identities: `owner_id` (logical, for diagnostics) and
  `process_key` (process instance). Idempotent acquisition requires both, so two
  processes sharing a configured owner name are still two owners.
- A lease belongs to the **process**, not to one handle. A second open in the same
  process joins the live entry and shares the fencing token; the first close decrements
  a count and does not release. Only the last close releases.
- Only the owning handle renews or releases. A **member** connection shares the identity
  and verifies the fence, but never renews, never releases, and never runs recovery.
  Members are not configured with a flag: they are created from a `MemberDescriptor`
  produced by a live holder, so becoming a member requires already being the owner.
- A member's membership is proven by the **lease**, not by process memory. Worker
  isolates have their own module registry, so an in-process lookup would refuse every
  legitimate worker; verifying the lease is also the stronger check, because a
  descriptor naming an expired or superseded token is refused wherever it is presented.
- Long sweeps renew by **elapsed lease time**, not by record count. A count is too eager
  for fast records and too late for slow ones, and lease expiry is measured in time.
  Renewal is a liveness aid: it rolls back with the transaction and never replaces the
  pre-commit fence.
- A sweep renewal is published to process-local ownership bookkeeping **only after the
  transaction commits**. Publishing on the statement's success would let a rolled-back
  renewal outlive the transaction that produced it.
- Membership is decided by the **row**, not by process-local expiry. A handle joins an
  existing lease only when the row still names the same owner, process key, and fencing
  token, and the lease is live. Local bookkeeping can lag a sweep renewal, so filtering on
  it produced false generations: a second handle acquired a new lease and its later close
  released the one a healthy owner was using.
- Ownership is acquired **before** migrations, in the transaction that creates the
  bootstrap tables, so two processes cannot initialise concurrently.
- The read-decide-write of an already-migrated database is also a single transaction
  (`BEGIN IMMEDIATE`): two claimants that both saw a free or expired row cannot both
  write, because the loser's stale token computation would overwrite the winner's fresh
  lease with a duplicated fencing token.
- One open samples the clock **once**. Bootstrap, the joined-expiry decision, and the
  final acquisition judge the row against the same instant, so a clock crossing the
  lease expiry mid-open cannot make those decisions disagree. The trade-off: an open
  whose migration outlived the lease returns the lease written at bootstrap, possibly
  already near its expiry at return time, and fails closed at the first fence rather
  than silently reacquiring from a stale read.
- A fault in the injected clock is a bounded failure (`E_LEDGER_IO`, reason
  `CLOCK_FAILURE`), never a synchronous throw escaping a store API. A clock fault
  proves nothing about ownership: it fences the current operation - the transaction
  is refused or rolled back - without latching ownership loss, so a healthy clock
  resumes on a still-valid lease.
- Every write transaction is fenced at start and again immediately before `COMMIT`.
- Lease and ledger writes share one connection, so a heartbeat cannot starve behind the
  ledger's own write lock.
- `openLedgerStoreReadOnly` performs no writes at all: it does not create the file, does
  not migrate, and does not touch the lease. It applies only the connection-scoped
  non-writing pragmas (`busy_timeout`, `trusted_schema = OFF`).

Multi-process **mutation** contention is no longer reachable, but the storage invariants
still need concurrent connections to exercise them: the claim index, the record version,
and grant consumption are the second line of defence against a defect in ownership
itself. Those are tested with `node:worker_threads` **member** connections, which produce
genuinely concurrent SQLite activity under one owner without an unowned bypass.

Three suites now answer three different questions:

| Suite                  | Question                                                       |
| :--------------------- | :------------------------------------------------------------- |
| process ownership race | can two **processes** own one database?                        |
| connection contention  | can concurrent **connections** violate a storage invariant?    |
| daemon suite           | does the daemon serialize many **callers** and separate roles? |

## Storage failures

Storage errors are added to the intent contract's envelope rather than replacing it.

```text
E_LEDGER_CONFLICT
E_LEDGER_BUSY
E_LEDGER_IO
E_LEDGER_CORRUPT
E_LEDGER_UNSUPPORTED_SCHEMA
E_LEDGER_NOT_FOUND
E_LEDGER_INVARIANT
E_LEDGER_RECOVERY_REQUIRED
E_LEDGER_OWNERSHIP_HELD
E_LEDGER_OWNERSHIP_LOST
E_RETRY_AUTHORIZATION_CONSUMED
```

`E_LEDGER_INVARIANT` is reserved for a statement the storage schema itself forbids.
It exists so a constraint violation is never reported as `E_LEDGER_IO`: one is a
defect in this adapter, the other is a storage fault, and an operator needs to be
able to tell them apart.

An envelope may carry:

- a bounded, printable message of at most 200 characters;
- at most 8 detail entries, each bounded in key and value length.

An envelope may never carry:

- SQL with substituted values;
- raw SQLite exception text;
- a filesystem path from the environment;
- a connection string;
- a raw payload or credential;
- a stack trace.

Every storage adapter converts a thrown engine error into a bounded envelope. A thrown exception escaping the adapter is a defect.

## Durability and engine rules

The implementation must, on open:

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA trusted_schema = OFF;
PRAGMA busy_timeout = <small bounded value>;
```

and must:

- use `BEGIN IMMEDIATE` for every safety-critical write transaction;
- parameterise every statement, with no string interpolation of values;
- keep the database outside the repository working tree;
- use a local filesystem only, never a network share;
- create the database directory with owner-only permissions where the platform supports it, and document the Windows ACL inheritance model rather than pretending it does not exist.

`prepareIntent` and `recordDispatchStart` return only after commit. A failed commit is never reported as durable success.

### Honest durability limits

- Durability is the engine's local-filesystem, WAL, and `synchronous=FULL` guarantee. It has not been validated against physical power loss, and the contract does not claim it.
- WAL mode is not supported on network filesystems. Placing the database on one voids the guarantee.
- The ledger does not encrypt at rest. Filesystem access control is the current control, and encryption is a separate, later decision.
- Nothing here protects against a privileged local attacker who can write the database directly.

## Versioning

`LEDGER_SCHEMA_VERSION` is `5`; `DISPATCH_PROTOCOL_VERSION` remains `1`.

Version 2 rebuilds `retry_authorizations` without foreign keys to `intents`, adds
immutability triggers, and adds `failed_safe_tombstones`. It is forward-only and
preserves every existing row and consumption marker exactly; it was tested by
upgrading a database built with migration version 1 alone. Version 3 adds
`retained_record_tombstones` and `retained_key_constraints`; it too is forward-only.
Version 4 adds the `ledger_ownership` singleton. Version 5 adds `process_key` to it.

### Version 5: process identity

Version 5 exists because an owner identifier is not an ownership guarantee: two processes
configured with the same owner name would both satisfy an idempotent acquisition, which is
the exact condition the lease exists to prevent. Acquisition, renewal, fencing, and
release therefore compare both `owner_id` and `process_key`.

The migration is additive and preserves the row exactly. `owner_id`, the fencing token,
and every timestamp survive unchanged, and an existing row receives `process_key = NULL`.
It is deliberately **not** a table rebuild: rebuilding would have to fabricate a process
identity or clear a live lease, and neither is a migration's decision.

A live lease therefore remains live across the upgrade. A process that opens the database
afterwards is still refused with `E_LEDGER_OWNERSHIP_HELD`; an expired or released lease
is acquired normally, incrementing the token exactly once. Upgrading is never a takeover.

### Lost ownership history

Version 4 is what creates the ownership row, so a database recording version 4 or later
owes both the table and its singleton row. If either is missing, the build refuses with
`E_LEDGER_UNSUPPORTED_SCHEMA` and writes nothing.

The alternative is silent reconstruction: bootstrap would create the row afresh, the
fencing token would restart at 1, and a damaged database would be indistinguishable from a
new one. That is the exact failure the "token never resets" rule exists to prevent. A
privileged attacker editing the file directly is out of scope, but a partial restore, an
operator inspection, and a file copied without its ownership state all reach this shape
without malicious intent, and refusing states the loss instead of inventing new history.

A fresh database is unaffected, because it records no migrations yet, and a version-1
through -3 database is unaffected, because the ownership table did not exist for it
to have lost.

The same boundary applies to member connections, which cannot migrate. A member refusing a
schema it cannot use is a fail-closed refusal, not a defect in the descriptor that produced
it.

The compatibility step runs before bootstrap, in its own `BEGIN IMMEDIATE` transaction,
because bootstrap and acquisition both write `process_key`. Doing so is safe precisely
because it transfers nothing: it cannot grant ownership, and a lock timeout or failure
leaves the lease and the version marker untouched.

Version 4 was merged with one shape and never edited afterwards. Editing a merged
migration in place would make one version number name two different schemas, which also
removes the protection described below: an older build cannot recognise a newer database
whose version it claims to support.

Because of that, a version-4 database that predates the column is **upgraded**, not
refused, and a version-4 database created by the transient pre-release shape that already
had the column is upgraded without a collision. A database whose ownership table lacks a
required column outright is refused with `E_LEDGER_UNSUPPORTED_SCHEMA` rather than
guessed at.

- A change to the dispatch ordering, the claim lifecycle, or the retention eligibility rules requires a new dispatch protocol version.
- A change to the stored schema requires a forward-only, transactional migration and a new schema version.
- No destructive migration ships without its own reviewed plan.

An engine that opens a database with an unknown or newer schema version must fail with `E_LEDGER_UNSUPPORTED_SCHEMA` and must not attempt a repair.

That check runs **before any write**, and "write" includes the persistent pragmas. Only
connection-scoped settings are applied first — `busy_timeout`, `foreign_keys`,
`synchronous`, `trusted_schema` — because none of them change the file. Switching to
`journal_mode = WAL` does persist, so it happens after the version check, ahead of the
version-5 compatibility step and bootstrap. A build must not modify a database it does not
understand, and the file header is part of the database.

## Required test coverage

This contract is only meaningful if the dangerous paths are exercised. The implementation must cover:

1. **Crash windows** — before prepare commit, between prepare and dispatch, after dispatch commit and before invocation, during invocation, after upstream success and before the commit transition, and after a settle.
2. **Multi-process races** — many processes preparing the same natural key, transitioning one intent version, and consuming one retry authorization.
3. **Abrupt termination** — committed data survives, uncommitted data does not, and recovery applies only to unfinished records.
4. **Corruption and I/O failure** — read-only database, corrupted database, unavailable directory, injected commit failure, and stale schema version all fail closed.
5. **Recovery idempotency** — a second sweep changes nothing, and no sweep dispatches.
6. **Retention safety** — unresolved and committed records cannot be purged, and a tombstone still requires authorization.

A simulated adapter must record whether the mutation actually landed, so the tests prove recovery never fabricates either a commit or an absence.

## Implementation notes

The storage core is `better-sqlite3` at an exact pinned version. The engine
choice, its risks, and the verification evidence are recorded in
`docs/adr/0001-sqlite-engine-selection.md`.

- **Authoritative record.** `intents.record_json` holds the record exactly as
  validated by `@safepulse/schema`. The projection columns, targets table, and
  claim table exist for querying and referential integrity only; they are never a
  second source of truth. `inspectIntegrity` compares them against the record.
- **Synchronous engine, explicit async boundary.** The core is synchronous
  because the engine is. A thin adapter wraps each port method in
  `Promise.resolve`, so the async surface the ports declare exists in exactly one
  readable place instead of being implied by `async` keywords with nothing to
  await behind them.
- **`BEGIN IMMEDIATE` everywhere it matters.** Preparation, every transition,
  recovery, retention, and grant consumption each run in one immediate
  transaction, so a collision check and the write it protects cannot interleave
  with another connection.
- **Unique claim index as the second line of defense.** `natural_key_claims`
  keys on the natural key itself. The collision check decides policy; the unique
  row is what makes the decision atomic across connections.
- **Retention is narrow, not merely old.** It selects only `FAILED_SAFE`,
  `RECONCILED_ABSENT`, and `ABORTED` records that meet the eligibility rules, and
  computes the cutoff with the intent contract's pure timestamp ordering key, so
  no clock or calendar arithmetic is invented here. Absent and aborted records
  leave a retained key constraint behind.
- **Engine errors are mapped, not copied.** `SQLITE_BUSY`/`SQLITE_LOCKED` become
  `E_LEDGER_BUSY`, corruption becomes `E_LEDGER_CORRUPT`, everything else becomes
  `E_LEDGER_IO`. The engine's own message is never propagated.

### What the current suites prove

The recovery suite exercises abrupt-termination durability, commit-boundary
failures, corruption refusals, retention refusal on damaged projections, and true
process-level contention. The integration suite covers multi-connection contention,
retry-grant exclusivity, crash-window recovery, retention eligibility, retained
constraints, and integrity reporting.

- two connections cannot both prepare the same natural key;
- an authorization cannot be consumed twice;
- recovery promotes every unfinished record to `UNKNOWN_OUTCOME` and is
  idempotent;
- retention compacts only records eligible under the documented rules and keeps
  absent/aborted keys constrained after compaction;
- integrity projections and claim ownership agree with the authoritative records,
  including after a claim has moved to a superseding intent.

It still does **not** prove power-loss behaviour across filesystems that reorder
writes, or an engine fault inside `COMMIT` below the driver boundary. Those limits
are stated explicitly below.

### Resolved defects

Three defects were found by probing the built adapter after the storage core
landed, and are fixed:

1. **Retention could not compact a superseded intent.** The consumed-authorization
   foreign key had no delete action, so deleting the row failed and the sweep
   stopped. A superseding intent that ends `FAILED_SAFE` now also returns its
   borrowed natural-key claim to the original, which is what keeps an absent or
   aborted key requiring authorization.
2. **Integrity reported a false problem after a legitimate retry.** The sweep
   required every record to own its targets' claims, which is false by design once a
   claim moves to a superseding intent. It now checks "exactly one live owner per
   natural key", and accepts a claim owned by a superseding intent.
3. **Integrity ignored identity and projection columns.** A row whose
   `record_json` names a different `intentId` is now refused on read with
   `E_LEDGER_CORRUPT`, and the sweep compares every projection column against the
   record.

`E_LEDGER_INVARIANT` was added so a constraint violation is not reported as an I/O
fault. Deferred work and the reasoning behind it live in
[`docs/deferred-findings.md`](../deferred-findings.md).

### What the crash suite proves

`pnpm run test:recovery` runs real child processes against real database files, on
Ubuntu and Windows. It is a separate suite from the built-artifact integration
tests because spawning and killing processes is expensive.

| Area                             | Proven                                                                                                                                                                                                                                                                                                                                 |
| :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acknowledged crash windows       | Six distinct checkpoints: before prepare, after prepare, after the dispatch commit, before invocation, during invocation, and after the mutation landed upstream. Each is killed after the worker announced its state, so the announcement is part of the setup.                                                                       |
| Unacknowledged crash windows     | Three checkpoints where the worker kills itself after the durable write and emits **nothing**: after the prepare commit, after the dispatch commit, and after the settle commit. The test asserts that no announcement was observed _before_ asserting the row survived, so it cannot pass on a window it never created.               |
| Non-fabrication                  | After a crash where the simulated upstream recorded `MUTATION_LANDED`, the ledger still reports unknown. Only a separate explicit probe with matching evidence moves it to `RECONCILED_COMMIT`.                                                                                                                                        |
| Grant consumption across a crash | A crash after the authorization was consumed and before the successor was dispatched leaves the successor recoverable as `UNKNOWN_OUTCOME` and the grant still spent.                                                                                                                                                                  |
| Natural-key contention           | Eight processes preparing one natural key produce one intent and one claim. Six processes transitioning one record version produce one winner and exactly one upstream invocation. Five distinct grants contending for one key produce one superseding intent. A control case proves independent keys are not serialised into failure. |
| Grant contention                 | Six processes presenting the **same** grant and the same bound superseding intent produce one intent; losers receive `E_RETRY_AUTHORIZATION_CONSUMED`, and a later replay is still refused.                                                                                                                                            |
| Storage failures                 | Non-database files, newer schema versions, unusable parent paths, a pre-commit statement failure, corrupt records during recovery, retention refusing on broken projections, a stale recovery timestamp, and a write-protected database all produce bounded envelopes with no partial rows.                                            |
| Idempotency                      | A second recovery sweep changes nothing in every scenario.                                                                                                                                                                                                                                                                             |

Each unfinished scenario additionally asserts: exactly one record-version
increment, `CRASH_INTERRUPTED`, a preserved `UNRESOLVED` claim, a blocked
re-attempt, a clean integrity sweep, and an unchanged upstream journal.

### Honest limits of the current implementation

These are not covered, and the suite does not imply otherwise:

- **A real SQLite `COMMIT` failure is not injected.** The commit boundary is
  tested with a substituted executor (`packages/ledger/src/transaction.test.ts`),
  which proves the adapter never reports success after a failed commit, and a
  trigger proves statement-failure rollback. Neither is the same as a real engine
  failing inside `COMMIT`; that would need fault injection below the driver.
- **Disk-capacity exhaustion is not covered.** SQLite's page limit is per
  connection, so it cannot be injected through the public API without adding a
  production test hook, and adding one was rejected (D-8).
- **Power loss is not validated.** Killing a process proves crash consistency
  across process death, not across a power cut or a filesystem that reorders
  writes.
- **Read-only coverage is platform-split.** The bounded-outcome requirement holds
  everywhere, but only POSIX enforces the permission so the "must refuse" assertion
  is POSIX-only; Windows relies on the read-only attribute, which the owner can
  still bypass.
- **Recovery assumes the lease holder is correct.** Another process cannot recover while this one holds the lease; a lost fence is reported rather than worked around.
- `:memory:` is rejected (`UNSUPPORTED_IN_MEMORY`), and
  `intents.superseded_by_intent_id` is reserved and always `null` (D-2).
- No real upstream adapter is exercised: the "upstream" is a local fsynced journal.

### Claim and authorization history rules

Two rules follow from the crash and retention work and are worth stating directly:

- Authorization rows are **immutable history** (ADR 0003, schema version 2). The
  `retry_authorizations` table has no foreign keys to `intents`: the identifiers it
  names are historical facts, not referential obligations. Engine triggers refuse
  deletion and refuse any update other than the single permitted transition —
  `consumed_by_intent_id` from `NULL` to an identifier — so consumption can never be
  cleared, changed, or re-pointed. Retention may therefore compact a grant-referenced
  record, including a consumed successor, without resurrecting the grant. A record
  remains **non-compactable** only while it is the original of an **unconsumed**
  grant (deleting it would strand the grant) or has an unresolved direct successor
  (see Retention).
- Integrity validates the **whole supersession chain**, not one hop, and validates
  the disposition at every link. A claim owned by a descendant is legitimate
  however many generations away it is, but only when every record between the
  ancestor and the live owner ended in a state that may hand a key on: a reconciled
  absence or an abortion. A committed, prepared, dispatched, unknown, or
  human-resolution intermediate is reported as `CLAIM_DISPOSITION_MISMATCH`, because
  it either still holds the key or must never release it. A cycle is reported as
  `SUPERSESSION_CYCLE` and takes precedence over an eligibility failure, so a
  structural corruption is named as one rather than as the first bad link the
  traversal happens to reach.

  Without the ancestry check a legal `A -> B -> C` retry chain was reported corrupt,
  and because recovery refuses on integrity problems that ledger could not be
  reopened at all. Without the per-link disposition check, a forged chain could
  launder a committed target into a retryable key.

Integrity is verified by tampering with a real database, not only by exercising the
healthy path: a sweep that always returned `ok` would pass every happy-path test.
The negative matrix covers an unrelated owner, a dangling link, a cycle, a committed
intermediate, a projection that disagrees with its record, and the two fail-closed
consequences — recovery refusing with the gate still closed, and retention refusing
while deleting nothing.

## Explicit exclusions

Ledger version 1 does not:

- authenticate callers or enforce operator identity;
- expose a daemon, socket, or IPC surface;
- intercept CLI, MCP, or HTTP traffic;
- perform dispatch on a caller's behalf;
- retry, replay, or reconcile anything automatically;
- call reconcilers, follow redirects, or inspect response bodies;
- encrypt at rest;
- provide backup, replication, or restore workflow.
