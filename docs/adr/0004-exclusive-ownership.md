# ADR 0004 — Exclusive ownership of a ledger database

- **Status:** accepted
- **Date:** applies to ledger storage schema versions 4 and 5
- **Context:** `docs/contracts/daemon-v1.md`, `docs/deferred-findings.md` D-7

## Context

The recovery gate introduced in PR #18 is a property of a **store instance**, not of a
database. A freshly opened store refuses mutations until `runRecovery` commits. That
closed the "mutate before recovering" hole, but it opened a worse one at the process
level.

Recovery promotes every `INTENT_PREPARED` and `DISPATCHED` record to
`UNKNOWN_OUTCOME`. Those two states are also the states a **live** owner passes
through while dispatching. So two processes sharing one database means every startup
recovery of the second destroys the first's in-flight work — conservative, but not
what the owner intended, and it makes a healthy dispatch indistinguishable from a
crash.

This was observed while building the crash suite, not theorised: a race fixture
created before the workers recovered was promoted out from under them by their own
sweeps. It is recorded as D-7.

Version 3 also made this worse in a quieter way. Retention and rehydration assume they
are the only writer. A second writer interleaving between a digest check and a
compaction is not a scenario the storage layer defends against, because it was never
supposed to be reachable.

## Decision

Ownership is enforced **inside SQLite**, not by convention, and not only in the
daemon.

### 1. Every writable store holds a lease

There is no production unowned write path. The store cannot be opened for writing
without acquiring ownership, and every write transaction is fenced against the lease.

### 2a. Schema changes are versioned, never edited in place

Process identity arrived in schema version 5, not as an edit to version 4. The shortcut
is tempting — version 4 had existed for hours, nothing was released — and it is wrong for
a reason that has nothing to do with users: a version number is what an older build uses
to decide whether it understands a database.

That protection only works if one version means one shape. An edited version 4 lets a
version-4-only build open a database containing a column it has never heard of, and it
records no evidence that anything changed. Both directions were measured against a real
build of the previous commit:

| Database                         | Opened by the version-4-only build |
| :------------------------------- | :--------------------------------- |
| version 4, `process_key` present | **yes** — the hole                 |
| version 5, `process_key` present | no — `E_LEDGER_UNSUPPORTED_SCHEMA` |

Version 5 is therefore the boundary, and it carries a second consequence worth stating:
the upgrade must preserve the lease, not merely the schema.

### 2b. The upgrade runs before acquisition and transfers nothing

Bootstrap and acquisition write `process_key`, so a version-4 table without the column
must gain it first. The compatibility step runs in its own `BEGIN IMMEDIATE` transaction
before ownership is acquired, and it is safe there because of what it does _not_ do:

- it adds a nullable column, so the row keeps `owner_id`, the token, and every timestamp;
- it cannot grant, extend, or transfer a lease;
- if it fails or times out, the lease and the version marker are unchanged.

The consequence is the one that matters: a live legacy lease stays live, and a newcomer is
still refused. Upgrading is not a takeover. An expired or released lease is then acquired
normally and the token increments exactly once.

## Ownership history is never reconstructed

Losing the ownership row is not the same as having no ownership yet, and telling those
apart is what keeps the fencing token meaningful. A database that records version 4 or
later and has no ownership table, or no singleton row, is refused with
`E_LEDGER_UNSUPPORTED_SCHEMA` and no write: re-bootstrapping would restart the token at 1
and present damaged history as a fresh database. The reachable non-malicious causes - a
partial restore, an operator inspection, a file copied without its ownership state - are
exactly the cases this covers.

The newer-schema check runs before this step, not only inside the migration loop. A build
must not write to a database it does not understand, and the compatibility step does write.

Ordering had to be corrected twice, and the second time was not obvious. Moving the check
ahead of the compatibility step left `journal_mode = WAL` still running first, and that
setting is persisted in the file header. A probe against a version-6 database showed
schema and versions untouched but `journal_mode` already switched from `delete` to `wal`,
so "refused before anything is written" was false. Connection-scoped pragmas now apply
first and the persistent one applies after the check.

The regression test compares the **whole** database state across the refusal, including the
ordered migration-version list. A maximum-version check cannot detect an inserted row: a
newer database already holds a higher version, so adding version 5 alongside it leaves the
maximum unchanged and the test would pass while the database had been modified.

### 2c. Ownership is acquired before migrations

A fresh database has no ownership table, so "migrate, then acquire" races during
initialisation itself. The bootstrap order is:

1. open SQLite and apply durability pragmas;
2. `BEGIN IMMEDIATE`;
3. create bootstrap tables if absent;
4. acquire ownership in the same transaction;
5. commit;
6. run remaining migrations as the owner.

Two processes therefore cannot migrate or initialise concurrently. Only bootstrap and
acquisition may receive bounded startup retries. A mutating ledger operation is never
retried.

A process that loses the upgrade race is refused with `E_LEDGER_OWNERSHIP_HELD`, or with
`E_LEDGER_BUSY` when it exhausts its busy budget first. Both mean "you are not the owner";
neither permits a write. The invariant is one owner, not one error code.

### 3. The lease is a persistent row, and the fencing token never resets

```text
ledger_ownership
  id                INTEGER PRIMARY KEY CHECK (id = 1)
  owner_id          TEXT        (NULL when released)
  process_key       TEXT        (NULL when released)
  fencing_token     INTEGER     retained permanently
  acquired_at_ms    INTEGER
  heartbeat_at_ms   INTEGER
  expires_at_ms     INTEGER     (0 when released)
```

