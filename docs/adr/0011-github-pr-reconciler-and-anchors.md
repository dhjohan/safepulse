# ADR 0011 — GitHub PR reconciler and self-contained anchors

- **Status:** accepted
- **Date:** Phase 5B
- **Context:** ADR 0010 (`gh pr create` shim vertical slice), `docs/contracts/intent-v1.md`,
  `docs/contracts/daemon-v1.md`, frozen ledger schema v5 (migrations v1–v5 are SHA-256
  guarded), `packages/schema/src/identifiers.ts`

## Context

The `safepulse-gh` shim (`gh pr create`) prepares intents with `anchorRef: null` and,
on a nonzero/unknown outcome, settles them as `UNKNOWN_OUTCOME`. The frozen domain
contract refuses conclusive reconciliation evidence (`commit`, `absence`, and non-null
`inconclusive`) against a target whose `anchorRef` is null, so a read-only reconciler
alone cannot settle a shim-created intent without a pre-dispatch anchor.

Two constraints shape the design:

1. **Schema v5 is frozen.** Migrations v1–v5 are SHA-256 guarded and the ledger schema
   version is frozen at 5. Adding a `reconciliation_anchors` table would need a new
   migration v6 and contract churn.
2. **Reconciliation probes are read-only and evidence-gated.** A weak probe — 404,
   redirect, pagination, cached response, rate limit, auth failure, timeout, missing
   anchor, or ambiguous matches — never proves absence and never proves a commit.

## Decision

### 1. Self-contained anchor in `anchorRef` (Option B, zero migration)

For the v1 GitHub PR vertical slice the pre-dispatch anchor is encoded directly in the
target's `anchorRef`:

```
ghpr1:m<maxPullNumber>:t<unixSec>
```

- `maxPullNumber` is the highest pull-request number observed for the target's
  `(owner, repo, base, head)` before dispatch, or `0` when none existed.
- `unixSec` is the observation instant (whole seconds).
- The string fits `EvidenceReferenceSchema` (`8–96` chars, identifier character set).

GitHub pull-request numbers are strictly monotonic per repository, so a PR with
`number > maxPullNumber` observed after dispatch is a new PR matching the intent's
`(base, head)` filter. Pre-existing open or closed PRs are ignored without relying on
cross-machine wall clocks. The `t` component preserves when the anchor was observed for
diagnostics and staleness checks.

The shim captures the anchor only when `SAFEPULSE_GITHUB_READ_TOKEN` is configured. If
capture fails, the shim refuses with exit `1` before preparing an intent or invoking the
real `gh`. Without a configured read token the shim keeps `anchorRef: null` for
backward compatibility.

Before a Git, Kubernetes, or multi-target reconciler lands, schema v6 with a
`reconciliation_anchors` table (or an equivalent provider-owned anchor store) should be
revisited. Anchor strings are adapter-owned and opaque to the ledger.

### 2. Least-privilege read token

The read-only GitHub token comes only from the environment variable
`SAFEPULSE_GITHUB_READ_TOKEN`:

- It is never accepted through argv (`--token` / `--github-token` are refused), never
  falls back to `GH_TOKEN` or `GITHUB_TOKEN`, and is never persisted, logged, echoed in
  envelopes, or included in evidence digests.
- `sanitizeChildEnv` strips every `SAFEPULSE_*` variable (case-insensitively) before
  invoking the real `gh`, so the read token never reaches the child process.
- The token is expected to be a read-only fine-grained PAT or GitHub App installation
  token scoped to the target repository's pull requests.

### 3. Reconciler authority stays on the agent listener

`safepulse-reconcile` is an agent-side tool: it connects only to the `agent` IPC
listener with the agent credential and uses only `getIntent`, `reconcileCommit`,
`reconcileAbsent`, and `recordInconclusiveProbe`. It refuses `--role`, `--endpoint`,
`--operator-credential`, and argv tokens.

Human escalation (`requestHumanResolution`) and human resolution (`resolveHuman`) stay
on the operator-only `safepulse` CLI (`intent escalate` and `intent resolve`). No new
IPC operation is added, no `listIntents` operation is invented, and no CLI opens SQLite
directly (ADR 0005, ADR 0007, ADR 0010). Because there is no list operation, the
reconciler takes `--intent-id <id>` explicitly.

### 4. Conservative read-only HTTP probe rules

The GitHub adapter:

- Issues exactly one `GET` per invocation. It never retries and never sends a mutating
  request.
- Requires `https:` API base URLs (default `https://api.github.com`).
- Refuses to follow redirects (`redirect: 'manual'`); any `3xx` is `RECONCILER_FAILURE`.
- Caps the response body at 1 MiB (`content-length` and streaming enforcement); larger
  bodies are `body-too-large` → inconclusive.
- Sends `?state=all&base=<base>&head=<owner>:<branch>&sort=created&direction=desc&per_page=100`.
  A head without an explicit owner is prefixed with the repository owner (GitHub's API
  silently returns `[]` otherwise).
