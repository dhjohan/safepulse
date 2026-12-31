# SafePulse Architecture

**Status:** pre-alpha. This document describes the repository as merged on `main` after
Phase 5A.4: the E4 phase and the Phase 5A vertical slice (5A.1–5A.4) are complete.
Further post-E4 work (remaining interception surfaces, reconcilers, sandbox
anti-bypass, operator TUI) requires explicit approval. Normative behaviour lives in
`docs/contracts/*`; this file is a map, not a contract. When it disagrees with a contract
or `AGENTS.md`, the contract and `AGENTS.md` win.

See also: `README.md` (pitch, safety properties), `docs/IMPLEMENTATION_PLAN.md` (phased
plan and status), `AGENTS.md` (binding contributor rules), `docs/deferred-findings.md`
(known deferrals), `docs/adr/0001–0010` (accepted decisions).

---

## 1. Tech stack and exact dependency versions

Runtime: Node.js (pinned in `.node-version` at **v26.12.1**; `engines.node` is
`>=26.0.0 <27`), ESM only (`"type": "module"`), TypeScript compiled with `tsc`.

Package manager and workspace rules (`pnpm-workspace.yaml`): **pnpm 12.29.0**
(`packageManager`, installed with `npm install -g pnpm@12.29.0` since Node 25+ dropped
Corepack), workspace `packages/*`, `strictPeerDependencies: true`,
`engineStrict: true`, `saveExact: true`, `minimumReleaseAge: 10080` (with
`minimumReleaseAgeStrict: true`), `blockExoticSubdeps: true`, `verifyStoreIntegrity: true`,
`dedupeDirectDeps: true`, `storeDir: .tools/pnpm-store`.

### Root devDependencies (exact)

| Package                  | Version   |
| :----------------------- | :-------- |
| `typescript`             | `5.9.3`   |
| `vitest`                 | `5.1.2`   |
| `eslint`                 | `10.17.0` |
| `@eslint/js`             | `10.0.1`  |
| `typescript-eslint`      | `8.76.0`  |
| `eslint-config-prettier` | `10.2.0`  |
| `prettier`               | `3.10.3`  |
| `@types/node`            | `26.6.12` |

### Per-package dependencies (exact)

| Package                  | Dependencies                                                                                           | Notes                                                                                                                                             |
| :----------------------- | :----------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@safepulse/schema`      | `zod@4.6.7`                                                                                            | Pure domain package.                                                                                                                              |
| `@safepulse/fingerprint` | none (dev: `@safepulse/schema` workspace)                                                              | Pure root export; `./node` is the only Node digest adapter.                                                                                       |
| `@safepulse/ledger`      | `@safepulse/schema` (workspace), `better-sqlite3@13.2.0`                                               | dev: `@types/better-sqlite3@9.6.0`.                                                                                                               |
| `@safepulse/daemon`      | `@safepulse/ledger` (workspace), `@safepulse/schema` (workspace)                                       | No native dependency of its own.                                                                                                                  |
| `@safepulse/cli`         | `@safepulse/daemon` (workspace), `@safepulse/fingerprint` (workspace), `@safepulse/schema` (workspace) | Private; operator CLI (`safepulse`) and agent shim (`safepulse-gh`, `gh pr create`) as separate entrypoints with separate credentials (ADR 0010). |
| `@safepulse/core`        | none                                                                                                   | Vestigial (D-6); do not build on it.                                                                                                              |

### Tooling pins (outside npm)

| Tool       | Version    | Where                                                               |
| :--------- | :--------- | :------------------------------------------------------------------ |
| Node       | `v26.12.1` | `.node-version`                                                     |
| pnpm       | `12.29.0`  | `package.json#packageManager`, `.github/workflows/quality.yml`      |
| pre-commit | `4.7.0`    | `AGENTS.md` setup, `.pre-commit-config.yaml`                        |
| gitleaks   | `v8.30.1`  | run via `go run github.com/zricethezav/gitleaks/v8@v8.30.1`         |
| actionlint | `v1.7.12`  | run via `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12` |

GitHub Actions are pinned to full commit SHAs with version comments (see
`.github/workflows/*.yml`). `pnpm install --frozen-lockfile` is required; never edit
`pnpm-lock.yaml` by hand.

---

## 2. Folder structure

