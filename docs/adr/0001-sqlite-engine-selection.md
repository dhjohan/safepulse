# ADR 0001 — SQLite engine selection for the intent ledger

- **Status:** Accepted for the storage core, conditional on the verification evidence below being recorded when the dependency is added
- **Date:** 2026-12-12
- **Deciders:** SafePulse maintainers
- **Related:** `docs/contracts/ledger-v1.md`

## Context

The ledger needs synchronous, transactional, locally durable storage with:

- a single-writer, immediate-transaction mode, so a collision check and the write it protects cannot interleave;
- WAL journalling with `synchronous=FULL`;
- no asynchronous callback style, because the durability ordering must be readable at the call site;
- support on the repository's two CI platforms, Ubuntu and Windows, under the pinned Node 22 runtime (`>=22.13.0 <23`);
- no dependency that fails the repository's supply-chain policy: exact versions, minimum release age, blocked exotic subdependencies, strict engines, verified store integrity.

Two candidates were evaluated.

## Candidate 1 — `node:sqlite`

Measured on the pinned local runtime, Node `v22.17.0`:

```text
$ node -e "require('node:sqlite')"
loaded: DatabaseSync,StatementSync,constants,backup
(node:33396) ExperimentalWarning: SQLite is an experimental feature and might change at any time
```

**Strengths**

- Zero dependencies and zero supply-chain surface.
- Synchronous API (`DatabaseSync`), which matches the required transaction style.
- Ships with the runtime, so no native build or prebuilt-binary problem on either CI platform.

**Rejection reasons**

1. It emits `ExperimentalWarning` on the pinned runtime and the platform states the API may change at any time. The ledger's whole purpose is durable correctness; grounding that in an explicitly unstable API is the wrong trade.
2. Behaviour may change across Node 22 minor releases, while the repository pins a range (`>=22.13.0 <23`) and CI tracks `.node-version`. A durability contract should not vary by minor version.
3. Statements about transactional and pragma behaviour could not be treated as a stable guarantee to document against.

This is a sequencing rejection, not a permanent one. If `node:sqlite` is marked stable within the supported range, it should be reconsidered, because it removes the dependency below entirely.

## Candidate 2 — `better-sqlite3` (selected)

Registry facts observed at decision time:

```text
version       13.2.0
license       MIT
engines       node >=22
repository    https://github.com/WiseLibs/better-sqlite3
published     2026-11-14
maintainers   joshuawise
```

**Why it was selected**

- Synchronous API with explicit transaction helpers, matching the required `BEGIN IMMEDIATE` style.
- Mature, well-documented WAL and `synchronous` semantics that the contract can be written against.
- MIT licence, compatible with the repository's licence allowlist.
- `engines: node >=22` matches the supported runtime.
- Published well before the enforced minimum release age, so it is eligible under the repository's supply-chain policy.

**Risks recorded honestly**

- **Native module.** It needs a prebuilt binary or a local toolchain. Prebuilt coverage for Linux x64 and Windows x64 must be confirmed on both CI operating systems before merging.
- **Single active maintainer.** This is a supply-chain concentration risk. Mitigations: the exact version is pinned, the store pins the lockfile, `minimumReleaseAgeStrict` and `verifyStoreIntegrity` already apply, and adoption is reversible because all SQL lives in one adapter module behind a port.

## Verification evidence (recorded at adoption)

The dependency was added only after this evidence was collected.

| Check                       | Result                                                                                              |
| :-------------------------- | :-------------------------------------------------------------------------------------------------- |
| Resolved exact version      | `better-sqlite3@13.2.0`                                                                             |
| Licence                     | MIT, present on the workflow allowlist                                                              |
| Registry entry              | `https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-13.2.0.tgz`                             |
| `engines`                   | `node >=22`, compatible with the pinned `>=22.13.0 <23` range                                       |
| Release age                 | First published 2016; current release older than the enforced 7-day minimum                         |
| Maintainer                  | `joshuawise` — single active maintainer, recorded as a concentration risk                           |
| Types                       | `@types/better-sqlite3@9.6.0`, MIT                                                                  |
| Prebuilt binaries           | Ships `prebuilds/` for `linux-x64`, `linuxmusl-x64`, `win32-x64`, plus arm64 and macOS              |
| Install script              | **None.** No `install` or `postinstall`, so no build-script allowlist entry is required             |
| Loads on the pinned runtime | Yes — `select sqlite_version()` returned `3.54.1`                                                   |
| Lockfile                    | Generated only by pnpm; adds one runtime dependency, one dev dependency, and one workspace importer |

Two findings changed the risk picture in the dependency's favour:

1. Version 13 has **no install script at all** and resolves a shipped prebuilt
   binary through `node-gyp-build`. The main CI risk recorded above — needing to
   allow a native build step — does not apply, and `onlyBuiltDependencies` was
   deliberately left untouched.
2. Prebuilds cover both CI platforms directly (`linux-x64`, `win32-x64`), so no
   local toolchain is required on either runner.

The types package trails the runtime major (`9.6.0` versus `13.2.0`). That is
acceptable only because the surface used is intentionally narrow: `pragma`,
`prepare`, `run`, `get`, `all`, `exec`, and `close`. If the implementation needs
a v13-only API, the types must be revisited rather than cast around.

## Decision

Use `better-sqlite3` for `@safepulse/ledger/node`, at an exact pinned version.

The dependency is **not** added in the contract change. It is added by the storage-core change, which must record, in the pull request:

1. the resolved exact version and its registry entry;
2. the licence, and confirmation that it is on the workflow allowlist (`MIT`);
3. the maintainer and repository history check;
4. confirmation that the release is older than the enforced minimum release age;
5. prebuilt-binary availability, or a successful build, on both `ubuntu-latest` and `windows-latest`;
6. the lockfile diff, generated only by pnpm.

If any item fails, the storage-core change stops and returns to this ADR rather than swapping engines mid-implementation.

## Consequences

**Positive**

- Durability semantics rest on a stable, documented engine.
- All engine contact is confined to one adapter module behind `AgentLedgerPort` and `OperatorLedgerPort`, so the choice is replaceable.
- The engine can be swapped for `node:sqlite` later without changing the contract, the ports, or any test that targets the port instead of the engine.

**Negative**

- One native dependency enters the supply chain, with the review burden and CI native-build risk that implies.
- Container and sandbox images must be able to load a native module.

## Revisit triggers

- `node:sqlite` is marked stable within the supported Node range.
- `better-sqlite3` loses maintenance, changes licence, or drops prebuilt support for a CI platform.
- The repository requires an engine with encryption at rest, which would invalidate this choice rather than extend it.
