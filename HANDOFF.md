# SafePulse Handoff

**Last updated:** 2026-12-15, after E2 Step 4 (acceptance surface) implementation on
`feat/daemon-acceptance-surface` (uncommitted at handoff time).

**Merged `main` tip:** `2afbd40` (PR #38, the corrective lifecycle rewrite). Remote `main`
is identical; no open PRs.
**Active branch:** `feat/daemon-acceptance-surface` — `main` + the Step 4 working tree
(see "Uncommitted work" below). Do not start from `main` and rediscover it; review the
working tree first.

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

| Package                  | Export surface                                   | Role                                                                                                                                                                                                                                                                      |
| :----------------------- | :----------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@safepulse/schema`      | `.` (pure)                                       | Frozen intent records, state machine, evidence, errors, JSON Schema. No Node I/O/time/random/network/process/fs/env in `src`. Generated contracts in `packages/schema/contracts` — never hand-edit; regenerate with `pnpm --filter @safepulse/schema contracts:generate`. |
| `@safepulse/fingerprint` | `.` (pure) + `./node` (only Node digest adapter) | Canonicalization (RFC 8785), redaction, classification, salted-HMAC equality. Machine salt is **injected by callers**, never read from env/fs inside the package.                                                                                                         |
| `@safepulse/ledger`      | `.` (pure contract) + `./node` (better-sqlite3)  | Durable SQLite WAL intent ledger: storage, exclusive ownership + fencing (`process_key`, schema v5), integrity, retention/tombstones, migrations v1–v5 (frozen, SHA-256 guarded), crash-window recovery.                                                                  |
| `@safepulse/daemon`      | `.` (pure) + `./node`                            | Coordinator lifecycle state machine (pure reducer), outstanding-dispatch set, Node store facade. **No IPC/listeners yet** — E3.                                                                                                                                           |
| `@safepulse/core`        | `.`                                              | Vestigial (finding D-6); do not build on it.                                                                                                                                                                                                                              |

Purity guard: import-graph walk from each package's `src/index.ts` (comments stripped, no
allowlist), enforced by `purity.test.ts` in each package. Only `*/node` subpaths may import
Node built-ins.

## 3. Merged history (PRs #1–#38, all on `main`)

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
- **Daemon (#32–#38):** lifecycle decisions (ADR 0006), daemon package scaffold with
  purity guard (#34), lifecycle-model remediations (#35–#37 merged as `74cb779`),
  corrective rewrite (#38 merged as `2afbd40`).

Current test counts on the working tree (2026-12-15): **388 unit, 168 integration,
33 recovery**; daemon integration alone: 5 files, 39 tests (exports + four acceptance suites).

## 4. Uncommitted work — E2 Step 4: daemon acceptance surface

Branch `feat/daemon-acceptance-surface` (started from `main` at `2afbd40`) implements the
acceptance surface of `docs/contracts/daemon-v1.md` "Required tests" items 1–29 against the
real SQLite ledger. **Not committed; awaiting review approval.**

What landed:

- `packages/daemon/src/node-store.ts` — the real coordinator behind
  `@safepulse/daemon/node`: `start()` drives open → integrity → recovery → (no-op) bind →
  heartbeat → READY; `quiesce`/`resume`/`reacquire`/`shutdown`/`close`/`heartbeat`;
  agent + operator facades with structural authority split (ADR 0007); effect pump over the
  pure model; `E_LEDGER_*` passes through unchanged.
- `packages/daemon/src/errors.ts` — `CoordinatorError` (`DaemonError | LedgerError`) and
  `CoordinatorResult<T>`; `packages/daemon/src/index.ts` exports both.
- `packages/daemon/src/lifecycle-model.ts` — two admission corrections (see below).
- Two contract amendments in `docs/contracts/daemon-v1.md` (settlement refusal code is
  `E_DAEMON_SETTLEMENT_NOT_OUTSTANDING`; outstanding identity is `intentId` alone) — these
  match the merged, tested model of PR #38.
- Test support: `packages/daemon/test/support/fixture.ts` — real ledger in a temp dir,
  controllable clock, manual heartbeat scheduler, competitor-store helper for forcing
  `E_LEDGER_OWNERSHIP_LOST` by advancing the clock past the lease TTL.
- Suites: `quiescence-lifecycle.test.ts` (items 1–5, 11–13), `degradation-reacquisition.test.ts`
  (items 6–10, 20–21), `shutdown-close.test.ts` (items 14–19, 22, 29),
  `attempt-races.test.ts` (items 23/24/26/27/28).

Behavioural notes to review:

- Shutdown auto-completes once the outstanding set drains: the store closes itself and the
  coordinator reaches `STOPPED` without a second `shutdown()` call. (Verified in tests.)
- `quiesce` is admitted (no-op) while already QUIESCING; `shutdown` is admitted only from
  READY/QUIESCING; both pinned in the unit suite.
- `E_DAEMON_INVARIANT` is used when the injected scheduler throws on start.
- Divergence from recovery is not projected onto `status()` (contract lists only
  lifecycle/health/startup/count/schemaVersion/origin); it is asserted at model level only.
- Items 25/26-late-bind/29 are covered at model level (see remediation suite); integration
  covers the race shapes the facade can observe deterministically.

Red-first verified: stashing the implementation and rebuilding makes 34 of 39 new
integration tests fail; restoring it returns to green. Unit suite: 388 passing.
**Next:** review → full gate → commit → push → PR. **Commit/push requires explicit user
approval.**

## 5. Roadmap and what is next

Phase plan (each step needs approval; one branch/PR per step):

- **E2 — daemon coordinator lifecycle.** Steps 1–4: model + scaffold merged (#32–#38);
  Step 4 (acceptance surface) is implemented and under review on
  `feat/daemon-acceptance-surface` — see section 4. Then Steps 5–7.
- **E3 — local IPC transport** (named pipe on Windows, Unix socket POSIX; no TCP; 256 KiB
  framing; credentials). Listener cleanup correctness is already modeled; E3 is out of
  current scope.
- **E4 — crash/race matrix through IPC.** **STOP after E4.**
- Later (not started, need approval): MCP/CLI/HTTP interception, reconcilers, sandbox
  anti-bypass, operator TUI.

## 6. Key decisions (do not relitigate without a new ADR)

See `docs/adr/0001–0007`. The load-bearing ones:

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
- C-1…C-10 are corrections-to-earlier-findings (all resolved); D-5, D-7 closed.

## 11. Daemon error codes

`E_LEDGER_OWNERSHIP_HELD`, `E_LEDGER_OWNERSHIP_LOST`, `E_LEDGER_RECOVERY_REQUIRED`,
`E_DAEMON_NOT_READY`, `E_DAEMON_ALREADY_RUNNING`, `E_DAEMON_UNAUTHORIZED`,
`E_DAEMON_PROTOCOL`, `E_DAEMON_OVERLOADED`, `E_DAEMON_DISPATCHES_OUTSTANDING`,
`E_DAEMON_OPERATION_NOT_FOUND`, `E_DAEMON_SETTLEMENT_NOT_OUTSTANDING`, `E_DAEMON_CONFIG`,
`E_DAEMON_INVARIANT`, `E_DAEMON_DRAIN_ABANDONED`, `E_DAEMON_OUTCOME_UNKNOWN`.

## 12. Stop gate

PR #38 (the corrective lifecycle rewrite) is merged. E2 Step 4 (acceptance surface) is
implemented, red-first verified, and awaiting review — it is **not committed or pushed**.
Do not begin E2 Step 5+, E3, E4, or any interception/reconciler/sandbox work without explicit
approval of the next step. Stop after E4.
