# Deferred findings

This file records defects and design gaps that are **known, deliberately not fixed
yet, and not forgotten**. It exists because a finding that lives only in a pull
request comment is a finding that will be rediscovered from scratch by the next
agent.

Every entry names the evidence, why it is deferred, and what would have to be true
to close it. Do not delete an entry; move it to "Closed" with the commit that
closed it.

## How to use this file

- An entry is a contract between the reviewer who found it and the agent who
  eventually fixes it.
- If you defer a _new_ finding, add it here in the same change.
- If a finding turns out to be wrong, correct it **here** rather than deleting it,
  so the same wrong conclusion is not re-derived.

---

## Corrections to earlier findings

These were reported during the storage-core review and later found to be **wrong
or overstated**. They are recorded so nobody repeats the conclusion.

### C-1 — "An operator grant can clear `UNKNOWN_OUTCOME`; this is a latent critical defect"

**Wrong direction.** `docs/contracts/intent-v1.md` states explicitly that _"a valid
authorization can cover unknown, human-resolution, reconciled-absent, and aborted
targets in a new superseding intent. It never bypasses a committed, prepared, or
in-flight target."_ The schema layer permits exactly that, and it is intentional:
an unknown mutation has to be resolvable by a human decision, and the grant is the
mechanism.

What is actually true is the inverse: the **ledger is stricter than the contract**.
`claimDispositionFor` retains `UNKNOWN_OUTCOME` and `NEEDS_HUMAN_RESOLUTION` keys as
`UNRESOLVED`, which blocks every candidate including an authorized one. So the
defect is that a documented operator capability is unreachable through the store,
not that a safety hole exists. Tracked as **D-1**.

Do not "fix" this by loosening the schema. The schema is correct.

### C-2 — "A forged `record_version` is undetected by integrity"

**Not a defect.** `intents.record_version` has `CHECK (record_version >= 1)`, so an
invalid token cannot be written at all, and any valid positive integer is a
legitimate optimistic-concurrency token — there is no "correct" value to compare
against. Forging it forward only makes a stale writer's `expectedRecordVersion`
mismatch, which fails closed. No check was added, and none should be.

### C-3 — "Concurrent opens of a fresh database fail with `SQLITE_BUSY`"

**Hypothesis, not a reproduced failure.** 3 × 8 concurrent process opens all
succeeded on Windows. The ordering issue was real (`journal_mode = WAL` was
acquired before `busy_timeout` was set), and it has been fixed by setting
`busy_timeout` first, but it was never observed. Do not describe it as a
confirmed defect.

### C-4 — "The integrity sweep model from PR #17 is correct"

**Incomplete.** The sweep resolved claim ownership from a map it built
incrementally while iterating rows ordered by `intent_id`. When a claim had moved
to a _live_ superseding intent whose identifier sorted after the original, the
owner was not yet in the map, so a healthy ledger was reported as
`CLAIM_OWNER_MISSING`.

PR #17's tests missed it because in those tests the superseding intent ended
`FAILED_SAFE` and had already handed the claim back, so no cross-owner lookup ever
ran. The multi-process contention suite found it immediately.

Fixed by parsing every row in one pass and verifying in a second. An integrity
check that depends on iteration order is not an integrity check.

### C-5 — "Crash windows C1/C3/C7 test an unacknowledged crash"

**Wrong.** The worker announced `READY` and the parent killed it _after_ reading
that line, so the acknowledgement had already happened. C1 and C2 executed the same
worker branch, as did C3 and C4, and C9 did not exist.

The matrix therefore proved acknowledged crashes only. Three genuinely silent
checkpoints now kill the process after the durable write without emitting a byte,
and each test asserts that no announcement was observed **before** asserting the row
survived, so it cannot pass on a window it never created.

### C-6 — "Retention may compact a superseded failed-safe intent"

