# SafePulse Handoff

**Last updated:** 2026-12-12
**Main:** `bc42265fe377bac05ec57d18c75e29da50c192e1`
**Active branch:** none (`docs/refresh-project-status` refreshes this document)

## Status snapshot

| Area                                                   | State                    |
| :----------------------------------------------------- | :----------------------- |
| Repository hardening                                   | Done and merged          |
| Public governance                                      | Done and merged          |
| Node/TypeScript vertical slice                         | Done and merged          |
| Intent schema and state machine                        | Done and merged in PR #6 |
| Deterministic fingerprinting and redaction             | Done and merged in PR #7 |
| Project status documentation                           | Done and merged in PR #8 |
| Intent collision and reconciliation safety remediation | Done and merged in PR #9 |
| Fingerprint redaction and normalization hardening      | Not started              |
| Mutation classification corpus                         | Not started              |
| Ledger daemon / SQLite                                 | Not started              |
| CLI/MCP/HTTP interceptors                              | Not started              |
| Reconcilers                                            | Not started              |
| Sandbox anti-bypass profiles                           | Not started              |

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
=> 13 test files passed
=> 159 tests passed

pnpm run test:integration
=> 3 integration test files passed
=> 9 integration tests passed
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

### 7. Classification deferred until after fingerprinting

Fingerprint v1 intentionally does not classify operations.

Why: canonicalization and redaction must be deterministic and stable before adding a heuristic classification layer. Classification must remain fail-closed and testable independently.

### 8. No new runtime dependency in Step 3A

`zod@4.6.7` remains the only runtime validation dependency and was added during the intent schema phase.

Why: Step 3A did not need another runtime dependency, and every dependency addition requires registry, maintainer history, license, and release-age verification.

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

### Outstanding fingerprint defects found in architecture review

Architecture review of PR #7 produced findings that are not yet fixed. They
are security-relevant and block mutation classification, which depends on
trustworthy normalization and redaction:

1. **Common credential field names are not redacted.** `token`, `refreshToken`,
   `secretAccessKey`, and similar names are absent from the sensitive-key table,
   so those values reach canonical processing without salted equality.
2. **URL sanitization is incomplete.** Only the userinfo password is redacted, so
   credentials embedded in the query string survive in the sanitized URL.
   Username-only userinfo is also incorrectly treated as a password.
3. **HMAC provider output is not validated.** A provider returning a non-digest
   string is accepted even though payload digests are validated.
4. **CLI normalization can collide and can throw.** Unknown short flags are
   lowercased so `-A` and `-a` normalize identically, and `--constructor=value`
   raises a `TypeError` instead of a structured failure.
5. **Minor:** `docs/contracts/fingerprint-v1.md` and source comments cite RFC
   8789 where RFC 8785 is meant.

### Open Dependabot PRs require manual review

As of this handoff, open PRs include:

- PR #4: `chore(deps-dev): bump @types/node from 22.20.7 to 26.6.11`
- PR #5: `chore(deps-dev): bump typescript from 5.9.3 to 6.0.3`

Do not blindly merge them:

- `@types/node@26.x` is a Node 26-era type package while the project targets Node 22.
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

### Immediate next step

Fix the outstanding fingerprint defects listed above first, then start Step 3B.

Recommended branch:

```text
fix/fingerprint-redaction-hardening
```

Rationale: mutation classification will consume the same normalization and
redaction pipeline, so redaction gaps would become classification bugs. This
ordering was agreed in the architecture review.

### After fingerprint hardening

Start **Step 3B: mutation classification and agent request corpus** only after explicit approval.

Recommended branch:

```text
feat/mutation-classification-corpus
```

Scope:

- Add `MutationClass` output:
  - `read-only`
  - `local-mutating`
  - `external-mutating`
  - `ambiguous`
- Add CLI classification rules.
- Add HTTP classification rules.
- Add MCP classification rules.
- Do not trust MCP `idempotentHint`.
- Treat unknown commands, tools, and routes as `ambiguous`.
- Add a machine-readable corpus of at least 100 real agent-style requests.
- Include ambiguous fixtures, not only known-safe cases.
- Keep replay eligibility separate from mutation classification.

Suggested commits:

```text
feat/fingerprint: classify external mutations conservatively
test/fingerprint: add agent request classification corpus
docs/fingerprint: document classification and ambiguity rules
```

### After Step 3B

Then plan the storage layer:

- `@safepulse/ledger` or equivalent
- SQLite WAL schema
- fsync-before-dispatch enforcement
- Startup crash-recovery sweep
- Natural-key locking
- Retention and tombstones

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

The repository is in a clean stopping state after PR #9.

Do not begin fingerprint hardening, Step 3B, or any later implementation step without explicit user approval.