```
safepulse/
├─ AGENTS.md                 # binding contributor rules
├─ ARCHITECTURE.md           # this file
├─ docs/IMPLEMENTATION_PLAN.md  # phased plan and status
├─ README.md                 # pitch and safety properties
├─ package.json              # root scripts + devDependencies
├─ pnpm-workspace.yaml       # workspace + pnpm policy
├─ tsconfig.base.json        # shared strict compiler options
├─ eslint.config.js          # flat config + policy rules
├─ prettier.config.mjs
├─ vitest.config.ts          # unit tier (src/**/*.test.ts)
├─ vitest.integration.config.ts   # integration tier (test/integration/**)
├─ vitest.recovery.config.ts      # recovery tier (test/recovery/**)
├─ .github/
│  ├─ CODEOWNERS
│  ├─ dependabot.yml
│  ├─ PULL_REQUEST_TEMPLATE.md
│  └─ workflows/{quality,security}.yml
├─ docs/
│  ├─ adr/0001–0010-*.md     # accepted architecture decisions
│  ├─ contracts/             # normative contracts v1
│  │  ├─ intent-v1.md
│  │  ├─ classification-v1.md
│  │  ├─ fingerprint-v1.md
│  │  ├─ ledger-v1.md
│  │  └─ daemon-v1.md
│  └─ deferred-findings.md   # open deferrals + corrections
└─ packages/
   ├─ schema/
   │  ├─ src/                # pure contract source (no Node I/O)
   │  ├─ contracts/          # GENERATED JSON Schema artifacts — never hand-edit
   │  ├─ scripts/generate-contracts.mjs
   │  └─ test/{fixtures.ts,results.ts,integration/}
   ├─ fingerprint/
   │  ├─ src/                # pure root + node-digest.ts (only Node adapter)
   │  ├─ test/corpus/        # generated corpus + generator
   │  └─ test/{integration/,results.ts}
   ├─ ledger/
   │  ├─ src/                # pure contract (index, ports, claims, errors, types)
   │  ├─ src/node/           # SQLite implementation (sqlite-store, migrations, ownership…)
   │  └─ test/{integration/,recovery/,support/,workers/}
   ├─ cli/
   │  ├─ src/                # pure argv parser (parseCliArgv) + operator runner (runCli, ADR 0010 envelope/exit codes)
   │  └─ test/integration/
   ├─ daemon/
   │  ├─ src/                # pure model + protocol + node-store + node-ipc-* (see below)
   │  └─ test/{integration/,recovery/,support/}
   └─ core/                  # vestigial; keeps the initial slice tooling check
```

Notes on generated / output directories: `packages/*/dist`, `dist/`, `build/`, `out/`,
`coverage/`, `.turbo/`, `.cache/`, `*.tsbuildinfo`, and the same-named directories
elsewhere are build output and are git-ignored. `packages/schema/contracts` and
`packages/fingerprint/test/corpus` are **committed** generated output of
`contracts:generate` and `corpus:generate` — never hand-edit them; regenerate them with
the owning tool and commit the result. `.tools/`, `.venv/`, `.pre-commit-cache/` are local
tooling and must not be committed.

### Package / export surface