**Wrong and unsafe.** Compaction cleared the grant's consumption marker, turning a
spent one-time authorization back into an unspent one; replaying it then succeeded.
Retention also wedged on a grant-referenced original because of a restrictive
foreign key.

Two rules replaced the old behaviour: grant-referenced records are never
compactable, and `consumed_by_intent_id` is `ON DELETE RESTRICT` so consumption
cannot be cleared implicitly even if the predicate is bypassed.

**Superseded by migration v2 (ADR 0003):** the foreign keys were dropped instead of
tightened. `retry_authorizations` is immutable history with no foreign keys to
`intents`, and engine triggers refuse deletion and any update other than setting
`consumed_by_intent_id` from `NULL`. A consumed grant's successor can therefore be
compacted; only an **unconsumed** grant's original (and a record with an unresolved
direct successor) remains non-compactable. The `ON DELETE RESTRICT` wording in the
Closed table below is likewise superseded by v2.

### C-7 — "Integrity accepts a claim owned by the direct superseding intent"

**Incomplete, and it caused an outage.** Only one hop was accepted, so a legal
`A -> B -> C` chain was reported `CLAIM_OWNERSHIP_MISMATCH`. Because recovery and
retention refuse to proceed on an integrity problem, that ledger could not be
reopened and could not be compacted. Integrity now walks the whole chain, bounded
and cycle-checked.

### C-8 — "Validating the whole supersession chain means checking ancestry"

**Incomplete.** PR #19 walked the chain and accepted a claim owner that was a
descendant, but never checked the disposition of the links in between. A chain whose
intermediate record was `COMMITTED` reported clean:

```text
S3 integrity after legitimate A -> B -> C: {"ok":true,"problems":[]}
S4 committed intermediate in A -> B -> C:  {"ok":true,"problems":[]}
```

A committed target must never hand a key onward, and accepting it on lineage alone
would launder committed history into a retryable state. Every intermediate link is
now required to be `REQUIRES_AUTHORIZATION`, and cycles are detected before link
eligibility so a structural corruption is named as such.

The same review found a test that asserted nothing: "a claim owned by an unrelated
intent is still reported" prepared two unrelated intents, never repointed the claim,
and asserted that a healthy database was healthy. It now tampers with the owner and
requires the specific problem code.

### C-9 — "The compacted-identity guard covers every write path"

**Wrong.** The guard was written into `prepareIntent` and nowhere else, so
`createSupersedingIntent` resurrected a compacted identifier. Integrity then reported
`RESURRECTED_INTENT` on a ledger that no API call could repair:

```text
D2-B registration of reused compacted successor ID: OK
D2-B create with compacted identity: OK
D2-B integrity after create: [{"intentId":"intent-d2-retired","problem":"RESURRECTED_INTENT"}]
```

The guard is now one shared `assertIdentityUnused`, called from both write paths.

### C-10 — "Retention eligibility only needs the direct-successor exclusion"

**Incomplete, and it produced a livelock.** A multi-generation absent chain was
selected in one sweep; the second tombstone collided on the natural-key primary key, so
the transaction aborted with `E_LEDGER_INVARIANT` while integrity reported nothing
wrong — and every later sweep failed identically.

```text
D2-A multi-generation retention: E_LEDGER_INVARIANT
D2-A integrity after sweep: []
```

Eligibility now also requires that a record still owns the keys it targets, and that no
other tombstone already constrains them. The exclusion applies only to the class that
writes a key constraint: a `FAILED_SAFE` record retains none, so it stays eligible even
when its key belongs to its original — excluding it would strand every failed-safe
successor.

A consequence worth stating: an intermediate generation whose key is retained elsewhere
is never compacted. That is deliberate, it blocks no other work, and reclaiming those
rows would need a per-target ownership model that this phase does not justify.

---

## Open deferrals

### D-1 — The ledger is stricter than the intent contract on unknown outcomes

