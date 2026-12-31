# SafePulse Implementation Plan

This is the phased implementation plan and status tracker for SafePulse. It is the
plan of record; normative behavior lives in `docs/contracts/*` and binding contributor
rules live in `AGENTS.md`. When this file disagrees with a contract, the contract wins.

Current status: **pre-alpha**, Phase 0–E4 and Phase 5A (5A.1–5A.4) complete. E4.4
(contract/handoff/deferred reconciliation) closed Phase 4; the 5A vertical slice landed
the `ledgerd` host, operator CLI, and first agent shim.
**Everything after E4 requires explicit approval; the project stops after each approved step.**

Each phase lands as one or more focused branches/PRs (`chore/`, `feat/`, `fix/`,
`sec/`), one logical task per branch, atomic Conventional Commits. No phase begins
without the previous stop gate being satisfied and explicit approval.

---

## Phase 0 — Repository hardening and contributor guardrails — DONE

Scope: LICENSE, SECURITY.md, CODEOWNERS, CI workflows (SHA-pinned actions), gitleaks,
pre-commit, pnpm workspace policy, lint/format/typecheck/test gates, Dependabot.

Delivered: hardened repo with the verification gate in `AGENTS.md`. No feature code.

## Phase 1 — Intent contract and state machine — DONE

Scope: `@safepulse/schema` — frozen intent records, state machine, evidence, errors,
Zod schemas, generated JSON Schema contracts (`docs/contracts/intent-v1.md`,
`classification-v1.md`).

State machine (v1): `INTENT_PREPARED → {DISPATCHED, FAILED_SAFE, UNKNOWN_OUTCOME}`;
`DISPATCHED → {COMMITTED, UNKNOWN_OUTCOME}`;
`UNKNOWN_OUTCOME → {RECONCILED_COMMIT, RECONCILED_ABSENT, NEEDS_HUMAN_RESOLUTION}`;
`NEEDS_HUMAN_RESOLUTION → {RECONCILED_COMMIT, ABORTED}`.

Delivered: `packages/schema`, pure domain package, no Node I/O.

## Phase 1.5 — Deterministic fingerprinting, redaction, classification — DONE

Scope: `@safepulse/fingerprint` — RFC 8785 canonicalization, redaction,
mutation classification, salted-HMAC natural-key equality (machine salt injected by
callers), corpus-tested (`docs/contracts/fingerprint-v1.md`).

Delivered: `packages/fingerprint`, pure root export plus an isolated `./node` digest
adapter.

## Phase 2 — Durable intent ledger — DONE

Scope: `@safepulse/ledger` — SQLite WAL storage (better-sqlite3@13.2.0), forward-only
migrations v1–v5 (frozen, SHA-256 guarded), integrity, retention/tombstones, exclusive
ownership with SQLite-enforced fencing and per-process `process_key`, crash-window
recovery (`docs/contracts/ledger-v1.md`, ADRs 0001–0004).

Delivered: `packages/ledger`, pure contract `.` + Node adapter `./node`. Write-ahead
(fsync before dispatch), `UNKNOWN_OUTCOME` on interruption, fenced ownership.

## Phase 3 (E2) — Daemon coordinator lifecycle — DONE (PRs #32–#43)

Scope: `@safepulse/daemon` — pure lifecycle state machine (ADR 0006/0008/0009),
coordinator linearization (FIFO, generation-keyed outcomes), outstanding-dispatch set,
admission matrix, agent/operator facades (ADR 0007), Node store facade, heartbeat with
completion-based stop, settlement/admission correctness during teardown.

Delivered. E2 is complete; no further E2 work is approved.

## Phase 3.5 (E3) — Local IPC transport — DONE (PRs #44–#47)

Scope: local-only IPC (named pipe on Windows, Unix socket on POSIX; no TCP), 256 KiB
framing, per-role credentials, protocol v1 (`docs/contracts/daemon-v1.md`), coordinator
binder, dispatcher with the 128 unresolved-mutation budget and 5-minute operation
deadline. Agent/operator frames route to their facades; the coordinator FIFO stays the
only execution/linearization queue.

