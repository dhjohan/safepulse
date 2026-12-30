# ADR 0010 — Daemon host and CLI boundary

- **Status:** accepted
- **Date:** Phase 5A
- **Context:** `README.md` phase ordering, `docs/IMPLEMENTATION_PLAN.md` Phase 5
  sequencing decision, ADR 0005 (local IPC boundary), ADR 0007 (two facades,
  no shared role parameter)

## Context

Phase 5 had no runnable binaries: the coordinator is created programmatically
by tests. The plan grouped MCP/CLI/HTTP in Phase 5 and operator tooling in
Phase 8, while `README.md` put CLI shims and operator controls before MCP/HTTP.

## Decision

Phase 5 sequencing resolves to a vertical slice:

1. daemon host (`ledgerd`)
2. minimal operator CLI
3. CLI shims (`gh pr create` first)
4. read-only reconcilers
5. MCP/HTTP

The daemon host is a thin host process in `@safepulse/daemon`: the `./node-host`
export plus the `safepulse-ledgerd` bin wrap `createCoordinator` and the
`node-ipc` credential/endpoint helpers.

`packages/cli` (`@safepulse/cli`) holds both the operator CLI (`safepulse`) and
the agent CLI shims (`safepulse-gh`) as separate entrypoints with separate
credential files; no shared role parameter is introduced.

`INTENT_OPERATIONS` stays frozen at v1 for `gh pr create`
(`create-pull-request`); expanding operations for later shims (for example
`gh pr merge`) requires a future schema decision.

CLI and shim exit codes: `0` confirmed success; `1` usage/config error,
policy refusal, or confirmed domain/ledger failure; `2` outcome unknown
(`E_DAEMON_OUTCOME_UNKNOWN`, IPC disconnect/timeout, or unconfirmed
settlement); `3` the shim refused an unmodelled/ambiguous command before
dispatch (nothing sent).

## Consequences

- CLI and shims reach the daemon only over the local IPC transport (ADR 0005);
  they never open SQLite directly.
- Shims are mediated write-ahead: classify → fingerprint/redact →
  `prepareIntent` → `recordDispatchStart` → `execReal` →
  `commitDispatchedIntent` on exit 0 (or `markUnknownOutcome` otherwise);
  no mutation is retried.
- The operator CLI and shims connect only with their own credential files;
  no shared role parameter or shared credential is introduced.
- Deferred findings D-2, D-3, D-4, D-6, D-8, D-12 remain open.
- Phase 5 (interception surfaces) remains NOT STARTED (needs approval).