|             |                                                                     |
| :---------- | :------------------------------------------------------------------ |
| Where       | `packages/ledger/src/claims.ts`, `claimDispositionFor`              |
| Contradicts | `docs/contracts/intent-v1.md` ("Human retry authorization")         |
| Guard       | `packages/ledger/src/claims.test.ts` pins the divergence explicitly |

`UNKNOWN_OUTCOME` and `NEEDS_HUMAN_RESOLUTION` retain an `UNRESOLVED` claim. The
intent contract says a valid grant may cover them. `docs/contracts/ledger-v1.md`
says `UNRESOLVED`, so the two contract documents disagree.

**Why deferred:** choosing a side changes collision semantics, which per
`AGENTS.md` requires a transition-matrix update plus a contract document change in
the same commit. That is a product decision, not a bug fix.

**To close:** decide which document is authoritative for these two states, then make
the other side match and delete the corresponding entry from `DIVERGENT_STATES` in
`claims.test.ts` — the test will fail until both are updated together.

### D-2 — `supersededByIntentId` is permanently `null`

|            |                                                                                                    |
| :--------- | :------------------------------------------------------------------------------------------------- |
| Where      | `packages/schema/src/transitions.ts` (`buildSupersedingIntent`), `intents.superseded_by_intent_id` |
| Blocked by | `docs/contracts/intent-v1.md`: a superseding intent "leaves the original record byte-identical"    |

The record models a forward link, and the column is persisted, but no code path
ever sets it. Because the original record must stay byte-identical, it **cannot**
be set on the original — the forward edge is derived by querying
`intents_supersedes_idx` in reverse.

**Why deferred:** the field is not wrong, it is reserved. Implementing it would
require relaxing the immutability rule for original records, which is a contract
change.

**To close:** either delete the field and the column in a versioned migration, or
introduce an explicit derived-view API (`getSupersedingIntents`) and document the
field as reserved in the JSON Schema.

### D-3 — The pure root export still requires a native dependency at install time

|       |                                |
| :---- | :----------------------------- |
| Where | `packages/ledger/package.json` |

`better-sqlite3` is a plain `dependency`, so a consumer of the pure
`@safepulse/ledger` contract still installs a native module. The import graph is
pure (asserted by `packages/ledger/src/purity.test.ts`), but installation is not.
glibc, musl, Windows, and arm64 variance therefore becomes a failure mode of the
_contract_ package.

**Why deferred:** the fix is a package split, not a patch.

**To close:** move the adapter into `@safepulse/ledger-sqlite` (or demote to
`optionalDependencies` and document the fallback). Then the contract package has no
native dependency at all.

### D-4 — `ledger_events` grows without bound

|       |                 |
| :---- | :-------------- |
| Where | `ledger_events` |

Both tombstone classes now ship, so the retention half of this finding is closed:
`FAILED_SAFE` records leave a digest tombstone, and absent or aborted records leave a
full-record tombstone plus a retained key constraint, with atomic rehydration for an
authorized retry.

What remains is the audit log. `ledger_events` has no foreign key to `intents` and no
retention policy of its own, so rows outlive the records they describe and accumulate
forever. It is deliberately append-only, which is right for audit and wrong for
growth.

**To close:** define an operator-visible event retention window, or partition the
table by age so old events can be dropped wholesale.

### D-6 — `@safepulse/core` is vestigial

|       |                 |
| :---- | :-------------- |
| Where | `packages/core` |

The package exports one string constant (`CORE_PACKAGE_NAME`) from the initial
vertical slice. It costs a workspace member, a build, and CI time.

**To close:** delete it once nothing references it, or give it the shared
error/result primitives that ledger and fingerprint currently duplicate.

### D-8 — Disk-capacity exhaustion, power loss and real commit faults are not covered

|          |                                                          |
| :------- | :------------------------------------------------------- |
| Where    | `packages/ledger/test/recovery/storage-failures.test.ts` |
| Contract | `docs/contracts/ledger-v1.md` §Required test coverage    |