- E3.1 (#44, `3b9720c`) — pure IPC protocol and validation
- E3.2 (#45, `371eb15`) — Node IPC transport primitives + re-audit corrective pass
- E3.3 (#46, `ec8b1e8`) — coordinator IPC binder (listeners bound/unbound as lifecycle effects)
- E3.4 (#47, `25d8e92`) — coordinator-scoped dispatcher, mutation budget, operation deadline

## Phase 4 (E4) — Crash/race matrix through IPC — DONE

Scope: crash-window and deterministic race-matrix coverage through the real IPC
transport and real processes. Test-only; no production code changes.

- E4.1 (#49, `607f74c`) — crash windows through real IPC (unacknowledged-dispatch windows)
- E4.2 (#50, `e4c0aab`) — lifecycle/budget crash windows (settlement/shutdown/kill/budget saturation)
- E4.3 (#51, `85d57b2`) — deterministic IPC race matrix (scheduler/gate-driven, zero wall-clock assertions)
- E4.4 — contract/handoff/deferred-findings reconciliation (the phase's close-out).

**STOP after E4.** Do not begin interception, reconcilers, sandbox anti-bypass, or TUI
work without explicit approval.

### Merged review-fix stack

PRs #52–#63 were single-commit branches stacked bottom-up on `main`; all are merged:
ledger integrity target matching, IPC bounded-frame carry (recreated as #73 after
#53 was auto-closed when #52's base branch was deleted), schema resolution-detail
bound, purity import scan, lint restricted-syntax extension, schema forbidden-field
scan, ledger grant-conflict mapping, ledger close/release failure surfacing, IPC
client correlation bound, IPC socket error handlers, ledger retained-constraint
integrity, docs drift cleanup. PR #64 (`chore/handoff-private`) stopped tracking the
private handoff notes; #70 added this plan.

### Post-E4 review-fix stack

PRs #82–#92 followed E4 on `main`:

- #82 `fix(ledger): prevent stale close from evicting live registry entry`
- #83 `fix(ledger): harden open path and tombstone validation`
- #84 `fix(daemon): isolate teardown failure tracking per resource`
- #85 `fix(daemon): harden IPC framing, backpressure, and validation`
- #86 `fix(schema): round-trip validation detail keys and bound evidence dates`
- #87 `fix(fingerprint): close CLI leading-dash and signed-URL redaction gaps`
- #88 `fix(fingerprint): close CLI operand/cluster and HTTP encoded-path bypasses`
- #89 `chore(tests): tighten purity guards and reorder crash test imports`
- #90 `docs: reconcile architecture wording and contract drift`
- #91 `fix(daemon): stop the shutdown sweep retrying a failed unbind`
- #92 `chore(fingerprint): format the generated corpus in corpus:generate`

PRs #93–#96 continued the post-E4 review fixes; #93 closed the flaky-probe issue:

- #93 `fix(daemon): retry inconclusive endpoint probes in ipc-binder tests` (closes #77)
- #94 `fix(daemon): observe teardown failures across reacquisition and close D-11`
- #95 `fix(ledger): verify full intent projections and refuse compacted retry grants`
- #96 `docs: reconcile post-E4 ledger history, tracker, and stale comments`

PRs #97–#108 are the approved remediation of the deferred-findings review (findings
1–11 plus review finding F-A), one PR per approved sub-step:

- #97 `fix(fingerprint): stop secret flags from swallowing long flags`
- #98 `fix(fingerprint): validate MCP manifest and resolve duplicate entries`
- #99 `fix(ledger): reject non-canonical metadata in prepareIntent`
- #100 `fix(ledger): make ownership acquisition atomic and clock-consistent`
- #101 `fix(ledger): bound clock failures and derive collision blocker state`
- #102 `fix(daemon): reserve the handshake id and latch the client terminal state`
- #103 `fix(daemon): bound failure-frame flush and destroy stalled IPC sockets`
- #104 `fix(daemon): return E_DAEMON_DRAIN_ABANDONED when quiesce is overtaken`
- #105 `fix(fingerprint): stop short secret flags swallowing long flags`
- #106 `fix(ledger): bound recovery renewal clock and name the blocking claim state`
- #107 `fix(daemon): bound the normal response drain wait on IPC connections`
- #108 `fix(schema): refuse grant coverage of unknown-outcome collision targets`

Node runtime upgrade (closes #76):

- #109 `chore: coordinated Node 22 to 26 upgrade`

Phase 5 vertical-slice plan (PR #110):

- #110 `docs: record vertical-slice Phase 5A sequencing and ADR 0010`

Open issues: none. Issue **#77** (flaky `ipc-binder` probe under Ubuntu CI load) is closed
by #93; issue **#76** (coordinated Node 22 → 26 upgrade) is closed by #109.

**Phase 5 sequencing is resolved: a vertical slice.** The order is daemon host
(`ledgerd`) → minimal operator CLI → CLI shims (`gh pr create` first) →
read-only reconcilers → MCP/HTTP. The vertical-slice steps land as focused PRs,
one at a time: 5A.1 plan + ADR 0010, 5A.2 `ledgerd` host, 5A.3 operator CLI,
5A.4 first CLI shim.

Status per sub-step:

- 5A.1 plan + ADR 0010 — DONE (PR #110, `5d62d29`).
- 5A.2 `ledgerd` host — DONE (PR #112).
- 5A.3 operator CLI — DONE (PR #113).
- 5A.4 first CLI shim — DONE (branch `feat/gh-pr-create-shim`, `safepulse-gh` for `gh pr create`).
- Remaining Phase 5 interception surfaces (MCP/HTTP) — NOT STARTED (needs approval).

## Phase 5 — Interception surfaces — NOT STARTED (needs approval)

Scope: MCP proxy (stdio + Streamable HTTP, manifest overrides), CLI shims
(`gh`/`git`/`kubectl` via PATH, raw argv arrays), HTTP(S) egress proxy (destination
tracking; payload inspection only when explicitly enabled). See `README.md`.

## Phase 6 — Reconcilers and human escalation — NOT STARTED (needs approval)

Scope: pluggable read-only reconcilers (GitHub, Git, Kubernetes first), evidence-gated
`RECONCILED_COMMIT` / `RECONCILED_ABSENT` transitions, human escalation queue for
`NEEDS_HUMAN_RESOLUTION`. Probes must never mutate; inconclusive/unauthorized/
rate-limited/offline probes must not prove absence.

## Phase 7 — Sandbox integration and chaos hardening — NOT STARTED (needs approval)

Scope: sandbox integration, anti-bypass analysis, chaos/fault-injection hardening
(including injectable fault points for disk-capacity/power-loss coverage, deferred
finding D-8).

## Phase 8 — Operator tooling — NOT STARTED (needs approval)

Scope: operator TUI / admin surface. Lifecycle and administration remain operator-only
(ADR 0008); agent dispatch APIs never gain operator powers.

---

## Cross-cutting rules (all phases)

- Write-ahead intent: persist and fsync before any mutating dispatch.
- Interrupted/unfinished dispatch is `UNKNOWN_OUTCOME`, never "unsent".
- Reconcilers are read-only; weak probes never prove absence.
- Redact secrets before persistence; never log credentials, headers, cookies, or
  connection-string passwords.
- Agent dispatch APIs are separate from operator-only resolution/admin APIs (ADR 0007).
- State-machine changes require updated transition-matrix tests and
  `docs/contracts/intent-v1.md` in the same change.
- Frozen migrations are never edited; new forward-only migrations only.
- Open deferred findings (`docs/deferred-findings.md`): D-2, D-3, D-4, D-6, D-8,
  D-12. Do not delete or close them without addressing them.

## Verification gate (run before completing any change)

```sh
git diff --check
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm run build
pnpm run test:integration
pnpm run test:recovery
pnpm audit --audit-level=high
python -m pre_commit run --all-files
go run github.com/zricethezav/gitleaks/v8@v8.30.1 git --config .gitleaks.toml --redact --log-opts="--all" .
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/security.yml
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/quality.yml
```
