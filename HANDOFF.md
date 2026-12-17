# SafePulse Handoff

**Last updated:** 2026-12-17, after E3.4 (IPC dispatcher and limits) was merged as PR #47
(squash `25d8e92`). `main` is green.

**Merged `main` tip:** `25d8e92` (PR #47, E3.4 dispatcher and limits, on top of `ec8b1e8` /
PR #46 E3.3). The stale remote branch `feat/daemon-ipc-protocol` (PR #44's base) still
exists and can be deleted.
**Active branch:** none — `main` is current. Do not start new feature work from `main` without
a fresh branch per task.

> This file was fully rewritten at the daemon-lifecycle handoff. The pre-daemon history is
> compressed into "Merged history"; the per-PR detail lives in git log and
> `docs/deferred-findings.md`.

---

## 1. What SafePulse is

A local side-effect intent ledger and unknown-outcome reconciliation proxy for autonomous
coding/operations agents. Pre-alpha, Apache-2.0, Node.js + TypeScript, Windows-first with
portable Unix/macOS abstractions. `README.md` has the full pitch and safety properties.

Core invariants (never violate, never "fix" by loosening):

- An interrupted/unfinished dispatch is `UNKNOWN_OUTCOME`, never "unsent".
- Unknown/ambiguous is never permission; a timeout means outcome unknown.
- Reconciliation probes are read-only; inconclusive/unauthorized/rate-limited/offline
  probes never prove absence.
- Redact secrets before persistence; never write credentials, raw auth headers, cookies,
  or connection-string passwords to the ledger or logs.
- Persist and fsync an intent **before** any mutating dispatch.
- Agent dispatch APIs stay separate from operator-only resolution/admin APIs.

## 2. Package layout

| Package                  | Export surface                                   | Role                                                                                                                                                                                                                                                                                                                                                  |
| :----------------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@safepulse/schema`      | `.` (pure)                                       | Frozen intent records, state machine, evidence, errors, JSON Schema. No Node I/O/time/random/network/process/fs/env in `src`. Generated contracts in `packages/schema/contracts` — never hand-edit; regenerate with `pnpm --filter @safepulse/schema contracts:generate`.                                                                             |
| `@safepulse/fingerprint` | `.` (pure) + `./node` (only Node digest adapter) | Canonicalization (RFC 8785), redaction, classification, salted-HMAC equality. Machine salt is **injected by callers**, never read from env/fs inside the package.                                                                                                                                                                                     |
| `@safepulse/ledger`      | `.` (pure contract) + `./node` (better-sqlite3)  | Durable SQLite WAL intent ledger: storage, exclusive ownership + fencing (`process_key`, schema v5), integrity, retention/tombstones, migrations v1–v5 (frozen, SHA-256 guarded), crash-window recovery.                                                                                                                                              |
| `@safepulse/daemon`      | `.` (pure) + `./node` + `./node-ipc`             | Coordinator lifecycle state machine (pure reducer), outstanding-dispatch set, pure IPC protocol v1, Node store facade with the coordinator IPC binder, standalone Node IPC transport (framing/credentials/endpoints/client/listener set), E3.4 coordinator-scoped dispatcher with the 128 unresolved-mutation budget and 5-minute operation deadline. |
| `@safepulse/core`        | `.`                                              | Vestigial (finding D-6); do not build on it.                                                                                                                                                                                                                                                                                                          |

Purity guard: import-graph walk from each package's `src/index.ts` (comments stripped, no
allowlist), enforced by `purity.test.ts` in each package. Only `*/node` subpaths may import
Node built-ins.

## 3. Merged history (PRs #1–#45, all on `main`)

- **Phase 0 / foundations:** repo hardening, governance, workflows (SHA-pinned actions),
  gitleaks/pre-commit; schema + state machine; fingerprint (redaction/normalization/
  classification/corpus).
- **Ledger (#15–#23):** storage contract, SQLite core, integrity, retention + tombstones
  (migrations v2–v3), crash windows with real subprocess kills, supersession-chain
  validation, compacted-record handling.
- **Ownership (#24–#31):** ADRs 0004/0005/0007 docs; exclusive ownership enforced in SQLite
  (fence at start + checkpoints + pre-commit); process identity as schema v5 (v4 frozen);
  migrations frozen with SHA-256; renewal published only after commit via `afterCommit`;
  degraded settlement refused by fence with `E_LEDGER_OWNERSHIP_LOST` passthrough.
- **Daemon (#32–#43):** lifecycle decisions (ADR 0006), daemon package scaffold with
  purity guard (#34), lifecycle-model remediations (#35–#37 merged as `74cb779`),
  corrective rewrite (#38 merged as `2afbd40`), acceptance surface (#39 merged as
  `a3156a2`), admission-matrix test flake fix + HANDOFF refresh (#40 merged as
  `61ccee5`), command/compat parity (#41 merged as `dd920db`), coordinator linearization
  (#42 merged as `daf4429`), settlement/admission teardown correctness (#43 merged as
  `8d4c5c1`).
- **E3.1 (#44, squash-merged as `3b9720c`):** pure IPC protocol v1 envelopes, validation,
  and endpoint naming (see section 4).
- **E3.2 (#45, squash-merged as `371eb15`):** Node IPC transport primitives plus the
  re-audit corrective pass (see section 4).
- **E3.3 (#46, squash-merged as `ec8b1e8`):** coordinator IPC binder — the listener sets are
  bound/unbound as lifecycle effects with completion-based cleanup (see section 4).
- **E3.4 (#47, squash-merged as `25d8e92`):** coordinator-scoped IPC dispatcher with the
  128-slot unresolved-mutation budget and the 5-minute operation deadline (see section 4).

Current test counts on the E3.4 branch (2026-12-17): **461 unit (Windows: 456 passed + 5
platform-skipped; Ubuntu: all 461 run), 254 integration (Windows: 247 passed + 7
POSIX-only skipped; Ubuntu: all 254 run), 33 recovery**; daemon integration alone: 10 files,
125 tests (exports, four acceptance suites, command parity, coordinator linearization, the
Step 7 stop/settlement regressions, IPC transport, the IPC binder, and the IPC dispatcher).
POSIX-only transport, endpoint identity, and binder config tests skip on Windows and run on
Ubuntu CI.

## 4. Recent work and current state

`main` (through PR #47, E3.4) is merged and green. E4 (crash/race matrix through IPC) is
not started and is the next gated step; it requires explicit approval before any work begins.

- **E2 Step 6 — coordinator linearization (merged, closes D-9/D-10):** the Node adapter
  now runs admitted operations, reducer transitions, and effects in one FIFO order (ADR 0009)
  with a separate executing/queued store-request set, per-attempt/recovery outcome maps,
  generation-keyed store handles, generation-tagged `lease-lost`, and generation-bound
  heartbeat callbacks. Heartbeat stop is completion-based in the pure model (`STOPPING` +
  `heartbeat-stopped`/`heartbeat-stop-failed`; bounded walk 314 states / 7,854 transitions).
  Repeated `shutdown` while `STOPPING` remains refused and the matrix now says so.
  `coordinator-linearization.test.ts` forces dispatch/quiesce/recovery, duplicate-attempt,
  recovery-correlation, late-open, heartbeat-stop-failure, repeated-shutdown, and
  effect-gate-fault interleavings deterministically against the real ledger.
- **E2 Step 7 — settlement/admission correctness during teardown (merged):** admission
  now distinguishes a pending heartbeat stop from hard resource teardown. `STOPPING`
  settlement and degraded reads/settlement stay admitted while the store is `OPEN`, even when
  the stop is pending or has failed. Only the settlement that drains the final outstanding
  entry waits for shutdown teardown, so two sequential settlements cannot deadlock. Recovery
  result semantics are pinned: a ledger recovery that committed before `resume`, `shutdown`,
  or `close` reports its actual result, and cancellation does not synthesize a failure.
- **E3.1 — pure IPC protocol and validation (PR #44, merged as `3b9720c`):** adds strict protocol-v1
  envelopes, role-specific operation tables, typed argument validation, safe-read/mutation
  classification, response builders/parsers, and the IPC error codes. Endpoint naming,
  credential text shape, request-limit measurement, pipelining/correlation, queue accounting,
  and operation argument encodings are specified in `daemon-v1.md`.
- **E3.2 — Node IPC transport primitives (this branch, PR #45, base `main` after the #44
  merge):** adds the
  `@safepulse/daemon/node-ipc` entrypoint — bounded NDJSON framing with duplicate-key
  rejection, per-role credential generation/file loading (0600 on POSIX) with constant-time
  comparison, role endpoint resolution with owner-only runtime-directory enforcement,
  conservative stale-socket probing and identity-checked cleanup, a per-connection
  handshake-gated server session with pause-based backpressure, a rollback-safe listener
  set with per-listener connection limits, and a client whose timeouts/disconnects resolve
  as `E_DAEMON_OUTCOME_UNKNOWN` without cancelling server work. No coordinator binder,
  dispatcher, or lifecycle behavior is added.
- **E3.2 corrective pass (same branch, after an independent re-audit):** seven findings
  fixed before merge. (1) Correlation IDs are now single-use per connection — a timed-out
  ID is tombstoned and reuse is refused, so a late response can never resolve a newer call
  that recycled the ID. (2) The stale-probe captures the socket file's device/inode identity
  before connecting and stale removal is licensed only against that identity; a replacement
  appearing mid-probe survives. (3) Listener `close()` propagates bounded cleanup failures
  instead of reporting success: the set stays `closing`, retries only unconfirmed steps, a
  stashed replacement is retried back rather than lost, concurrent closes are single-flight,
  and a failed bind rollback keeps the original failure marked `rollbackCleanup`. (4) The
  16-frame limit is a hard decode-time budget: excess complete frames wait in the decoder's
  byte-capped (1 MiB) remainder and drain as work completes; no frame is dropped or failed
  for arriving in a burst. (5) A session failure latches `closing` before the failure frame
  flush: no new handler starts for already-queued requests, and a second failure cannot emit
  another frame. (6) Handshake timeout (contract default 10 s, per-listener override,
  injected scheduler, unref'd production timers) fails idle unauthenticated connections with
  the bounded handshake frame. (7) `runtimeDir === cwd` (the repository root itself) is
  rejected. The client timeout acceptance test now runs on the injected manual clock; no
  transport assertion depends on wall-clock scheduling.
- **E3.3 — coordinator IPC binder (PR #46, merged as `ec8b1e8`):** step 5 of the
  startup ordering is now real. `DaemonOptions.ipc` (optional) carries instance, runtimeDir,
  pre-loaded credentials, and documented test seams; `createCoordinator` validates it eagerly
  (credentials themselves are loaded by the host before the synchronous factory, per the
  contract). The `bind-listeners` effect binds a real listener set - the first attempt uses
  the set built at creation, later attempts build their own because a closed set cannot be
  re-listened - and `unbind-listeners` closes it, mapping a failed close to the new
  `listeners-unbind-failed` event so `STOPPED` is never published over a live listener and an
  explicit close retries. A gate fault before the unbind reports failure, never a completed
  unbind; the close-during-bind window executes the model's late-bind obligation against the
  real set. Unbind failures are recorded under the caller's teardown key
  (`currentStoreAttemptId() ?? 0`), not the effect's attempt id, so a stale listener attempt
  during reacquisition still fails `close()` instead of hanging; the trivial-unbind (no bound
  set or no-IPC no-op) branch honors the after-effect gate and reports failure on a fault.
  Ten real-ledger tests cover happy path, bind rollback, unbind failure + retry, stale
  attempt-id unbind failure during reacquisition + close retry, trivial-unbind gate fault +
  retry, late bind, pre-unbind gate fault, reacquisition rebinding, and config rejection.
  Residual: D-12 (gate fault after a real bind plus a failed close can leave an untracked
  bound set; test-seam-only double fault).
- **E3.4 — dispatcher and limits (PR #47, merged as `25d8e92`):** the bound listeners
  now answer. One coordinator-scoped dispatcher (`node-ipc-dispatcher.ts`) is created per
  coordinator and shared by every listener set, including the set bound after reacquisition.
  Routing is exhaustive over the protocol's operations: agent frames go to the agent facade,
  operator frames to the operator facade; the coordinator's FIFO stays the only execution and
  linearization queue. Mutation slots (128, including the executing mutation) are reserved
  before invocation and released only when the facade operation actually settles — a client
  timeout, server deadline, disconnect, or listener close never releases one — so the budget
  holds across rebinds. Overload is refused before invocation as `E_DAEMON_OVERLOADED` with
  `details: { retryable: "false" }` and no agent actions; safe reads
  (`getIntent`, `listClaims`, `status`, `evaluateIntentCollision`, `inspectIntegrity`,
  `describe`) consume no slot. An operation pending at the 5-minute deadline answers
  `UNKNOWN` / `E_DAEMON_OUTCOME_UNKNOWN` without cancelling, releasing, or double-answering;
  the late settlement only frees the slot. Parser-produced `E_DAEMON_PROTOCOL` failures take
  the latched session-failure path (one bounded frame, then close); every ordinary refusal
  (overload, admission, ledger conflicts) stays a per-request response. Seven real-ledger,
  real-socket acceptance tests cover the end-to-end mutation path, authority boundaries with
  live sessions, the session-latching protocol failure, the operation deadline (manual IPC
  scheduler, no wall-clock waits), the 128-slot saturation/refusal/drain cycle across both
  listeners, and reacquisition serving a fresh client on the same endpoint. The contract
  (`docs/contracts/daemon-v1.md`) now specifies the dispatcher, the refusal shape, and the
  deadline behavior.

The latest merged PRs:

- **PR #47 (`25d8e92`)** — E3.4 dispatcher and limits: coordinator-scoped dispatcher,
  mutation budget and operation deadline, protocol session latching, dispatcher acceptance
  suite, contract and handoff updates.
- **PR #46 (`ec8b1e8`)** — E3.3 coordinator IPC binder: listener sets bound/unbound as
  lifecycle effects, completion-based cleanup, stale-attempt unbind handling, binder
  acceptance suite.
- **PR #45 (`371eb15`)** — E3.2 Node IPC transport primitives + re-audit corrective pass.
- **PR #44 (`3b9720c`)** — E3.1 pure IPC protocol and validation.
- **PR #43 (`8d4c5c1`)** — E2 Step 7 settlement/admission correctness during teardown:
  pending-stop admission, final-settlement-only teardown wait, recovery actual-result
  semantics, and D-11 deferred finding.

- **PR #42 (`daf4429`)** — E2 Step 6 coordinator linearization: FIFO turn/effect runtime,
  generation-keyed outcomes, completion-based heartbeat stop, ADR 0009, D-9/D-10 closure, and
  deterministic gated real-ledger race tests.
- **PR #38 (`2afbd40`)** — corrective lifecycle rewrite: attempt/resource correlation,
  completion-based teardown, identity-based recovery, new admission matrix (107,520 cells)
  and a bounded state-space walk (294 states / 7,409 transitions).
- **PR #39 (`a3156a2`)** — E2 Step 4 acceptance surface: `packages/daemon/src/node-store.ts`
  (real coordinator: open → integrity → recovery → (no-op) bind → heartbeat → READY;
  agent + operator facades per ADR 0007; `E_LEDGER_*` passes through unchanged),
  `CoordinatorError` / `CoordinatorResult<T>`, two admission corrections in
  `lifecycle-model.ts`, three contract alignments in `docs/contracts/daemon-v1.md`,
  `test/support/fixture.ts` (real ledger, injected clock, manual scheduler,
  competitor-store helper for forcing `E_LEDGER_OWNERSHIP_LOST`), and four integration
  suites covering daemon-v1.md items 1–29 (items 25/26-late-bind/29 are model-level only).
- **PR #40 (`61ccee5`)** — admission-matrix test flake fix (context product computed
  once, ~300ms instead of intermittent >5s timeouts) and this document refresh.
- **PR #41 (`dd920db`)** — E2 Step 5 command/compat parity: operator-only lifecycle
  (ADR 0008), operator reads, full command-parity suite, ledger catalog corrections, and the
  integration-test 30s bound.

Current verification counts on `main` after E3.4 (2026-12-17): **461 unit (456 passed + 5
platform-skipped), 254 integration (247 passed + 7 POSIX-only skipped), 33 recovery** — all
green locally, as are `format:check`, `lint`, `typecheck`, `build`, `audit`, pre-commit,
gitleaks, and actionlint; two-platform CI green on the merge (and an Integration CI flake fix
for the probe connect budget landed in PR #47's second commit).

Behavioural notes future readers should not rediscover:

- Shutdown auto-completes once the outstanding set drains: the store closes itself and
  the coordinator reaches `STOPPED` without a second `shutdown()` call. (Verified in tests.)
- `quiesce` is admitted (no-op) while already QUIESCING; `shutdown` is admitted only from
  READY/QUIESCING; both pinned in the unit suite.
- `E_DAEMON_INVARIANT` is used when the injected scheduler throws on start.
- Divergence from recovery is not projected onto `status()` (contract lists only
  lifecycle/health/startup/count/schemaVersion/origin); it is asserted at model level only.
- Lifecycle controls are operator-only (ADR 0008): the agent facade carries dispatch,
  settlement, reconciliation, reads, `status`, and `heartbeat` only. An unresolved claim
  blocks collision queries as state `UNKNOWN_OUTCOME` / `E_INTENT_COLLISION_UNKNOWN_OUTCOME`
  regardless of the blocking record's own state.
- The Node coordinator is FIFO-linearized (ADR 0009): a store call and its outstanding-set
  bookkeeping complete in one turn, drain waits live outside the queue, and attempt/recovery/
  store outcomes are keyed by generation. Heartbeat stop is completion-based; a failed stop
  stays `STOPPING` until an explicit close retries it.
- Repeated `shutdown` while `STOPPING` returns `E_DAEMON_NOT_READY`; the first shutdown owns
  the drain (D-10 closed by contract correction).
- A heartbeat stop is not hard teardown (Step 7): while the store is still `OPEN`, `STOPPING`
  settlement and degraded reads/settlement remain admitted even if the stop is pending or
  failed. Hard cleanup (store open/closing, listener bind/unbind, heartbeat start) still wins.
- Only the settlement that drains the final outstanding entry waits for shutdown teardown;
  a non-final settlement returns its own ledger result rather than deadlocking a sequential
  client (Step 7).
- Operator recovery reports the actual committed ledger operation (Step 7): if `resume`,
  `shutdown`, or `close` removes local recovery state before the completion event, the caller
  still receives that report; cancellation does not synthesize a failure.
- IPC client timeouts and disconnects resolve as `E_DAEMON_OUTCOME_UNKNOWN` and never cancel
  server work (E3.2); correlation IDs are single-use per connection, so late responses for
  timed-out IDs can only ever be ignored. The server session is concurrent per connection
  with a hard 16-frame decode-time budget (excess frames wait in a byte-capped decoder
  remainder), a latched `closing` state after any failure, and a 10 s handshake deadline; a
  failed listener-set bind rolls back every partial bind, and listener `close()` reports
  bounded cleanup failures and stays retryable instead of claiming success.
- Node's `server.close()` unlinks whatever file sits at a POSIX socket path, so listener
  close stashes the path aside _before_ the server close and restores replacements after;
  the stale-socket fixture must SIGKILL a forked child (graceful close and worker
  termination both unlink via libuv). Also: unlink-then-create at one path can reuse the
  inode, so replacement fixtures create the replacement while the original still exists
  (guaranteed-distinct inodes) and rename it over the path. (Verified on Ubuntu CI.)
- Integration tests run against built `dist/` artifacts: rebuild (`pnpm --filter
@safepulse/daemon build`) before every integration run or stale artifacts produce confusing
  failures.
- The E3.3 binder binds one listener set per attempt (a closed set cannot be re-listened);
  without an `ipc` configuration the bind effect stays the E2 no-op, so every pre-E3.3 test
  keeps its old shape. As of E3.4 the bound listeners answer through the one
  coordinator-scoped dispatcher: the dispatcher and the listener's role decide authority,
  mutation slots are released only when the facade operation actually settles, and the
  coordinator FIFO stays the only execution queue. Lease loss alone does not unbind —
  listeners stay until cleanup runs (reacquisition or close). `teardownFailures` is a single
  slot per attempt id, so a failing unbind must notify waiters synchronously: a later
  successful store close clears the slot.
- The dispatcher's unresolved-mutation counter lives in the dispatcher closure, not in any
  listener or session, so listener rebinds cannot mint a second 128-slot budget. Session
  close, client timeout, and the 5-minute server deadline never release a slot; only facade
  settlement does. The `status`-after-128-dispatches probe used by the dispatcher tests works
  because per-connection frames are handled in order and safe reads bypass the FIFO.

## 5. Roadmap and what is next

Phase plan (each step needs approval; one branch/PR per step):

- **E2 — daemon coordinator lifecycle.** Steps 1–7 merged (#32–#43). E2 is complete; no
  further E2 work is approved.
- **E3 — local IPC transport** (named pipe on Windows, Unix socket POSIX; no TCP; 256 KiB
  framing; credentials). E3.1 (pure protocol/validation) merged (PR #44, `3b9720c`).
  E3.2 (transport primitives + re-audit corrective pass) merged (PR #45, `371eb15`).
  E3.3 (coordinator binder) merged (PR #46, `ec8b1e8`). E3.4 (dispatcher/limits) merged
  (PR #47, `25d8e92`).
- **E4 — crash/race matrix through IPC.** Not started; requires explicit approval. **STOP after E4.**
- Later (not started, need approval): MCP/CLI/HTTP interception, reconcilers, sandbox
  anti-bypass, operator TUI.

## 6. Key decisions (do not relitigate without a new ADR)

See `docs/adr/0001–0009`. The load-bearing ones:

- `node:sqlite` rejected; `better-sqlite3@13.2.0` (verified registry/license).
- Ownership enforced **inside SQLite**, not only in the daemon (D-7 closed): `BEGIN
IMMEDIATE` acquisition, fencing at start/checkpoints/pre-commit, `process_key` per
  process (schema v5), member connections can't renew/release/recover.
- Lease belongs to the process (generations); renewal published only after commit
  (`afterCommit`); ledger owns the fence, daemon owns the heartbeat cadence (TTL 15 s,
  heartbeat 5 s).
- Two facades, no role parameter (ADR 0007); `createCoordinator`/`start` split; lifecycle
  and health are separate dimensions; shutdown = `STOPPING`; reacquisition is **not**
  drain-gated (the reacquisition's recovery resolves outstanding dispatches).
- Outstanding keyed by `intentId`; quiescence must permit settlement of outstanding work;
  degraded settlement attempted, fails with `E_LEDGER_OWNERSHIP_LOST` unchanged.
- Timeout = `E_DAEMON_OUTCOME_UNKNOWN`.
- Daemon is its own package, pure root + `/node` (ADR 0007); E2 adds no network/pipe/fs
  surface beyond `@safepulse/ledger/node`.
- Node coordinator execution is FIFO-linearized with separate store-request and outstanding
  dispatch draining; attempt/recovery/store outcomes are generation-scoped (ADR 0009).

## 7. Working rules (from AGENTS.md — binding)

- Never commit directly to `main`; one `chore/|feat/|fix/|sec/` branch per task; atomic
  Conventional Commits; inspect `git status`/`git diff` before staging; no force-push, no
  amending pushed commits; `main` fast-forward only.
- No `@ts-ignore`, `type: ignore`, `eslint-disable`, swallowed exceptions, weakened tests,
  `--no-verify`, scanner bypasses, broad secret allowlists, unverified-registry deps, or
  mutable action tags. ESLint bans include `TSAnyKeyword`, `require`, `ThrowStatement` in
  `packages/ledger/src/node`, and several `no-unnecessary-*` rules. Fix the underlying
  issue.
- State-machine changes must update transition-matrix tests and `docs/contracts/intent-v1.md`
  in the same change.
- Never hand-edit generated files (`*/dist`, lockfiles, `packages/schema/contracts`).
- Redact before persistence; intent fsynced before mutating dispatch.

## 8. Environment quirks (this Windows box)

- Node `v22.17.0` local (engines `>=22.13.0 <23`); pnpm pinned `12.29.0` via Corepack.
  **Launcher** (required — direct `corepack pnpm` fails here):
  ```sh
  export COREPACK_HOME="$PWD/.tools/corepack"
  export COREPACK_ENABLE_DOWNLOAD_PROMPT='0'
  export PATH="$PWD/.tools/corepack/v1/pnpm/12.29.0:$PATH"
  ```
- `/tmp` is unreliable on this machine — write scratch/probes to **`C:/tmp/`**
  (e.g. `C:/tmp/sp-arch/`). Probes import from `packages/daemon/dist/`, so rebuild before
  probing; beware stale `dist/` after a failed build.
- Python venv exists for pre-commit (`.venv`); Go is available for gitleaks/actionlint
  (`go run ...@version`).
- GitHub DNS can transiently fail — retry `git`/`gh` network ops.
- Patch traps already hit: identifier min length 8; `PRAGMA max_page_count` is
  per-connection; superseding intent cannot predate authorization; Windows `SIGKILL` =
  non-zero exit; Windows temp cleanup `maxRetries`; POSIX uppercase-temp-path trap.
- `test.fails` (vitest) exists and is self-enforcing, but only for landing a test that
  needs a later step — never merge red CI.

## 9. Full verification gate (run before completing any change)

```sh
git diff --check
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm run build
pnpm run test:integration
pnpm run test:recovery        # vitest.recovery.config.ts, retry:0, 180s
pnpm audit --audit-level=high
python -m pre_commit run --all-files
go run github.com/zricethezav/gitleaks/v8@v8.30.1 git --config .gitleaks.toml --redact --log-opts="--all" .
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/security.yml
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/quality.yml
```

Record actual observed output in the PR/completion report. Windows + Ubuntu CI must both
pass.

## 10. Open deferred findings (`docs/deferred-findings.md` — do not delete, move to Closed)

- **D-1** ledger stricter than intent contract on `UNKNOWN_OUTCOME`/`NEEDS_HUMAN_RESOLUTION`
  (`claims.ts` `claimDispositionFor` vs `intent-v1.md`); product decision, needs matrix +
  contract change together.
- **D-2** `supersededByIntentId` permanently null (reserved field).
- **D-3** `@safepulse/ledger` pure root still installs `better-sqlite3` (package split needed).
- **D-4** `ledger_events` audit log grows without bound.
- **D-6** `@safepulse/core` vestigial.
- **D-8** disk-capacity/power-loss/real-commit-fault coverage gaps (needs injectable fault
  point / bounded fs in CI).
- **D-11** a generic effect failure can record an outcome without a correlated model event
  (`scheduleEffect` catch has no targeted failure event; no production path demonstrates it).
- **D-12** an effect-gate fault after a real listener bind plus a failed set close can leave
  an untracked bound set (test-seam-only double fault; cleanup failure is recorded, never
  swallowed).
- C-1…C-10 are corrections-to-earlier-findings (all resolved); D-5, D-7, D-9, D-10 closed.

## 11. Daemon error codes

`E_LEDGER_OWNERSHIP_HELD`, `E_LEDGER_OWNERSHIP_LOST`, `E_LEDGER_RECOVERY_REQUIRED`,
`E_DAEMON_NOT_READY`, `E_DAEMON_ALREADY_RUNNING`, `E_DAEMON_UNAUTHORIZED`,
`E_DAEMON_PROTOCOL`, `E_DAEMON_OVERLOADED`, `E_DAEMON_DISPATCHES_OUTSTANDING`,
`E_DAEMON_OPERATION_NOT_FOUND`, `E_DAEMON_SETTLEMENT_NOT_OUTSTANDING`, `E_DAEMON_CONFIG`,
`E_DAEMON_INVARIANT`, `E_DAEMON_DRAIN_ABANDONED`, `E_DAEMON_OUTCOME_UNKNOWN`.

## 12. Stop gate

PRs through #47 are merged (`main` at `25d8e92`). E4 (crash/race matrix through IPC) is not
started and requires explicit approval before any work begins. Do not begin E4 or any
interception/reconciler/sandbox work without it. Stop after E4.
