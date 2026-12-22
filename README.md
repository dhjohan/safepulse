# SafePulse

A local side-effect intent ledger and unknown-outcome reconciliation proxy for autonomous coding and operations agents.

> **Status: pre-alpha.** SafePulse is not yet installable or released. This repository currently contains the determinism foundations, the durable SQLite intent ledger, and the local daemon coordinator and IPC foundation: a pure intent contract and state machine (`@safepulse/schema`), deterministic payload fingerprinting, redaction and mutation classification (`@safepulse/fingerprint`), the storage-backed coordinator and local IPC transport (`@safepulse/daemon`), and the durable intent ledger (`@safepulse/ledger`, SQLite storage core). Interception surfaces, automatic reconcilers, and sandbox integration are not implemented yet. The implementation is Node.js + TypeScript, Windows-first with portable Unix/macOS abstractions.

## Why SafePulse

Autonomous agents retry. Networks time out. Agents crash and resume. Users cancel work mid-flight. Parallel subagents race each other. Any of these can turn one intended external mutation into duplicate pull requests, tickets, payments, deploys, or database writes.

Local snapshots can restore files, but they cannot undo an external side effect. A stateless approval gateway can gate a call, but it does not remember what happened when the outcome was unknown, and it cannot reconcile upstream state before a retry.

SafePulse sits between the agent and the outside world. It records intent before dispatch and treats an ambiguous outcome as **unknown**, never as "it did not happen."

```text
504 timeout after GitHub accepted the PR
        |
        v
agent retries with reworded arguments
        |
        v
naive deduplication misses it -> duplicate PR

SafePulse: same natural target key -> retry blocked -> read-only
reconciliation finds the original PR -> returns its real URL
```

## Safety properties

- **Write-ahead intent.** A mutating call is persisted and fsynced before any bytes are sent.
- **Crash means unknown.** An unfinished intent is promoted to `UNKNOWN_OUTCOME`, never assumed unsent.
- **No blind retries.** An uncertain mutation requires verified read-before-retry reconciliation or explicit human resolution.
- **Reworded retries are blocked.** Natural target keys match the real-world object being mutated, not just the raw argument text.
- **Anchors prevent false positives.** Pre-dispatch observations distinguish this attempt from pre-existing upstream objects.
- **Secrets never reach the ledger.** Credentials are redacted before persistence; salted HMACs preserve equality checks where needed.
- **Reconcilers are read-only.** Verification probes never mutate upstream state.
- **Agent and operator trust are separate.** Agents may request dispatch; only operators may resolve uncertainty or administer the daemon.

## Planned architecture

```text
Agent / subagent
  |-- MCP calls --------------+
  |-- CLI calls (gh, git...) --+--> interception --> ledgerd --> external service
  |-- HTTP(S) calls ----------+
```

Interception surfaces:

| Surface              | Purpose                                                                                                       |
| :------------------- | :------------------------------------------------------------------------------------------------------------ |
| MCP proxy            | Transparent stdio and Streamable HTTP forwarding with manifest overrides.                                     |
| CLI shims            | PATH interception for `gh`, `git`, `kubectl`, and similar tools, executing raw argv arrays.                   |
| HTTP(S) egress proxy | Destination tracking and method/path inspection; payload-level HTTPS inspection only when explicitly enabled. |

The `ledgerd` daemon owns the durable SQLite WAL ledger, natural-key locking across subagents, dispatch, crash recovery, pluggable read-only reconcilers, and the human escalation queue. The daemon and its database are intended to live outside the agent's writable sandbox.

## Non-goals

- SafePulse is not an OS sandbox and does not replace one.
- It does not make upstream APIs idempotent.
- It does not silently intercept clients that pin certificates or ignore custom CAs.
- It does not automatically retry an unknown mutation.

## Status and roadmap

SafePulse is in early development. There is no published package or supported installation yet.

Completed milestones:

1. Repository hardening and contributor guardrails.
2. Intent contract and state machine (records, transitions, evidence, errors).
3. Deterministic payload fingerprinting and secret redaction.
4. Durable intent ledger (SQLite storage, ownership, recovery, retention).
5. Daemon coordinator lifecycle and local IPC transport foundation.

Directional milestones:

1. CLI shims and operator controls.
2. MCP and HTTP(S) interception.
3. GitHub, Git, and Kubernetes reconcilers with human escalation.
4. Sandbox integration and chaos/fault-injection hardening.

This roadmap is directional and is not a release commitment.

## Development

SafePulse uses a strict pnpm workspace with Node.js and TypeScript. The toolchain and the pure contract packages are established; no release or install is published yet.

```sh
git clone https://github.com/dhjohan/safepulse.git
cd safepulse
```

Local verification commands:

```sh
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm run build
pnpm run test:integration
pnpm audit --audit-level=high
```

Exact launcher preparation, repository hooks, secret scanning, workflow validation, architecture boundaries, and Git discipline are documented in [AGENTS.md](AGENTS.md).

## Contributing

Read [AGENTS.md](AGENTS.md) before contributing. Work happens on focused branches with atomic Conventional Commits and reviewed pull requests. Never commit directly to `main`.

## Security

Do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md) for private reporting instructions.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