An earlier version of the suite tried to force capacity exhaustion with
`PRAGMA max_page_count`. That pragma is **per connection**, so it cannot be injected
through the public API: the test asserted a failure that never happened and would
have passed for the wrong reason. It was removed rather than left as decoration.

Power loss is likewise unproven. Killing a process proves crash consistency across
process death; it does not prove behaviour across a power cut or a filesystem that
reorders writes.

A real engine failure inside `COMMIT` is likewise not injected: the commit boundary
is tested with a substituted executor, which proves the adapter never reports
success after a failed commit, but a trigger or a fake executor is not a real
engine fault. Read-only refusals are now covered, with the POSIX-only assertion
recorded in the contract.

The version-5 compatibility window inherits this scope. `schema-upgrade.test.ts`
proves the system recovers from the **states** a crash leaves behind — a rolled-back
compatibility transaction, and a database committed at version 5 but never acquired.
It does not kill a process inside `openLedgerStore`. Closing that gap needs an
injectable fault point in the startup path, which is the same missing capability as
the commit-fault case above, and is deferred with it rather than claimed as covered.

**To close:** either state the limits explicitly (current state, done in the
contract) or test against a bounded filesystem in CI, which needs a container or a
loop device, plus fault injection below the SQLite driver.

### D-11 — A generic effect failure can record an outcome without a correlated model event

|          |                                                              |
| :------- | :----------------------------------------------------------- |
| Where    | `packages/daemon/src/node-store.ts` (`scheduleEffect` catch) |
| Contract | `docs/contracts/daemon-v1.md` §Startup and shutdown errors   |

`scheduleEffect` catches an unexpected throw and records it through `recordEffectFailure`, but
that path does not schedule a model failure event. A startup or reacquisition attempt can
therefore hold an outcome without leaving `RECOVERING`, so `start()`/`reacquire()` wait for a
completion that never arrives. Every production effect body currently has a targeted catch, so
no ordinary-path defect is demonstrated; E2 Step 7 deliberately left this out to keep the
correction narrow.

**To close:** make the generic catch schedule the correlated failure event its specific catch
would (`open-failed`, `recovery-failed`, `store-close-failed`, or the heartbeat/listener
equivalent), and cover it with an effect-gate fault that would otherwise wedge `start()`.

**E4.3 disposition (2026-12-19):** reviewed the effect bodies one by one against the generic
catch in `scheduleEffect`. Findings:

- **`run-recovery` has one unguarded await**: `isoOf(this.now())` (node-store.ts, `run-recovery`
  case) sits **outside** any try/catch. A clock that returns `NaN` (making `new Date(NaN)`
  throw a `RangeError`), or a test-injected `nowMs` that throws, escapes into the generic
  catch. The effect's `recoveryOutcomes` entry is recorded, but no `recovery-failed` event is
  scheduled, so `runRecovery()`'s `waitFor` — which requires both the outcome _and_
  `state.recovery` to clear — waits forever with no timeout. `open-store` guards the same
  call inside its try/catch (node-store.ts, `open-store` case); `run-recovery` does not.
- **Two dependency calls are trusted to return failure Results rather than throw**:
  `set.listen()` (`bind-listeners`) and `set.close()` (`unbind-listeners`). If either rejects
  instead of returning its failure envelope, the generic catch fires. For a startup/reacquire
  attempt the outcome is recorded but no `*-failed` event is scheduled, so `start()`/
  `reacquire()` (`waitFor` with no timeout) never settle. For an unbind during shutdown,
  `close()` is saved by the teardown-failure wait it uses, but the model keeps the listeners in
  `UNBINDING` forever and no `listeners-unbind-failed` ever fires.
- **The waiters this wedges all poll `waitFor` with `timeoutMs === undefined`**, so there is no
  upper bound; only a model event or an abandoned drain can unblock them.