| Package                  | Export        | Source entry          | Role                                                                                                                                                           |
| :----------------------- | :------------ | :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@safepulse/schema`      | `.`           | `dist/index.js`       | Frozen intent records, state machine, evidence, errors, Zod schemas, generated JSON Schema. No Node I/O, time, randomness, network, process, fs, env in `src`. |
| `@safepulse/fingerprint` | `.`           | `dist/index.js`       | Pure canonicalization (RFC 8785), redaction, classification, salted-HMAC equality. Machine salt injected by callers.                                           |
| `@safepulse/fingerprint` | `./node`      | `dist/node-digest.js` | The only Node digest adapter.                                                                                                                                  |
| `@safepulse/ledger`      | `.`           | `dist/index.js`       | Pure ledger contract: ports, results, errors, claims, ownership types, dispatch protocol.                                                                      |
| `@safepulse/ledger`      | `./node`      | `dist/node-store.js`  | Synchronous SQLite WAL ledger (better-sqlite3), migrations, ownership/fencing, integrity, retention.                                                           |
| `@safepulse/daemon`      | `.`           | `dist/index.js`       | Pure coordinator lifecycle state machine, admission matrix, outstanding-dispatch set, lifecycle types, bounded errors.                                         |
| `@safepulse/daemon`      | `./node`      | `dist/node-store.js`  | Real store-backed coordinator: open → integrity → recovery → bind → heartbeat → READY; agent/operator facades; IPC binder.                                     |
| `@safepulse/daemon`      | `./node-ipc`  | `dist/node-ipc.js`    | Node IPC transport: framing, credentials, endpoints, client/listener set, coordinator-scoped dispatcher.                                                       |
| `@safepulse/daemon`      | `./node-host` | `dist/node-host.js`   | Ledgerd host: wraps `createCoordinator` and the node-ipc credential/endpoint helpers.                                                                          |
| `@safepulse/cli`         | `.`           | `dist/index.js`       | Operator CLI (`safepulse` bin): single-line JSON envelopes, ADR 0010 exit codes; operator-only commands.                                                       |
| `@safepulse/core`        | `.`           | `dist/index.js`       | Vestigial toolchain probe (`CORE_PACKAGE_NAME`).                                                                                                               |

### Dependency direction and purity

```
@safepulse/schema  ←  @safepulse/ledger (runtime)
@safepulse/schema  ←  @safepulse/fingerprint (dev only)
@safepulse/ledger, @safepulse/schema  ←  @safepulse/daemon (runtime)
@safepulse/daemon, @safepulse/schema  ←  @safepulse/cli (runtime)
@safepulse/core    (standalone, vestigial)
```

- Dependencies point inward toward `schema`; `schema` depends on nothing in the workspace.
- Pure root exports (`src/index.ts`) must not import Node built-ins, `node:*`, fs, child
  process, network, clock, randomness, console, or env. The same holds recursively for the
  modules they import.
- Purity is enforced by an import-graph walk in each package's `purity.test.ts` (comments
  stripped, **no filename allowlist**). Only `*/node` subpaths (`src/node/**`, `node-*.ts`,
  `node-store.ts`, `node-digest.ts`) may touch Node.
- `packages/schema` production source is pure domain; build/generation/test scripts may use
  Node only outside `packages/schema/src`.

### Daemon source layout (`packages/daemon/src`)

- Pure (root export, no Node): `index.ts`, `lifecycle-model.ts`, `lifecycle-types.ts`,
  `outstanding.ts`, `protocol.ts`, `errors.ts`, plus co-located `*.test.ts`.
- Node-only (`./node`, `./node-ipc`, `./node-host`): `node-store.ts`, `node-host.ts`,
  `node-ipc.ts`, `node-ipc-{client,server,framing,credentials,endpoints,timers,dispatcher}.ts`.

---

## 3. Coding conventions

### Language and module system

- ESM only, `"type": "module"`, `module` / `moduleResolution`: `NodeNext`.
- Relative imports **must** include the `.js` extension (e.g. `./lifecycle-model.js`).
- `verbatimModuleSyntax` is on: type-only imports/exports use `import type` / `export type`.
- `isolatedModules`, `moduleDetection: force`, `resolveJsonModule: false`,
  `allowImportingTsExtensions: false`.
- Target/lib `ES2023`; Node types from `@types/node` only.
- `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`,
  `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`,
  `noPropertyAccessFromIndexSignature`, `exactOptionalPropertyTypes`,
  `useUnknownInCatchVariables`, `strictBuiltinIteratorReturn`, `strict: true`.
- No `any` (ESLint `TSAnyKeyword` / any-cast / any-assertion are errors). Validate unknown
  input at trust boundaries instead.
- No CommonJS `require`.

### Errors

- **Errors are values**, not thrown exceptions: expected domain failures return
  discriminated result types (`LedgerResult<T>`, `CoordinatorResult<T>`) carrying a stable
  `E_*` code and bounded serialisable details.
- Never throw from the storage adapter (`packages/ledger/src/node/**` is lint-enforced with a
  `ThrowStatement` ban). Engine errors are mapped by `mapEngineError`.
- Never swallow exceptions or convert failure into success. Preserve structured errors and
  conservative outcome states (unknown mutation may already have landed upstream).
- Error serialization is deliberately lossy: no stack traces, raw payloads, upstream bodies,
  or arbitrary exception values.
- `E_LEDGER_*` codes pass through the daemon unchanged; do not translate them.

### Lint / format

- Prettier owns formatting (`pnpm format:check`); ESLint is run with `--max-warnings=0`.
- ESLint flat config uses `typescript-eslint` strict + stylistic type-checked rule sets.
- Banned: `no-console`, `TSAnyKeyword`, `any` casts/assertions, `require`,
  `node:child_process` `exec*/spawn*` (shell execution), and `ThrowStatement` in
  `packages/ledger/src/node`.
- No `@ts-ignore`, `# type: ignore`, or `eslint-disable` anywhere (hard prohibition in
  `AGENTS.md`). Fix the underlying type or lint violation.