- Maps probe outcomes as follows:

| Probe condition                                                             | Result                                                         |
| :-------------------------------------------------------------------------- | :------------------------------------------------------------- |
| `200`, single new PR (`number > maxPullNumber`)                             | `commit`, `upstreamResourceId = pull/<number>`                 |
| `200`, no new PR, complete page, after absence delay                        | `absence` (`EMPTY_LIST` / `RESOURCE_ABSENT`)                   |
| `200`, no new PR, before `minAbsenceDelayMs` (30 s `default`)               | inconclusive `STALE_RESPONSE`                                  |
| `200` with `Link: rel="next"`                                               | inconclusive `RECONCILER_FAILURE`                              |
| `200` with positive or non-numeric `Age`                                    | inconclusive `STALE_RESPONSE`                                  |
| `200` with more than one new PR or malformed body                           | inconclusive `RECONCILER_FAILURE`                              |
| `404` on `/pulls`                                                           | inconclusive `UNAUTHORIZED_OR_FORBIDDEN` (never absence)       |
| `401`                                                                       | inconclusive `UNAUTHORIZED_OR_FORBIDDEN`                       |
| `403` with rate-limit headers (`x-ratelimit-remaining: 0` or `Retry-After`) | inconclusive `RATE_LIMITED_429`                                |
| other `403`                                                                 | inconclusive `PERMISSION_DENIED`                               |
| `429`                                                                       | inconclusive `RATE_LIMITED_429`                                |
| other status (including `3xx`, `5xx`)                                       | inconclusive `RECONCILER_FAILURE` (no numeric upstream status) |
| timeout / network error / oversized body                                    | inconclusive `TIMEOUT` / `SOCKET_RESET` / `RECONCILER_FAILURE` |
| target has no anchor or an unparseable anchor                               | inconclusive `MISSING_REQUIRED_ANCHOR`                         |

This honors the frozen schema rule that only `RATE_LIMITED_429`,
`UNAUTHORIZED_OR_FORBIDDEN`, and `PERMISSION_DENIED` may carry a numeric
`upstreamStatus`; all other inconclusive reasons carry `null`.

`upstreamResourceId` is the bounded adapter-owned `pull/<number>` rather than
`github.com/<owner>/<repo>/pull/<number>`: the latter can exceed the 96-character
`UpstreamResourceIdSchema` bound for maximum-length owner/repository names and would
make a matching PR permanently unreconcilable. The intent's target natural key already
carries `(owner, repo, base, head)`.

### 5. Exit codes for `safepulse-reconcile`

- `0` — the probe settled the intent (`RECONCILED_COMMIT` or `RECONCILED_ABSENT`) and the
  daemon accepted the evidence.
- `1` — usage/config/precondition error, invalid intent, unsupported operation, or a
  confirmed domain/ledger refusal (for example the evidence bound is already reached).
  No probe is sent for a local precondition failure.
- `2` — the outcome remains unknown. This explicitly covers **both** confirmed
  inconclusive evidence recorded (`recordInconclusiveProbe` accepted; the intent stays
  `UNKNOWN_OUTCOME`) **and** transport uncertainty (IPC disconnect, timeout, an
  `UNKNOWN` outcome frame, or an unconfirmed write). Callers must treat exit `2` as
  "still unknown", never as proven absence and never as success.

### 6. Pre-5B.3 intents remain unreconcilable by design

Intents created before the shim captures anchors (or when no read token was configured)
have `anchorRef: null`. Probing them returns `MISSING_REQUIRED_ANCHOR`; they stay
`UNKNOWN_OUTCOME` until an operator escalates them with `safepulse intent escalate` and
records a human resolution with `safepulse intent resolve`. This fail-closed behavior is
intentional and must be documented for operators rather than silently inferring absence.

## Consequences

- No schema or ledger migration is required for the GitHub PR reconciler; migrations
  v1–v5 stay frozen.
- The `gh pr create` vertical slice closes end-to-end: anchor capture → write-ahead
  dispatch → `UNKNOWN_OUTCOME` → read-only probe → `RECONCILED_COMMIT` /
  `RECONCILED_ABSENT`, or inconclusive evidence → operator escalation/resolution.
- Reintroducing a token requires restarting the shim configuration; tokens are read
  from the environment at invocation time only.
- The GitHub reconciler is deliberately narrow: `adapter === 'github'`,
  `operation === 'create-pull-request'`, exactly one target, and fewer than
  `SCHEMA_LIMITS.maxEvidenceEntries` attached evidence entries. Other adapters and
  operations remain refused until their own reconcilers are approved.
- Tests inject one shared fake `HttpGetFn` seam into both anchor capture and outcome
  probing; no test reaches the real network.
- Deferred findings D-2, D-3, D-4, D-6, D-8, D-12 remain open. Phase 5 MCP/HTTP
  interception and later CLI shims remain not started and need approval.