- Everything else is guarded: `open-store`, `close-store`, `start/stop-heartbeat`,
  `settle-recovered-intent`, and `resolve-drain-abandoned` either catch inside the effect body or
  only touch non-throwing state. `waitGate` itself cannot throw.
- The same family of hole exists one layer up for effects that are scheduled without any catch:
  `scheduleVerifyIntegrity` and `heartbeatOnce` run under `schedule()`, which swallows rejections
  silently. That failure mode leaves no outcome and no event at all rather than the half-reported
  one above.

No production-reachable path was demonstrated: with the default clock and the shipped adapters,
every store and transport failure surfaces as a returned `Result`, so the generic catch is
unreachable in production paths today. Reaching it requires an injected hostile clock or an
adapter that violates its Result-returning contract. Accordingly this finding is **narrowed, not
closed**, and the E4.3 race-matrix suite deliberately pins adjacent behaviours (e.g. a lease loss
can only be observed once the mutation holding the gate settles) rather than pretend this path is
covered.

**Still open** — what closes it, in order:

1. Guard `isoOf(this.now())` in `run-recovery` the same way `open-store` does, and either
   try/catch `set.listen()`/`set.close()` into their dedicated failure paths, or wrap the
   generic catch so it schedules the correlated failure event for the effect kind it caught
   (the approach the original text proposes).
2. Give `start()`, `reacquire()` and `runRecovery()` a bounded `waitFor` timeout that fails
   closed, so even an unforeseeable future escape degrades to `E_DAEMON_INVARIANT` instead of
   an unbounded wait.
3. Cover each with an effect-gate or injected-clock fault test that would otherwise wedge.

### D-12 — A gate fault after a real listener bind can leave an untracked bound set

|          |                                                               |
| :------- | :------------------------------------------------------------ |
| Where    | `packages/daemon/src/node-store.ts` (`bind-listeners` effect) |
| Contract | `docs/contracts/daemon-v1.md` §Startup ordering               |

When the effect gate faults after `listen()` has really succeeded, the adapter closes the
listener set and reports the definitive `listeners-bind-failed`. If that close also fails, the
set may still be bound at the OS level while the model has moved on: `listeners` is `NONE`, no
future cleanup re-emits `unbind-listeners`, and the set is dropped from the attempt registry.
The cleanup failure is recorded in the teardown slot rather than swallowed, and the gate is a
test seam, so no production path reaches this window; it is a double-fault limit of the
model's definitive-bind-failure rule, not a reported success.

**To close:** either give the model an event for "bind succeeded, unbind unconfirmed" (keeping
the resource pending like `listeners-unbind-failed` does), or keep failed post-bind sets in a
registry that an explicit close drains before reporting `STOPPED`.