### Tests

Three tiers, each with its own Vitest config:

| Tier        | Command                     | Include                                    | Notes                                                                                    |
| :---------- | :-------------------------- | :----------------------------------------- | :--------------------------------------------------------------------------------------- |
| Unit        | `pnpm test`                 | `packages/*/src/**/*.test.ts` (co-located) | Fast, no real processes.                                                                 |
| Integration | `pnpm run test:integration` | `packages/*/test/integration/**/*.test.ts` | Runs against built `dist/`; `pnpm build` runs first. 30 s timeout.                       |
| Recovery    | `pnpm run test:recovery`    | `packages/*/test/recovery/**/*.test.ts`    | Spawns/kills real processes, real SQLite files; `retry: 0`, 180 s; runs against `dist/`. |

- Integration/recovery tests import built `dist/`; rebuild before standalone runs or stale
  artifacts cause confusing failures.
- `passWithNoTests: false` in all configs.
- Race/crash tests are deterministic: injected clocks, manual schedulers, gate points,
  worker processes. Do not add wall-clock-dependent assertions.
- Never weaken, skip, or delete a failing test to pass CI. Fix the implementation or correct
  an objectively invalid fixture with an explanation.
- `test.fails` exists and is self-enforcing but is only for landing a test that needs a
  later step; never merge red CI.
- Unit tests that verify platform-specific behaviour may skip on Windows and run on Ubuntu CI
  (POSIX-only transport, endpoint identity, binder config, one recovery test).

### Generated files and state-machine changes

- Never hand-edit `packages/*/dist`, `pnpm-lock.yaml`, or `packages/schema/contracts`.
  Regenerate contracts with `pnpm --filter @safepulse/schema contracts:generate`.
- State-machine changes must update the transition-matrix tests and
  `docs/contracts/intent-v1.md` in the same change.
- Changing a frozen ledger migration is forbidden; add a new forward-only migration.

### Git and commits

- Never commit directly to `main`; one `chore/`, `feat/`, `fix/`, or `sec/` branch per
  logical task; atomic Conventional Commits; inspect `git status` / `git diff` before
  staging; stage explicit paths (never blind `git add -A`).
- No force-push, amend, or rebase of pushed shared commits. No `--no-verify`, hook bypass,
  or scanner bypass. No broad secret allowlists.
- Workflows: no mutable action tags, no `pull_request_target` with untrusted checkouts, no
  broad permissions.
- Record actual observed verification output in PR/completion reports.

### Verification commands (from `AGENTS.md`)

```sh
git diff --check
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm run build
pnpm run test:integration
pnpm audit --audit-level=high
python -m pre_commit run --all-files
go run github.com/zricethezav/gitleaks/v8@v8.30.1 git --config .gitleaks.toml --redact --log-opts="--all" .
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/security.yml
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/quality.yml
```

`docs/IMPLEMENTATION_PLAN.md` additionally lists `pnpm install --frozen-lockfile` and
`pnpm run test:recovery` in the full local gate.

---

## 4. Database schema

Engine: **SQLite** via synchronous `better-sqlite3@13.2.0`. `:memory:` is rejected (the WAL
journal requirement is non-negotiable). Storage core is synchronous; `adaptLedgerStore`
adds the async facade.

### Schema version and migrations

- `LEDGER_SCHEMA_VERSION = 5`.
- Migrations are **forward-only**, versioned, applied each inside one transaction. An engine
  that finds an unknown newer version refuses to open rather than repair. No down migrations,
  no destructive changes.
- Frozen migrations are SHA-256 guarded (`migrations-frozen.test.ts`); never edit version 1–5.
- Version 5 (`PROCESS_KEY_MIGRATION_VERSION`) adds `ledger_ownership.process_key` via
  `apply(db)` only when absent, converging three starting shapes (v4 pre-column, v4 edited
  in place, fresh bootstrap with column).
