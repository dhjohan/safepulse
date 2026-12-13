# SafePulse Handoff

**Last updated:** 2026-12-13 (amendments only — see "Current state" below)
**Main:** `1e800d5` (PR #28)
**Active branch:** none

> **Current state.** Sections above "Current state" were written up to PR #17 and kept
> as the historical log they are. Read this section first; do not treat the stale
> "Next steps" and "Stop gate" text further down as current. They describe a ledger that
> was unbuilt at the time. The ledger now exists, and its storage, ownership, migration,
> and crash-window core is merged and green.

## Status snapshot

| Area                                                        | State                     |
| :---------------------------------------------------------- | :------------------------ |
| Repository hardening                                        | Done and merged           |
| Public governance                                           | Done and merged           |
| Node/TypeScript vertical slice                              | Done and merged           |
| Intent schema and state machine                             | Done and merged in PR #6  |
| Deterministic fingerprinting and redaction                  | Done and merged in PR #7  |
| Project status documentation                                | Done and merged in PR #8  |
| Intent collision and reconciliation safety remediation      | Done and merged in PR #9  |
| Fingerprint redaction hardening                             | Done and merged in PR #11 |
| Fingerprint normalization hardening                         | Done and merged in PR #12 |
| Mutation classification and request corpus                  | Done and merged in PR #13 |
| Ledger storage contract                                     | Done and merged in PR #15 |
| Ledger SQLite storage core                                  | Done and merged in PR #16 |
| Ledger integrity and retention fixes                        | Done and merged in PR #17 |
| Ledger crash-window and recovery hardening                  | Done in PR #18            |
| _Rows below: PR #17-era log, superseded by "Current state"_ | _See above_               |
| CLI/MCP/HTTP interceptors                                   | Not started               |
| Reconcilers                                                 | Not started               |
| Sandbox anti-bypass profiles                                | Not started               |
| Daemon coordinator (E2)                                     | Not started               |

## Current state

### Merged and green

| Area                                              | Status                    |
| :------------------------------------------------ | :------------------------ |
| Repository hardening and governance               | Merged                    |
| Intent schema and state machine                   | Merged                    |
| Fingerprint, redaction, normalization, corpus     | Merged                    |
| Ledger storage contract, SQLite core              | Merged (PRs #15–#16)      |
| Integrity, retention, tombstones, migrations v2–3 | Merged (PRs #17, #21–#23) |
| Crash windows, contention, recovery               | Merged (PRs #18–#20)      |
| Exclusive ownership, process identity, schema v5  | Merged (PRs #24–#28)      |
| Daemon contract and ADRs 0004/0005                | Merged (PR #24), unbuilt  |

Test counts on `main` at `1e800d5`: **322 unit, 109 integration, 33 recovery**.

### What does not exist yet

`@safepulse/daemon`. No coordinator, no lifecycle states, no IPC, no listeners, no
credentials, no dispatch, no reconcilers, no interception. `docs/contracts/daemon-v1.md`
specifies these; nothing implements them.

### Ownership: the D-7 deferral is closed

D-7 ("recovery assumes a single owner, nothing enforces it") is **closed** and moved to
the Closed table in `docs/deferred-findings.md`. Enforcement lives at the storage
boundary rather than only in the daemon, which was the stated fix:

- `BEGIN IMMEDIATE` acquisition before migrations;
- fencing at transaction start, at long-sweep checkpoints, and before commit;
- process identity (`process_key`, schema version 5) so two processes sharing an
  `ownerId` are still two owners;
- member connections that can neither renew, release, nor recover;
- cross-process contention suite plus a two-process refusal test.

Remaining open deferrals are D-1 through D-4, D-6, and D-8. None blocks the daemon.

### Next step, and the gate on it

The next step is **E2 — daemon coordinator lifecycle**, and it is _not_ started. It
requires explicit approval of the scope, recorded in `docs/contracts/daemon-v1.md`:

> **In scope:** `@safepulse/daemon` (pure root + `/node`); lifecycle states
> `CREATED → ACQUIRING → RECOVERING → READY`, `QUIESCING`, `DEGRADED`, `STOPPING`,
> `STOPPED`; outstanding-dispatch tracking; quiescence that admits
> `commitDispatchedIntent` and `markUnknownOutcome` for already-outstanding intents
> while refusing new work; ownership loss → `DEGRADED` with operator-only
> reacquisition; a failing quiescence-deadlock test written first.
>
> **Out of scope:** IPC transport, listeners, credentials, dispatch,
> reconcilers, interception, service installation, and retention at startup.

The E2 ADRs (`0004-exclusive-ownership`, `0005-local-ipc-boundary`) were written by this
project and not externally reviewed. E2 is the first PR where they meet implementation,
so expect to revise them.

## What is done

### Repository baseline

- Public repository initialized with Apache-2.0.
- GitHub protections enabled:
  - Secret scanning
  - Secret-scanning push protection
  - Private vulnerability reporting
  - Dependabot vulnerability alerts and security updates
  - GitHub Actions SHA-pinning requirement
- Governance files present:
  - `LICENSE`
  - `SECURITY.md`
  - `.github/CODEOWNERS`
  - `.github/PULL_REQUEST_TEMPLATE.md`
  - `.github/dependabot.yml`
- Hardened workflows present:
  - `.github/workflows/security.yml`
  - `.github/workflows/quality.yml`
- Repository hygiene and checks present:
  - `.gitleaks.toml`
  - `.pre-commit-config.yaml`
  - `.gitignore`
  - `.editorconfig`
  - `.prettierignore`

### Toolchain

- Node.js:
  - CI target: `v22.24.0`
  - Local compatibility range: `>=22.13.0 <23`
- pnpm:
  - Pinned: `12.29.0`
- TypeScript:
  - Pinned: `5.9.3`
- Lint:
  - ESLint: `10.16.0`
  - `@eslint/js`: `10.0.1`
  - `typescript-eslint`: `8.74.0`
  - `eslint-config-prettier`: `10.1.9`
- Formatting:
  - Prettier: `3.10.2`
- Tests:
  - Vitest: `5.1.2`

### Packages

| Package                  | Purpose                                                    |
| :----------------------- | :--------------------------------------------------------- |
| `@safepulse/core`        | Minimal workspace/package sanity boundary                  |
| `@safepulse/schema`      | Frozen intent records, state transitions, evidence, errors |
| `@safepulse/fingerprint` | Pure canonicalization, redaction, HMAC equality, digesting |

### Current test state

```text
pnpm test
=> 16 test files passed
=> 269 tests passed

pnpm run test:integration
=> 4 integration test files passed
=> 19 integration tests passed
```

### Current CI state

Latest merged work (PR #9) passed:

```text
Quality (ubuntu-latest)         pass
Quality (windows-latest)        pass
Dependency audit                pass
Dependency review               pass
Secret scan                     pass
Analyze (actions)               pass
Analyze (javascript-typescript) pass
CodeQL                          pass
```

## Key decisions and why

### 1. Pure packages, explicit Node boundary

`packages/schema` and the root `packages/fingerprint` export are pure:

- No Node built-ins in production source
- No filesystem access
- No process access
- No clock or randomness
- No network access
- No environment access

The Node-specific digest logic is isolated to:

```text
@safepulse/fingerprint/node
```

Why: this keeps safety-critical canonicalization and redaction logic portable and makes the cryptographic boundary explicit.

### 2. Injectable machine salt

Fingerprint production code never reads:

- `process.env`
- Files
- OS keychain material

Callers inject:

- A digest provider
- A `Uint8Array` machine salt

Why: the pure package must remain free of host secrets. Later daemon work should own OS-keychain or configuration salt retrieval.

### 3. Redaction before canonicalization

Fingerprint order is:

```text
normalize
  -> redact
  -> canonicalize
  -> digest
```

Why: the digest must not leak plaintext secrets through canonicalized metadata, logs, fixtures, or ledger output.

### 4. HMAC is for equality, not authentication

Detected secrets become salted HMAC markers.

Why: HMAC markers preserve equality checks without persisting secret values. They do not prove a credential was valid and do not authorize retries.

### 5. Failure-closed fingerprint boundaries

Fingerprinting rejects:

- Missing salt/provider when a secret is detected
- Unsupported payload shapes
- Cyclic values
- Unsafe object keys
- Oversized canonical payloads
- Excessive redactions

Why: the package is a security boundary and must not silently downgrade redaction or hashing.

### 6. Frozen intent state semantics

The intent state machine intentionally prevents:

- Silent retry from `UNKNOWN_OUTCOME`
- `UNKNOWN_OUTCOME -> COMMITTED`
- `UNKNOWN_OUTCOME -> DISPATCHED`
- `DISPATCHED -> FAILED_SAFE`
- Terminal-state transitions

Why: SafePulse must never assume an ambiguous external mutation did not happen.

### 6a. Matrix legality is necessary but never sufficient (PR #9)

The generic outcome-setting transition API was removed after review found
that a legal matrix pair could be applied without the evidence, dispatch
metadata, or operator resolution its semantics require.

SafePulse semantics now live in named operations only, and both the current and
resulting records are revalidated:

- Collision is per target. A committed target always blocks; aborted and
  reconciled-absent targets require a valid retry authorization because
  abortion never proves absence.
- Conclusive evidence must match the target anchor exactly and must not predate
  dispatch or unknown-outcome recovery.
- `HUMAN_RESOLVED` is the sole aggregate override and cannot hide committed
  targets.

Why: a caller should never be able to settle an external mutation's outcome
with nothing but a state pair.

### 7. Classification is a separate contract from fingerprinting

Fingerprinting v1 canonicalizes and redacts; it deliberately does not classify
operations. Classification lives in `docs/contracts/classification-v1.md` and
was added in PR #13, after redaction and normalization were hardened.

Why: canonicalization and redaction must be deterministic and stable before a
classifier consumes them, so a redaction gap would otherwise become a
classification bug. Classification is also inert by design: it is not wired into
dispatch, replay, or retry paths, and it never grants permission.

### 8. No new runtime dependency in Step 3A

`zod@4.6.7` remains the only runtime validation dependency and was added during the intent schema phase.

Why: Step 3A did not need another runtime dependency, and every dependency addition requires registry, maintainer history, license, and release-age verification.

### 8a. Unknown is ambiguous, and ambiguity is not permission (PR #13)

Classification grants a class only when exactly one rule describes a request.
Anything unmodelled, unparsed, or execution-shaped is `ambiguous`.

Why: a permission-looking default is the dangerous default. `ambiguous` is not
an error and not a green light; it means a human decision or a trusted parser is
required. The corpus conformance suite enforces that every allow rule carries a
negative near miss, so a rule cannot quietly lose its adversarial counterpart.

### 9. Corepack launcher workaround preserved

Do not replace the existing Corepack setup with direct `corepack pnpm ...` invocation on this environment.

Windows PowerShell:

```powershell
$env:COREPACK_HOME = Join-Path $PWD '.tools/corepack'
$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
corepack install
$pnpmPackage = Join-Path $env:COREPACK_HOME 'v1\pnpm\12.29.0'
$env:PATH = "$pnpmPackage;$env:PATH"
```

POSIX:

```sh
export COREPACK_HOME="$PWD/.tools/corepack"
export COREPACK_ENABLE_DOWNLOAD_PROMPT='0'
corepack install
export PATH="$COREPACK_HOME/v1/pnpm/12.29.0:$PATH"
```

Why: this environment’s installed Corepack cannot directly launch the newer pnpm `.mjs` package path. The existing workaround keeps live pnpm binaries under `.tools/`.

## Known issues

### Fingerprint review findings — all closed

Architecture review of PR #7 produced five security-relevant findings. All five
are now fixed, and each shipped with conformance tests rather than a suppression:

1. **Credential field names** — closed in PR #11. `token`, `refreshToken`,
   `idToken`, `secretAccessKey`, `awsSecretAccessKey`, `awsSessionToken`,
   `x-amz-security-token`, `x-goog-api-key`, and signing parameters are now
   redacted. Matching is exact after normalization, so `tokenCount`,
   `tokenizer`, and `secretary` remain untouched.
2. **URL sanitization** — closed in PR #11. Username-only userinfo is no longer
   treated as a password, credential and token-shaped query parameters are
   redacted, and a sanitized URL is verified before it is returned. When no
   secret-free representation can be proven, the readable URL is dropped
   entirely.
3. **Digest provider output** — closed in PR #11. HMAC and payload digest output
   must be lowercase 64-character hex; a throwing provider becomes a bounded
   structured error.
4. **CLI normalization** — closed in PR #12. Flag case is preserved, unsafe
   property names fail closed instead of throwing, `--` ends option parsing, and
   a dash followed by a digit is a negative value. Canonical byte limits are
   enforced while emitting.
5. **RFC reference** — closed in PR #12. Canonicalization is documented as RFC 8785.

### Open Dependabot PRs — closed after review

PR #4 (`@types/node` 26.6.11) and PR #5 (TypeScript 6.0.3) were closed rather than
merged. `@types/node@26.x` is a Node 26-era type package while the project
targets Node 22, so it can hide incompatibilities at the type level. TypeScript
6.0.3 fails the Quality workflow because `typescript-eslint@8.74.0` predates it.

A move to Node 26 types or TypeScript 6 should be a deliberate, separately
approved toolchain change, not a Dependabot bump. Consider configuring Dependabot
to offer the 22.x types line.

### Remaining classification limitations

Mutation classification is deliberately conservative. These limits are documented
in `docs/contracts/classification-v1.md` and are not defects:

- The trusted HTTP host list is narrow. Hosts with non-standard conventions
  (Slack's POST-for-reads, model APIs, payment and issue-tracker APIs) are
  excluded and default to ambiguous rather than misclassified.
- The blanket rule that GET on a trusted host is a read assumes that host exposes
  no state-changing GET routes. The correct fix for such a host is a per-route
  rule, and that limitation is documented.
- No SQL, GraphQL, or shell grammar is parsed. Those inputs stay ambiguous.
- Only `gh`, `git`, `kubectl`, `npm`, `pnpm`, `pip`, and `docker` are modelled.
  Any other executable is ambiguous.
- MCP classification requires a caller-supplied manifest. There is no on-disk or
  environment-loaded manifest in the pure package, by design.
- TypeScript `6.0.3` must be checked against `typescript-eslint@8.74.0` peer support before any merge.

### Initial remote CI failure was fixed

The first Step 3A remote run failed because ESLint’s typed project service could not resolve `@safepulse/schema` types from the fingerprint integration test.

The fix added a workspace type mapping in:

```text
packages/fingerprint/tsconfig.json
```

Future rule: cross-package test imports may need explicit TypeScript path mappings. Runtime still resolves to built workspace output. Do not work around future failures with lint suppressions.

### Corepack direct launcher issue

Direct `corepack pnpm ...` invocation can fail in this environment. Keep the verified launcher setup above.

### No sandbox enforcement yet

SafePulse currently does not provide OS-level anti-bypass. PATH shims and proxy configuration are not yet equivalent to enforced sandbox isolation.

### No persistence yet

There is currently no:

- SQLite ledger
- Durable fsync proof
- Daemon crash recovery
- IPC authorization
- Ledger retention
- Ledger backup workflow

## Next steps

The request-semantics phase is complete: the intent contract, redaction,
normalization, and classification are all merged and covered.

### Immediate next step

Plan the durable storage layer, and start it only after explicit approval.

Recommended branch:

```text
feat/ledger-durable-intents
```

Required scope, in this order:

- SQLite WAL schema for intent records, targets, evidence, and resolutions
- Write-ahead intent persistence with fsync before any mutating dispatch
- Atomic natural-key collision checks, so two agents cannot both dispatch the
  same real-world object
- Atomic one-time retry-grant consumption, so one authorization cannot license
  two intents
- Startup crash-recovery sweep that promotes unfinished intents to
  `UNKNOWN_OUTCOME`, never to unsent
- Retention and tombstones

Non-negotiable invariants, carried over from the intent contract:

- An interrupted or unfinished dispatch is `UNKNOWN_OUTCOME`, never unsent
- Reconciliation probes stay read-only, and inconclusive probes never prove
  absence
- Abortion never proves absence, and arbitration of a collision requires explicit
  operator authorization
- Crash-window and fault-injection coverage is part of the work, not an
  afterthought

### After the ledger

Then, each separately approved:

- MCP and CLI interception surfaces
- HTTP(S) egress proxy
- GitHub, Git, and Kubernetes reconcilers
- Operator resolution and administration API, kept separate from agent dispatch
- Sandbox integration and anti-bypass profiles

### Explicitly not next

Do **not** start these without further approval:

- MCP interception
- CLI shims
- HTTP proxy
- GitHub/Git/Kubernetes reconcilers
- Sandbox profiles
- OS keychain integration
- Daemon IPC
- TUI/operator approval flow

## Standard verification

Before completing any future PR, run all existing checks from the repository root after the Corepack launcher setup:

```sh
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm run test:integration
pnpm audit --audit-level=high
git diff --check
python -m pre_commit run --all-files
go run github.com/zricethezav/gitleaks/v8@v8.30.1 git --config .gitleaks.toml --redact --log-opts="--all" .
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/security.yml
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/quality.yml
```

Do not weaken checks to make CI green.

## Stop gate

The repository is in a clean stopping state after PR #28. The ledger's storage,
ownership, migration, and recovery core is complete and green; the only remaining
defects are the documented open deferrals.

Do not begin the daemon coordinator (E2) or any later implementation step without
explicit user approval. E3 (IPC transport) and E4 (crash matrix through IPC) follow,
and each needs its own approval.