**E4.2 cross-check (2026-12-18):** the window is now pinned by a focused integration test
(`ipc-binder.test.ts`, "a gate fault after a real bind followed by a failed cleanup never
reports success (D-12)"). Observed behavior under the double fault:

- `start()` fails with `E_DAEMON_INVARIANT` (the bind failure is the reported outcome; never a
  success).
- `close()` reaches `STOPPED` even though the endpoint cleanup failed: the attempt is no longer
  tracked, so the recorded teardown failure is not surfaced to close. This is the exact
  untracked-residual window the finding describes.
- The residual is an _artifact_, not a live listener: the server is closed before the endpoint
  cleanup runs, so the endpoint probes `absent` on both platforms. On POSIX the actual leftover
  is a stashed socket file (a `.closing-*` path): the cleanup renamed it aside, the unlink that
  would have removed it failed, and the model dropped the set, so nothing ever retries that
  unlink. On Windows there is no socket file and no cleanup failure at all.
- A later coordinator on the same endpoint starts and closes cleanly (`READY`, then `absent`);
  the stranded stash remains behind on POSIX, untracked, which is exactly the documented limit.

Disposition: stays **open as a documented limit**, narrowed by this test. The gate is a test
seam, so no production path reaches the window, and the residual is recoverable by the normal
bind path rather than being a live listener. Closing the finding outright would require one of
the two model changes above; the test does not implement either, it pins the current behavior so
any future change to this discipline is caught.

---

## Closed

| Finding                                                                          | Closed by                                                                                                                                                                                                                                                                                                                                                                                                                          |
| :------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-9 — Node coordinator was not linearized across Promise boundaries              | E2 Step 6 (ADR 0009): FIFO turn/effect runtime in `node-store.ts`, separate executing/queued request set, per-attempt/recovery/store-generation correlation, generation-tagged `lease-lost`, completion-based heartbeat stop in the pure model, and deterministic gated real-ledger race tests (`coordinator-linearization.test.ts`).                                                                                              |
| D-10 — Repeated `shutdown` while `STOPPING` contradicted the admission matrix    | E2 Step 6: existing refusal preserved; `daemon-v1.md` matrix now says `no` instead of `no-op`, with the first shutdown owning the drain and an integration refusal test.                                                                                                                                                                                                                                                           |
| `runRetention` failed with `E_LEDGER_IO` on a superseded `FAILED_SAFE` intent    | `ON DELETE SET NULL` on `retry_authorizations.consumed_by_intent_id`; a superseding intent now returns its borrowed claim to the original — superseded by migration v2 / ADR 0003: `retry_authorizations` has no foreign keys to `intents`; triggers enforce immutable history.                                                                                                                                                    |
| `inspectIntegrity` reported `MISSING_CLAIM` after a legitimate retry             | Integrity now models "exactly one live owner per natural key" and accepts a claim owned by a superseding intent                                                                                                                                                                                                                                                                                                                    |
| Integrity ignored `record_json.intentId` and projection columns                  | `parseRow` refuses a row whose record names a different intent; integrity compares every projection column                                                                                                                                                                                                                                                                                                                         |
| Public read paths could throw a raw engine exception                             | All reads go through `guard`, and `no-restricted-syntax` now bans `throw` in `packages/ledger/src/node`                                                                                                                                                                                                                                                                                                                            |
| `E_LEDGER_IO` masked constraint violations                                       | New bounded code `E_LEDGER_INVARIANT` for `SQLITE_CONSTRAINT*`                                                                                                                                                                                                                                                                                                                                                                     |
| `remainingEligibleCount` undercounted                                            | Computed with a query over eligible rows instead of the fetch window                                                                                                                                                                                                                                                                                                                                                               |
| `:memory:` was documented but cannot hold a WAL journal                          | Rejected explicitly with `UNSUPPORTED_IN_MEMORY` and documented                                                                                                                                                                                                                                                                                                                                                                    |
| Open-time WAL acquisition had no retry budget                                    | `busy_timeout` is now set before `journal_mode`                                                                                                                                                                                                                                                                                                                                                                                    |
| Integrity swept without a read transaction                                       | `BEGIN DEFERRED` snapshot                                                                                                                                                                                                                                                                                                                                                                                                          |
| `schema` and `fingerprint` had no purity guard                                   | `packages/schema/src/purity.test.ts`, `packages/fingerprint/src/purity.test.ts`                                                                                                                                                                                                                                                                                                                                                    |
| D-5 — recovery documented as a precondition but never enforced                   | Mutation gate enforced in `inTransaction`; `E_LEDGER_RECOVERY_REQUIRED`; `docs/adr/0002-recovery-ownership.md`                                                                                                                                                                                                                                                                                                                     |
| Integrity resolved claim owners in one order-dependent pass (C-4)                | Two-pass sweep, found by the contention suite                                                                                                                                                                                                                                                                                                                                                                                      |
| Integrity problems were ignored by recovery and retention                        | Both verify integrity inside their transaction and refuse with `E_LEDGER_CORRUPT`                                                                                                                                                                                                                                                                                                                                                  |
| The commit boundary was untestable                                               | `packages/ledger/src/node/transaction.ts` and `transaction.test.ts`, including a failing `COMMIT`                                                                                                                                                                                                                                                                                                                                  |
| Retention reset a consumed grant and allowed replay (C-6)                        | Grant-referenced records are never compactable; `consumed_by_intent_id` is `ON DELETE RESTRICT` — superseded by migration v2 / ADR 0003: no foreign keys to `intents`; engine triggers forbid deletion and any update except setting `consumed_by_intent_id` from NULL; a consumed grant no longer blocks compaction (only an unconsumed grant original does).                                                                     |
| Retention wedged on a grant-referenced original (C-6)                            | Same predicate; unrelated work still compacts                                                                                                                                                                                                                                                                                                                                                                                      |
| Integrity accepted only one supersession hop (C-7)                               | Ancestry walk over the whole chain, bounded and cycle-checked                                                                                                                                                                                                                                                                                                                                                                      |
| "Unacknowledged" crash windows were acknowledged (C-5)                           | Three silent checkpoints asserted with `runToAbruptExit`                                                                                                                                                                                                                                                                                                                                                                           |
| Same-grant multi-process consumption was untested                                | R3a presents one grant from six processes                                                                                                                                                                                                                                                                                                                                                                                          |
| Read-only database failure was untested                                          | `read-only storage` case, POSIX-enforced assertion                                                                                                                                                                                                                                                                                                                                                                                 |
| Race harness killed workers on success and ignored fixture failure               | Children exit naturally; abort tears down; only aborts kill                                                                                                                                                                                                                                                                                                                                                                        |
| Journal read errors were treated as "no invocation"                              | Only `ENOENT` is empty; other errors fail the test                                                                                                                                                                                                                                                                                                                                                                                 |
| Integrity accepted a chain without validating intermediate dispositions (C-8)    | Per-link `REQUIRES_AUTHORIZATION` requirement; negative matrix covers committed intermediates                                                                                                                                                                                                                                                                                                                                      |
| An "unrelated owner" test asserted nothing (C-8)                                 | Replaced with tamper-based fixtures requiring specific problem codes                                                                                                                                                                                                                                                                                                                                                               |
| Migration 4 was edited in place after being merged                               | Frozen at its merged shape; process identity moved to schema version 5, so one version means one shape                                                                                                                                                                                                                                                                                                                             |
| A version-4 database without `process_key` would crash on its first write        | Upgraded additively before bootstrap, preserving `owner_id`, the fencing token, and any live lease; a version-4-only build now refuses it                                                                                                                                                                                                                                                                                          |
| An earlier build could open a newer database whose version it claimed to support | Version 5 is the boundary; measured against a real build of the previous commit, which now returns `E_LEDGER_UNSUPPORTED_SCHEMA`                                                                                                                                                                                                                                                                                                   |
| A newer-schema database was written to before the version check ran              | The check runs before the compatibility step; a build never writes to a database it does not understand                                                                                                                                                                                                                                                                                                                            |
| An upgrade could have been mistaken for a takeover                               | Compatibility step transfers nothing: a live legacy lease still refuses a newcomer, and an expired one increments the token exactly once                                                                                                                                                                                                                                                                                           |
| Open-time `close()` could replace the primary failure                            | `closeQuietly`; pragma verification moved inside the guarded region                                                                                                                                                                                                                                                                                                                                                                |
| Retention could not compact a grant-referenced record (D-4, partial)             | Migration v2: authorization identifiers are history, not foreign keys; immutability enforced by triggers                                                                                                                                                                                                                                                                                                                           |
| `FAILED_SAFE` compaction left no audit trace (D-4, partial)                      | `failed_safe_tombstones` with SHA-256 of the stored record; `RESURRECTED_INTENT` integrity problem                                                                                                                                                                                                                                                                                                                                 |
| A compacted identifier could be reused                                           | `prepareIntent` refuses with `reason: COMPACTED_IDENTITY`                                                                                                                                                                                                                                                                                                                                                                          |
| Absent/aborted records had no tombstone (D-4)                                    | Migration v3: `retained_record_tombstones` plus `retained_key_constraints`; collision consults constraints, retry rehydrates atomically                                                                                                                                                                                                                                                                                            |
| A retry could not be registered after its original was compacted                 | `readRecordForValidation` resolves live or retained records for every authorization check                                                                                                                                                                                                                                                                                                                                          |
| Compacted identity could be resurrected through `createSupersedingIntent` (C-9)  | Shared `assertIdentityUnused` in both write paths                                                                                                                                                                                                                                                                                                                                                                                  |
| Multi-generation compaction livelocked retention (C-10)                          | Ownership and retained-constraint exclusions in eligibility                                                                                                                                                                                                                                                                                                                                                                        |
| `REHYDRATED` events were backdated to the grant timestamp                        | Stamped with the retry attempt (`request.createdAt`)                                                                                                                                                                                                                                                                                                                                                                               |
| Integrity reported `MISSING_CLAIM` across a tombstone boundary                   | Ancestry resolved over live records _and_ retained tombstones                                                                                                                                                                                                                                                                                                                                                                      |
| D-7 — recovery assumed a single owner; nothing enforced it                       | Exclusive ownership enforced at the storage boundary, not only in the daemon: `BEGIN IMMEDIATE` acquisition before migrations, fencing at start, at checkpoints, and before commit, per-process fencing (`process_key`, schema v5), member connections that cannot renew, release, or recover; cross-process contention suite and two-process refusal test. ADRs 0004 and 0005; PRs #25–#28. The daemon lifecycle remains E2 scope |
| Deleting ownership history silently reset the fencing token                      | A database at schema version 4 or later with no ownership table or row is refused with `E_LEDGER_UNSUPPORTED_SCHEMA` and no write; a fresh or version-1..3 database is unaffected                                                                                                                                                                                                                                                  |
| A member connection could write to a database it was not issued for              | Supported-version and ownership-history checks run before the journal-mode switch on the member open path too                                                                                                                                                                                                                                                                                                                      |
| The migration freeze covered versions 1–4 and normalised whitespace              | All five shipped versions are frozen; statements are hashed verbatim, so a reformat fails, and version 5 carries a behaviour manifest that runs against the definition itself                                                                                                                                                                                                                                                      |
| A sweep renewal was not visible to a later open in the same process              | Renewal is published only after commit, and membership is decided by the row rather than local expiry; a second handle now joins instead of acquiring a new generation and releasing the live lease                                                                                                                                                                                                                                |
| Startup-cleanup tests never reached the cleanup path                             | The fixture now forces a failure after bootstrap (version-3 database plus a blocking migration trigger), verified by removing the release and watching it fail                                                                                                                                                                                                                                                                     |
| A degraded coordinator with outstanding work could never drain or reacquire      | Reacquisition is not gated on a drain; the reacquisition's recovery resolves the outstanding dispatches and the operator is shown the count first                                                                                                                                                                                                                                                                                  |
| Two events existed in the model with no case in either switch                    | `quiesce-resolved` and `drain-completed` deleted; an event with no case is a matrix cell that means nothing                                                                                                                                                                                                                                                                                                                        |
| Recovery had no way to say which dispatches it promoted                          | `recovery-completed-with` carries the recovered intent ids; the coordinator settles exactly those, and the outstanding set has no bulk clear                                                                                                                                                                                                                                                                                       |
| Teardown was only reachable through a graceful shutdown                          | `close` is admitted in every state, is two-phased, and is the one operation allowed to interrupt an attempt; abandoned drains resolve with a distinct code                                                                                                                                                                                                                                                                         |