- Each migration is normally `statements: string[]`; schema-inspecting migrations use
  `apply(db)`.

### Connection pragmas (`applyConnectionPragmas`)

| Pragma           | Value                                                 |
| :--------------- | :---------------------------------------------------- |
| `busy_timeout`   | `5000` (`DEFAULT_BUSY_TIMEOUT_MS`)                    |
| `foreign_keys`   | `ON`                                                  |
| `synchronous`    | `FULL`                                                |
| `trusted_schema` | `OFF`                                                 |
| `journal_mode`   | `WAL` (persistent, set after connection-only pragmas) |

### Tables

**`intents`** (v1) — live intent record; authoritative JSON in `record_json`, other columns
are query/integrity projections and must never become a second source of truth.

| Column                    | Type    | Constraints      |
| :------------------------ | :------ | :--------------- |
| `intent_id`               | TEXT    | PRIMARY KEY      |
| `contract_version`        | INTEGER | NOT NULL         |
| `record_json`             | TEXT    | NOT NULL         |
| `record_version`          | INTEGER | NOT NULL, `>= 1` |
| `state`                   | TEXT    | NOT NULL         |
| `operation`               | TEXT    | NOT NULL         |
| `adapter`                 | TEXT    | NOT NULL         |
| `surface`                 | TEXT    | NOT NULL         |
| `payload_storage`         | TEXT    | NOT NULL         |
| `payload_sha256`          | TEXT    | NOT NULL         |
| `supersedes_intent_id`    | TEXT    | NULL             |
| `superseded_by_intent_id` | TEXT    | NULL             |
| `created_at`              | TEXT    | NOT NULL         |
| `updated_at`              | TEXT    | NOT NULL         |
| `dispatched_at`           | TEXT    | NULL             |

Indexes: `intents_state_idx (state)`, `intents_supersedes_idx (supersedes_intent_id)`.

**`targets`** (v1)

| Column         | Type                       | Constraints                                           |
| :------------- | :------------------------- | :---------------------------------------------------- |
| `intent_id`    | TEXT                       | NOT NULL, FK → `intents(intent_id)` ON DELETE CASCADE |
| `target_id`    | TEXT                       | NOT NULL                                              |
| `natural_key`  | TEXT                       | NOT NULL                                              |
| `target_state` | TEXT                       | NOT NULL                                              |
| `anchor_ref`   | TEXT                       | NULL                                                  |
| PK             | `(intent_id, target_id)`   |                                                       |
| UNIQUE         | `(intent_id, natural_key)` |                                                       |

**`natural_key_claims`** (v1) — one live claim per natural key.

| Column        | Type                     | Constraints                                                              |
| :------------ | :----------------------- | :----------------------------------------------------------------------- |
| `natural_key` | TEXT                     | PRIMARY KEY                                                              |
| `intent_id`   | TEXT                     | NOT NULL                                                                 |
| `target_id`   | TEXT                     | NOT NULL                                                                 |
| `disposition` | TEXT                     | NOT NULL, `CHECK IN ('UNRESOLVED','COMMITTED','REQUIRES_AUTHORIZATION')` |
| `updated_at`  | TEXT                     | NOT NULL                                                                 |
| FK            | `(intent_id, target_id)` | → `targets(intent_id, target_id)` ON DELETE CASCADE                      |

Index: `claims_intent_idx (intent_id)`.

**`retry_authorizations`** (v1, rebuilt and made immutable in v2)

| Column                  | Type | Constraints                                 |
| :---------------------- | :--- | :------------------------------------------ |
| `authorization_id`      | TEXT | PRIMARY KEY                                 |
| `original_intent_id`    | TEXT | NOT NULL (no FK since v2 — historical fact) |
| `superseding_intent_id` | TEXT | NULL                                        |
| `authorization_json`    | TEXT | NOT NULL                                    |
| `authorized_at`         | TEXT | NOT NULL                                    |
| `consumed_by_intent_id` | TEXT | NULL (one-way transition; no FK since v2)   |

Indexes: partial UNIQUE `retry_authorizations_superseding_idx
(superseding_intent_id) WHERE superseding_intent_id IS NOT NULL`;
`retry_authorizations_original_idx (original_intent_id)`.
Triggers: `retry_authorizations_no_delete` (BEFORE DELETE → ABORT) and
`retry_authorizations_immutable_update` (BEFORE UPDATE forbids rewriting identity fields and
forbids un-consuming or re-pointing `consumed_by_intent_id`). Authorization history outlives
the intents it names; retention may delete intents but grants stay immutable.

