# SafePulse contributor rules

## Scope and architecture

- Keep each branch and PR limited to one approved plan step or sub-step.
- Phase 0 is repository hardening only; do not add feature code until it is approved.
- Redact secrets before persistence. Never write credentials, raw authorization headers, cookies, or connection-string passwords to the ledger or logs.
- Persist and fsync an intent before any mutating dispatch. Treat interrupted or unfinished dispatch as `UNKNOWN_OUTCOME`, never as unsent.
- Reconciliation probes are read-only. Inconclusive, unauthorized, rate-limited, or offline probes must not prove absence.
- Keep agent dispatch APIs separate from operator-only resolution and administration APIs.
- Do not hand-edit generated files or lockfiles. Regenerate them with the owning tool and commit the result.

## Setup

Prerequisites: Git, Python 3, and Go for local Gitleaks/actionlint execution. Step 1 adds the Node/Corepack toolchain.

```sh
python -m venv .venv
# Windows PowerShell: .venv\Scripts\Activate.ps1
# Linux/macOS: source .venv/bin/activate
python -m pip install pre-commit==4.7.0
python -m pre_commit install --install-hooks
```

## Repository verification

Run these checks for repository-hardening changes:

```sh
git diff --check
python -m pre_commit run --all-files
go run github.com/zricethezav/gitleaks/v8@v8.30.1 git --config .gitleaks.toml --redact --log-opts="--all" .
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/security.yml
```

Once Step 1 creates `package.json` and the lockfile, these commands are also mandatory:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:integration
corepack pnpm audit --audit-level=high
```

## Hard prohibitions

- **Don't** add `@ts-ignore`, `# type: ignore`, or `eslint-disable`. **Instead**, fix the underlying type or lint violation. **Because**, suppressions hide defects at trust boundaries.
- **Don't** swallow exceptions or convert every failure into success. **Instead**, preserve structured errors and conservative outcome states. **Because**, an unknown mutation may already have landed upstream.
- **Don't** weaken, skip, or delete a failing test merely to pass CI. **Instead**, fix the implementation or correct an objectively invalid fixture with an explanation. **Because**, the chaos matrix is a safety gate.
- **Don't** use `--no-verify`, bypass hooks, disable scanners, or add broad secret allowlists. **Instead**, fix the finding or document a narrowly scoped benign exception. **Because**, this repository handles security-sensitive execution paths.
- **Don't** add a dependency from an unverified registry or with an incompatible license. **Instead**, verify its official registry presence, release/maintainer history, and license, then update the lockfile. **Because**, interceptors and CI are supply-chain boundaries.
- **Don't** use mutable GitHub Action tags, `pull_request_target` with untrusted checkouts, or broad workflow permissions. **Instead**, pin full commit SHAs with version comments and elevate only the job that requires it. **Because**, workflows process public contributions.

## Git and PR discipline

- Never commit directly to `main`; use one `chore/`, `feat/`, `fix/`, or `sec/` branch per logical task.
- Use atomic Conventional Commits. Keep messages suitable for permanent public history.
- Before staging, run `git status` and inspect `git diff`. Stage explicit reviewed paths; do not blindly use `git add -A`.
- Never force-push, amend or rebase pushed shared commits, or commit prompt scratchpads, local machine paths, credentials, or runtime databases.
- Pin every new GitHub Action to a verified full 40-character commit SHA and retain a human-readable version comment.

## Definition of done

- Every applicable command above exits successfully; record actual observed output in the PR or completion report.
- The diff contains only the approved step, no generated noise, and no unreviewed files.
- New behavior has focused tests, including failure and crash-window cases where relevant.
- Security-sensitive changes document trust boundaries, redaction behavior, and failure-closed behavior.
- Stop after the approved step. Do not begin subsequent feature work without the required approval.