`owner_id` names the **logical** owner and is useful for diagnostics; `process_key`
names the **process instance**. Idempotent acquisition requires both. Treating a matching
`owner_id` as sufficient let two real processes become owners simultaneously, which is
the exact condition this decision exists to prevent, so every acquire, renew, fence, and
release compares both.

The lease belongs to the **process**, not to one handle. A second open in the same
process joins the live lease and shares its fencing token; the first close decrements a
reference count and only the last close releases. Releasing on every close evicted the
owner that other handles in the same process were still using.

Additional connections are **members**: they share the identity and verify the fence, but
never renew, never release, and never run recovery, because a worker closing must not
evict the owner that is still running. Membership is a capability, not a flag - a member
is created from a descriptor a live holder produces - and it is proven against the lease
rather than against process memory, because worker isolates do not share one.

- first acquisition: token 1;
- every acquisition by a different owner, including after a graceful release:
  previous token + 1;
- same-owner acquisition with the current token: idempotent, token unchanged;
- a graceful release clears `owner_id` and sets `expires_at_ms = 0`, but never deletes
  the row and never resets the token.

Deleting the row on release would let a later acquisition restart at token 1. If an
owner identifier were ever reused — a restored snapshot, a recycled container name, a
deterministic test fixture — a stale writer could then coincidentally match a new
lease. Correctness must not depend on owner identifiers being unique forever.

Random per-process owner identifiers remain useful, but they are not the guarantee.

### 4. Fencing happens at three points

A transaction can outlive its lease, so a start-only check is insufficient:

1. at write-transaction start;
2. at deterministic checkpoints inside long recovery and retention operations;
3. immediately before `COMMIT`.

Because the transaction holds `BEGIN IMMEDIATE`, no successor can change the ownership
row between the final check and the commit while this writer still holds the database
write lock. Without the pre-commit check, a stalled owner could lose its lease
mid-transaction and still commit after a successor took over.

Checkpoint renewal is a liveness aid only. It rolls back with the transaction and
never replaces the pre-commit check.

Because it rolls back, it is also **published** late. Process-local ownership bookkeeping
learns the new expiry only from a post-commit hook, never from the renewal statement's
success. Publishing early is the same mistake as trusting a commit that has not happened.

A related rule follows from the same asymmetry: whether a second handle may join an
existing lease is decided by the **row**, never by the expiry this process remembers. A
sweep renews inside its own transaction, so the local value lags it - and filtering on the
lagging value created a false generation, in which a second handle acquired a fresh lease
and its later close released the one the original, still healthy, handle was using. That
defect was found by driving a sweep through its renewal deadline and then opening a second
handle; neither half looks wrong on its own.

### 5. One connection, one clock

Lease acquisition, heartbeat renewal, fencing assertions, and intent writes use the
**same SQLite connection**, and heartbeat work is serialised through the same
operation queue as other writes.

A second connection can block behind the ledger's own `BEGIN IMMEDIATE`, starving the
heartbeat even during otherwise healthy operation, and it creates two views of
ownership timing.

### 6. Initial timing

15-second TTL, 5-second heartbeat, with configuration validation requiring heartbeat
≤ TTL / 3. Tests inject a millisecond clock; one real expiry test keeps a generous
margin. Integer milliseconds are used for all lease arithmetic — comparing RFC 3339
strings for expiry would be a formatting comparison dressed up as a clock.

### 7. Loss of ownership closes the write path

On mismatch, expiry, or heartbeat failure: return `E_LEDGER_OWNERSHIP_LOST`, roll
back, revoke readiness, and require a fresh recovery before writes resume. There is no
automatic recovery and no automatic reacquisition.

## Honest limits

- **Wall-clock dependency.** Lease timing relies on host clocks agreeing with
  themselves. Guard against clock jumps by never extending a lease that has already
  expired.
- **A stalled live writer can delay takeover.** A process holding the SQLite write
  lock prevents acquisition regardless of TTL. TTL is not a guarantee that a live but
  wedged process is displaced on schedule; only process death or lock release makes
  acquisition possible.
- **Synchronous engine starvation.** `better-sqlite3` blocks the event loop, so a long
  migration, recovery, or retention run prevents heartbeat timers from firing. This is
  a design constraint, not a bug: fencing is enforced by the pre-commit check, not by
  the timer. Do not raise the TTL to hide it.
- **Direct file tampering remains outside the threat model.** A privileged local
  attacker who can edit the database can also edit the ownership row.
- **No high availability.** One owner, one daemon, no leader election or quorum.

## Alternatives rejected

| Alternative                                  | Why rejected                                                                                                                                              |
| :------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enforce ownership only in the daemon         | Another process could still write through the adapter, which is exactly the reachable path that destroyed D-7.                                            |
| `flock`/`O_EXCL` lock file                   | Not portable across the two CI platforms with equal semantics, and the lock would not survive being checked against the database in the same transaction. |
| Advisory lock inside SQLite only, no fencing | Would prevent concurrent ownership but not a stale writer that has already read state; ownership without fencing is a suggestion.                         |
| Reset the fencing token on release           | Simplest to write, and unsafe the moment an owner identifier recurs.                                                                                      |
| Acquire ownership after migrations           | Races during initialisation, when there is no ownership table to arbitrate with.                                                                          |
| Test-only unowned write bypass               | A bypass on the safety gate eventually gets used by a caller in a hurry.                                                                                  |