**`ledger_events`** (v1) — append-only audit log.

| Column        | Type    | Constraints               |
| :------------ | :------ | :------------------------ |
| `event_id`    | INTEGER | PRIMARY KEY AUTOINCREMENT |
| `intent_id`   | TEXT    | NOT NULL                  |
| `event_kind`  | TEXT    | NOT NULL                  |
| `occurred_at` | TEXT    | NOT NULL                  |
| `detail_json` | TEXT    | NOT NULL                  |

Index: `ledger_events_intent_idx (intent_id, event_id)`. Growth is unbounded (D-4).

**`failed_safe_tombstones`** (v2) — identity of a compacted `FAILED_SAFE` record.

| Column             | Type    | Constraints                       |
| :----------------- | :------ | :-------------------------------- |
| `intent_id`        | TEXT    | PRIMARY KEY                       |
| `terminal_state`   | TEXT    | NOT NULL, `CHECK = 'FAILED_SAFE'` |
| `final_updated_at` | TEXT    | NOT NULL                          |
| `compacted_at`     | TEXT    | NOT NULL                          |
| `record_version`   | INTEGER | NOT NULL, `>= 1`                  |
| `record_digest`    | TEXT    | NOT NULL, `CHECK length = 64`     |

**`retained_record_tombstones`** (v3) — compacted `RECONCILED_ABSENT` / `ABORTED` proof
that a mutation did not land or an attempt was abandoned.

| Column                 | Type    | Constraints                                          |
| :--------------------- | :------ | :--------------------------------------------------- |
| `intent_id`            | TEXT    | PRIMARY KEY                                          |
| `terminal_state`       | TEXT    | NOT NULL, `CHECK IN ('RECONCILED_ABSENT','ABORTED')` |
| `record_json`          | TEXT    | NOT NULL                                             |
| `record_version`       | INTEGER | NOT NULL, `>= 1`                                     |
| `record_digest`        | TEXT    | NOT NULL, `CHECK length = 64`                        |
| `supersedes_intent_id` | TEXT    | NULL                                                 |
| `final_updated_at`     | TEXT    | NOT NULL                                             |
| `compacted_at`         | TEXT    | NOT NULL                                             |

**`retained_key_constraints`** (v3) — constrained natural keys that survive compaction;
`evaluateClaims` consults this after the live claim is deleted.

| Column                | Type                               | Constraints                                                              |
| :-------------------- | :--------------------------------- | :----------------------------------------------------------------------- |
| `natural_key`         | TEXT                               | PRIMARY KEY                                                              |
| `tombstone_intent_id` | TEXT                               | NOT NULL, FK → `retained_record_tombstones(intent_id)` ON DELETE CASCADE |
| `target_id`           | TEXT                               | NOT NULL                                                                 |
| `disposition`         | TEXT                               | NOT NULL, `CHECK = 'REQUIRES_AUTHORIZATION'`                             |
| `evidence_digest`     | TEXT                               | NULL                                                                     |
| `final_updated_at`    | TEXT                               | NOT NULL                                                                 |
| UNIQUE                | `(tombstone_intent_id, target_id)` |                                                                          |

Index: `retained_key_constraints_intent_idx (tombstone_intent_id)`.

**`ledger_ownership`** (v4, `process_key` from v5) — singleton owner row (`id = 1`). The row
is never deleted: graceful release clears `owner_id` and expires the lease, but
`fencing_token` never resets to 1 (prevents a recycled owner id / restored snapshot from
matching a fresh lease). Bootstrap creates the table idempotently before migrations; v4 is
`CREATE TABLE IF NOT EXISTS` + `INSERT OR IGNORE`.

| Column            | Type    | Constraints                   |
| :---------------- | :------ | :---------------------------- |
| `id`              | INTEGER | PRIMARY KEY, `CHECK (id = 1)` |
| `owner_id`        | TEXT    | NULL                          |
| `process_key`     | TEXT    | NULL (v5)                     |
| `fencing_token`   | INTEGER | NOT NULL DEFAULT 0, `>= 0`    |
| `acquired_at_ms`  | INTEGER | NOT NULL DEFAULT 0, `>= 0`    |
| `heartbeat_at_ms` | INTEGER | NOT NULL DEFAULT 0, `>= 0`    |
| `expires_at_ms`   | INTEGER | NOT NULL DEFAULT 0, `>= 0`    |

Ownership defaults: `DEFAULT_OWNERSHIP_TTL_MS = 15_000`, `DEFAULT_HEARTBEAT_INTERVAL_MS =
5_000`. Ownership is enforced inside SQLite (`BEGIN IMMEDIATE` acquisition, fencing at
start/checkpoints/pre-commit, per-process `process_key`); renewal is published only after
commit (`afterCommit`); member connections cannot renew, release, or recover.

---

## 5. Core invariants

These are safety properties, not preferences. Never violate them and never "fix" a failure
by loosening them.

### Outcome semantics

- An interrupted or unfinished dispatch is **`UNKNOWN_OUTCOME`**, never "unsent".
- Unknown/ambiguous is never permission. A timeout means outcome unknown.
- Reconcilers are read-only. Inconclusive, unauthorized, rate-limited, offline, or otherwise
  weak probes must not prove absence (`RESOURCE_ABSENT`, `NOT_FOUND`, etc. only under the
  contract's evidence rules).
- `@safepulse/schema` state machine (v1): `INTENT_PREPARED → {DISPATCHED, FAILED_SAFE,
UNKNOWN_OUTCOME}`; `DISPATCHED → {COMMITTED, UNKNOWN_OUTCOME}`;
  `UNKNOWN_OUTCOME → {RECONCILED_COMMIT, RECONCILED_ABSENT, NEEDS_HUMAN_RESOLUTION}`;
  `NEEDS_HUMAN_RESOLUTION → {RECONCILED_COMMIT, ABORTED}`. Terminal sets:
  `COMMITTED_TERMINAL_STATES = [COMMITTED, RECONCILED_COMMIT]`,
  `ABSENT_TERMINAL_STATES = [RECONCILED_ABSENT]`.
- State-machine changes require updated transition-matrix tests and `intent-v1.md` in the
  same change.

### Write-ahead ordering and durability

- Persist and fsync an intent **before** any mutating dispatch.
- The ledger refuses new mutations until recovery has run over a crash-interrupted database
  (ADR 0002). Treat unfinished dispatch conservatively.
- Retention may compact records only into tombstones that keep proving identity and
  key constraints; it must never turn "requires authorization" into "free to retry".
- `retry_authorizations` rows are immutable history (v2 triggers): identity fields never
  change, consumption is one-way.
- The ledger fences ownership (`E_LEDGER_OWNERSHIP_LOST` on stale writers). Ownership is
  enforced in SQLite, not only in the daemon.

### Secrets and redaction

- Redact secrets before persistence. Never write credentials, raw authorization headers,
  cookies, or connection-string passwords to the ledger or logs.
- Records carry safe metadata only (ids, operation/surface/adapter, agent identity, targets
  and natural keys, bounded state and reason, timestamps, retry/supersession links,
  evidence/resolution references). Never raw payloads or upstream response bodies.
- Fingerprint uses caller-injected machine salt for HMAC equality; never read salt from env
  or filesystem inside `@safepulse/fingerprint`.

### API boundaries

- Keep agent dispatch APIs separate from operator-only resolution and administration APIs.
  The split is enforced by two facades and by the IPC dispatcher routing per role
  (ADR 0007); there is no role parameter.
- The daemon never retries mutations on any path, never dispatches on a caller's behalf
  (it records dispatch and settlement), never exposes a network listener, and never runs
  reconcilers or interception surfaces (later phases).
- Lifecycle controls are operator-only (ADR 0008).
- Coordinator execution and linearization use one FIFO queue; mutation slots are released
  only when the facade operation actually settles — not on client timeout, server deadline,
  disconnect, or listener close.

### Daemon / IPC constants

- `DAEMON_IPC_PROTOCOL_VERSION = 1`.
- `DAEMON_IPC_LIMITS`: `requestBytes = 262144` (256 KiB), `connectionsPerListener = 16`,
  `queuedMutations = 128` (across both listeners, executing included),
  `defaultResponseTimeoutMs = 30000`, `maxOperationDurationMs = 300000` (5 min),
  `handshakeTimeoutMs = 10000` (10 s).
- Credential: 32 raw bytes, 43-char unpadded base64url, pattern-enforced. Instance name max
  length 48. Local transports only (named pipe on Windows, Unix socket on POSIX; no TCP).
- Client timeouts/disconnects resolve as `E_DAEMON_OUTCOME_UNKNOWN` and never cancel server
  work; correlation IDs are single-use per connection.

---

## 6. "Do not touch" rules

Treat these as guarded; changing any requires a new contract/ADR and coordinated tests.

- **Generated files** — never hand-edit:
  `packages/*/dist/**`, `pnpm-lock.yaml`, `packages/schema/contracts/**`,
  general `dist/`, `build/`, `out/`, `coverage/`, `.turbo/`, `.cache/`. Regenerate with the
  owning tool (`pnpm build`, `pnpm --filter @safepulse/schema contracts:generate`,
  `pnpm install`, etc.). Never hand-edit generated corpus output.
- **Frozen migrations** — `packages/ledger/src/node/migrations.ts` versions 1–5 are frozen
  and SHA-256 guarded (v5 also carries a behaviour manifest). Never edit a shipped
  migration; add a new forward-only version.
- **`packages/schema` purity** — `packages/schema/src` must not use Node I/O, time,
  randomness, network, process, filesystem, or environment access. Do not add a Node import
  or dependency there. `packages/schema` is a pure domain package (no ledger, daemon,
  dispatch, MCP, HTTP, or CLI interception).
- **`packages/fingerprint` purity** — the root export must not use Node built-ins,
  filesystem, process, clock, randomness, network, console, or env. `@safepulse/fingerprint/node`
  is the only isolated Node digest adapter; do not move Node imports into the root. Never
  read the machine salt from env/fs inside the package.
- **Purity guards and lint rules** — do not weaken `purity.test.ts`, `migrations-frozen.test.ts`,
  ESLint restricted-syntax rules, or CI scanners. Do not add a filename allowlist to replace
  the import-graph walk.
- **Existing tests and chaos matrix** — do not weaken, skip, or delete a failing test to
  pass CI; fix the implementation or correct an objectively invalid fixture with an
  explanation.
- **`AGENTS.md` hard prohibitions** — no `@ts-ignore`, `# type: ignore`, `eslint-disable`,
  swallowed exceptions, `--no-verify`, hook/scanner bypasses, broad secret allowlists,
  unverified-registry dependencies, mutable action tags, or `pull_request_target` with
  untrusted checkouts.
- **Committed secrets** — `.env*` files are local-only; `.gitleaks.toml` allowlists must
  stay narrowly scoped. Never commit credentials, auth headers, cookies, or runtime
  databases (`*.db`, `*.sqlite*`, `.safepulse/`).
- **Legacy / known-vestigial code** — `@safepulse/core` is vestigial (D-6): do not build
  new features on it. Open deferred findings D-2–D-4, D-6, D-8, D-12 are tracked in
  `docs/deferred-findings.md`; do not delete or move them to Closed without addressing them.
- **Branching and history** — never commit directly to `main`, force-push, amend/rebase
  pushed shared commits, or commit scratchpads / local machine paths / runtime databases.
- **Stop gate** — do not begin post-E4 work (interception, reconcilers, sandbox
  anti-bypass, TUI) without explicit approval; stop after the approved step.

---

## 7. Where to look next

| Question                               | File                                                                      |
| :------------------------------------- | :------------------------------------------------------------------------ |
| Phased plan, gates, stop gate          | `docs/IMPLEMENTATION_PLAN.md`                                             |
| Binding rules and verification gate    | `AGENTS.md`                                                               |
| Intent record shape and state machine  | `docs/contracts/intent-v1.md`, `packages/schema/src/`                     |
| Classification / fingerprint contracts | `docs/contracts/classification-v1.md`, `docs/contracts/fingerprint-v1.md` |
| Ledger storage, ownership, retention   | `docs/contracts/ledger-v1.md`, `packages/ledger/src/`                     |
| Daemon lifecycle, facades, IPC         | `docs/contracts/daemon-v1.md`, `packages/daemon/src/`                     |
| Accepted architecture decisions        | `docs/adr/0001–0010-*.md`                                                 |
| Known deferrals / corrections          | `docs/deferred-findings.md`                                               |
