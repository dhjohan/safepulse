# SafePulse intent contract version 1

This document is the human-readable companion to the generated JSON Schema
artifacts in [`packages/schema/contracts`](../../packages/schema/contracts). The
artifacts are generated output and must never be hand-edited; regenerate them
with:

```powershell
pnpm --filter @safepulse/schema contracts:generate
```

The schema version is `1` everywhere: on records, on transitions, and in every
generated artifact. A conformance test compares the in-memory contract documents
with the committed artifacts byte for byte, so drift cannot reach `main`.

## What a record is

A record is JSON-compatible metadata about **one intended external mutation**.
It is written before dispatch, and it is the only durable fact SafePulse relies
on when reconciling an ambiguous outcome.

Records carry safe metadata only:

- identifiers (intent, targets, evidence, resolution, anchor, authorization)
- operation, interception surface, and adapter
- agent identity
- targets with their natural keys and states
- state and bounded state reason
- creation, update, and dispatch timestamps
- retry and supersession links
- evidence and resolution references

### What a record never carries

`@safepulse/schema` rejects, rather than silently drops, every attempt to
persist raw material:

- raw `argv`, `args`, or any command-line argument
- environment variables or process environments
- request or response headers, cookies, and `authorization` values
- raw request or response bodies
- connection strings, passwords, secrets, tokens, and credentials
- unredacted stdout or stderr
- arbitrary metadata bags (`metadata`, `extra`, `extras`, `labels`,
  `annotations`, `tags`)

The rejection happens two ways. First, record schemas are strict, so unknown
keys are rejected outright. Second, a bounded depth scan walks the input and
rejects any of the forbidden field names above at any nesting depth before
parsing begins, so a hostile or sloppy caller cannot smuggle raw material past a
field name that happens to pass the strict check.

### Payload fields

Only these payload fields exist, and they are the only way a payload digest
enters a record:

| Field                    | Meaning                                 |
| :----------------------- | :-------------------------------------- |
| `storage`                | `'none'` or `'redacted'`                |
| `sha256`                 | digest of the payload                   |
| `redactionPolicyVersion` | required when `storage` is `'redacted'` |

`storage: 'none'` means SafePulse stores a digest and nothing else.
`storage: 'redacted'` additionally asserts the payload was passed through the
named redaction policy before persistence. Neither variant stores the payload.

### Bounds

Identifiers are 8–64 characters and match `^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`.
Natural keys are 3–128 characters, allow `/` for ref-like references, and reject
traversal (`..`) and URL authority (`//`) sequences. Messages are at most 200
printable ASCII characters with no control characters. Operator justifications
are at most 500 printable characters. An intent carries at most 32 targets, 8
evidence items, 8 resolution entries, and 8 evidence references per target.
Digests are lowercase hexadecimal SHA-256.

### Timestamps

Every timestamp is UTC RFC 3339 with an uppercase `T`, an optional fractional
part of at most 9 digits, and a mandatory `Z`. Local offsets such as
`+01:00` are rejected. Timestamps are validated as real calendar instants,
including leap years. Every transition rejects a timestamp that is not at least
as late as the record's last update. Dispatch metadata must match the intent's
adapter and surface, and `DISPATCHED` or directly `COMMITTED` records must carry
dispatch metadata. Resolutions and reconciliation evidence must neither predate the
intent nor postdate the record's last update; reconciliation evidence must not
predate dispatch.

## States

```text
INTENT_PREPARED
DISPATCHED
FAILED_SAFE
COMMITTED
UNKNOWN_OUTCOME
RECONCILED_COMMIT
RECONCILED_ABSENT
NEEDS_HUMAN_RESOLUTION
ABORTED
```

## Legal transitions

| From                     | To                                                                 |
| :----------------------- | :----------------------------------------------------------------- |
| `INTENT_PREPARED`        | `DISPATCHED`, `FAILED_SAFE`, `UNKNOWN_OUTCOME`                     |
| `DISPATCHED`             | `COMMITTED`, `UNKNOWN_OUTCOME`                                     |
| `UNKNOWN_OUTCOME`        | `RECONCILED_COMMIT`, `RECONCILED_ABSENT`, `NEEDS_HUMAN_RESOLUTION` |
| `NEEDS_HUMAN_RESOLUTION` | `RECONCILED_COMMIT`, `ABORTED`                                     |

`FAILED_SAFE`, `COMMITTED`, `RECONCILED_COMMIT`, `RECONCILED_ABSENT`, and
`ABORTED` are terminal and have no successors.

Matrix legality is necessary but not sufficient. The package does not expose a
generic outcome-setting transition function. Callers must use semantic
operations such as `markDispatched`, `reconcileCommit`, `reconcileAbsent`, and
`resolveHuman`, which supply and validate the required dispatch metadata,
evidence, target changes, and resolution records. Both the current and resulting
records are revalidated.

### Rejections that must stay rejected

The matrix rejects, and the conformance suite asserts:

- `DISPATCHED -> FAILED_SAFE`
- `UNKNOWN_OUTCOME -> DISPATCHED`
- `UNKNOWN_OUTCOME -> COMMITTED`
- `NEEDS_HUMAN_RESOLUTION -> DISPATCHED`
- `RECONCILED_ABSENT -> DISPATCHED`
- every transition out of a terminal state
- any transition with a non-monotonic or structurally invalid timestamp
- any transition whose supporting evidence is missing, mismatched, or out of
  order

## Targets and natural keys

An intent has one or more targets. Each target names the real-world object being
mutated with a **natural key**, and natural keys are unique within one intent.
This is what blocks a reworded retry: two intents that mutate the same object
share the natural key even when their argument text differs entirely.

A target carries:

- a target identifier
- its natural key
- an optional payload digest
- its target state
- an optional anchor reference
- up to 8 evidence references

One-target coverage includes single pull-request creation. Multi-target coverage
includes a Git push touching several refs and Kubernetes applies touching
several resources.

## Reconciliation

Reconciliation probes are read-only. They observe upstream state and never
mutate it.

Conclusive evidence must carry exactly the same anchor reference as each target
it settles. A missing target anchor, a missing evidence anchor, or a mismatched
anchor is rejected; it cannot prove either commit or absence. Evidence must not
predate dispatch. For an interrupted prepared intent with no dispatch metadata,
evidence must not predate the unknown-outcome recovery. A multi-target
reconciliation validates these rules for every unknown target it updates;
targets with different anchors require per-target evidence.

### Commit evidence

Carries the adapter, the observation timestamp, an evidence digest, the
upstream resource identifier where the adapter defines one, a provenance of
`AUTOMATED_PROBE` or `HUMAN_CONFIRMATION`, and an anchor reference.

### Absence evidence

Carries the adapter, an adapter-defined absence classification, the probe
timestamp, an evidence digest, and an anchor reference. An absence
classification is an explicit statement about what was observed, never a
default.

### Inconclusive evidence

Carries the adapter, the probe timestamp, one of eight documented
inconclusive reasons, an optional upstream status code, and an optional anchor
reference. Inconclusive evidence **never** proves absence and **never** proves
a commit.

The inconclusive reasons are:

| Reason                      | Meaning                                        |
| :-------------------------- | :--------------------------------------------- |
| `RATE_LIMITED_429`          | the adapter answered with HTTP 429             |
| `TIMEOUT`                   | the probe did not complete in time             |
| `SOCKET_RESET`              | the connection was reset mid-probe             |
| `UNAUTHORIZED_OR_FORBIDDEN` | the probe was refused by the upstream          |
| `PERMISSION_DENIED`         | the caller lacks the required permission       |
| `STALE_RESPONSE`            | the response may be from a stale replica       |
| `MISSING_REQUIRED_ANCHOR`   | the probe cannot be attributed to this attempt |
| `RECONCILER_FAILURE`        | the reconciler itself failed                   |

An upstream status code is representable only for the reasons that carry a
response; recording a status for `TIMEOUT`, `SOCKET_RESET`, `STALE_RESPONSE`,
`MISSING_REQUIRED_ANCHOR`, or `RECONCILER_FAILURE` is rejected as unverifiable
metadata. Raw response bodies are never captured at all.

An inconclusive outcome leaves the intent `UNKNOWN_OUTCOME` or escalates it to
`NEEDS_HUMAN_RESOLUTION`. Nothing else is permitted.

## Multi-target aggregate

The intent state is derived from its target states, in this precedence:

1. any `NEEDS_HUMAN_RESOLUTION` → `NEEDS_HUMAN_RESOLUTION`
2. any `UNKNOWN_OUTCOME` → `UNKNOWN_OUTCOME`
3. any `DISPATCHED` → `DISPATCHED`
4. any `INTENT_PREPARED` → `INTENT_PREPARED`
5. all `FAILED_SAFE` → `FAILED_SAFE`
6. all `ABORTED` → `ABORTED`
7. all committed, with at least one `RECONCILED_COMMIT` → `RECONCILED_COMMIT`
8. all directly committed → `COMMITTED`
9. all `RECONCILED_ABSENT` → `RECONCILED_ABSENT`
10. mixed terminal outcomes → `NEEDS_HUMAN_RESOLUTION` with
    `PARTIAL_TARGET_OUTCOME`

A mixed terminal outcome never silently resolves to success. It escalates.
Requesting human resolution moves every unresolved target into
`NEEDS_HUMAN_RESOLUTION`.

A recorded operator resolution with reason `HUMAN_RESOLVED` is the sole exception
to aggregate equality. It can close the overall intent while preserving
already-proven target outcomes, including a mixed committed/absent result. This
administrative override never rewrites target evidence and never changes
collision rules: committed targets remain committed, and aborted or unresolved
targets still require explicit retry authorization.

## Crash, cancellation, and dispatch failure

| Situation                             | Result                                                     |
| :------------------------------------ | :--------------------------------------------------------- |
| interrupted `INTENT_PREPARED`         | `UNKNOWN_OUTCOME` (`CRASH_INTERRUPTED`)                    |
| interrupted `DISPATCHED`              | `UNKNOWN_OUTCOME` (`CRASH_INTERRUPTED`)                    |
| cancelled `DISPATCHED`                | `UNKNOWN_OUTCOME` (`CANCELLED_IN_FLIGHT`), never `ABORTED` |
| pre-dispatch policy denial            | `FAILED_SAFE`, nothing dispatched                          |
| post-dispatch nonzero command failure | `UNKNOWN_OUTCOME` (`COMMAND_FAILED_NONZERO`)               |

An ambiguous outcome is never treated as unsent. `UNKNOWN_OUTCOME` asserts that
the mutation may already have landed upstream.

## Dispatch and collision gates

`evaluateDispatchEligibility` refuses a new dispatch unless the intent is
`INTENT_PREPARED`:

| State                    | Error code                    | Guidance                      |
| :----------------------- | :---------------------------- | :---------------------------- |
| `DISPATCHED`             | `E_INFLIGHT_MUTATION`         | reconcile read-only           |
| `COMMITTED`              | `E_ALREADY_COMMITTED`         | nothing to do                 |
| `RECONCILED_COMMIT`      | `E_ALREADY_COMMITTED`         | nothing to do                 |
| `UNKNOWN_OUTCOME`        | `E_RECONCILIATION_REQUIRED`   | reconcile read-only           |
| `NEEDS_HUMAN_RESOLUTION` | `E_HUMAN_RESOLUTION_REQUIRED` | await an operator             |
| `FAILED_SAFE`            | `E_RETRY_NOT_AUTHORIZED`      | amend or supersede            |
| `RECONCILED_ABSENT`      | `E_RETRY_NOT_AUTHORIZED`      | authorized superseding intent |
| `ABORTED`                | `E_RETRY_NOT_AUTHORIZED`      | abandon                       |

`evaluateIntentCollision` compares candidate natural keys with each existing
**target**, not just the aggregate intent state. This prevents an operator's
aggregate override from hiding a committed target. Without a valid
`RetryAuthorization`, the per-target results are:

| Existing target state    | Result                                    |
| :----------------------- | :---------------------------------------- |
| `FAILED_SAFE`            | no collision, the mutation never happened |
| `RECONCILED_ABSENT`      | `E_RETRY_NOT_AUTHORIZED`                  |
| `ABORTED`                | `E_RETRY_NOT_AUTHORIZED`                  |
| `COMMITTED`              | `E_ALREADY_COMMITTED`                     |
| `RECONCILED_COMMIT`      | `E_ALREADY_COMMITTED`                     |
| `INTENT_PREPARED`        | `E_INTENT_COLLISION_UNKNOWN_OUTCOME`      |
| `DISPATCHED`             | `E_INTENT_COLLISION_UNKNOWN_OUTCOME`      |
| `UNKNOWN_OUTCOME`        | `E_INTENT_COLLISION_UNKNOWN_OUTCOME`      |
| `NEEDS_HUMAN_RESOLUTION` | `E_INTENT_COLLISION_UNKNOWN_OUTCOME`      |

A valid authorization can cover reconciled-absent and aborted targets in a new
superseding intent. It never bypasses a committed, prepared, or in-flight target,
and it never covers an unknown-outcome or human-resolution target: retrying a
mutation of unknown outcome risks executing it twice, so those targets must
first be reconciled - to `RECONCILED_ABSENT` (proven absence, which an
authorization can then cover) or `RECONCILED_COMMIT` (already committed) - before
a retry may proceed. `ABORTED` alone is not evidence of absence. A retry after
proven absence also remains an explicit operator decision rather than an
automatic retry.

## Human retry authorization

A retry needs an explicit `RetryAuthorization` carrying an authorization
identifier, the original intent identifier, the original target natural keys,
the operator identity, the authorization timestamp, a bounded optional
justification, and a nullable superseding intent identifier.

Validation checks that the authorization names the original intent, does not
supersede its own original, does not predate the original's latest state, and
names only real target keys of that original. `buildSupersedingIntent` requires
the superseding intent identifier to name exactly the new intent being built;
an unbound authorization is not sufficient.

An authorization:

- never marks the original as absent
- never reopens or re-dispatches the original
- never overrides a committed, prepared, or in-flight target
- is bound to exactly one new, linked intent identifier in `INTENT_PREPARED`

`buildSupersedingIntent` creates that new intent and leaves the original record
byte-identical. A superseding intent must not predate its authorization or its
original, must be authorized for every target it carries, and must start every
target in `INTENT_PREPARED`. It may retry an authorized subset of the original
targets; authorized keys are checked against the original, not mistaken for a
requirement that the new intent carry every original target. The durable ledger
must atomically enforce identifier uniqueness and one-time authorization
consumption so two persisted intents cannot consume the same grant.

## Errors

```text
E_SCHEMA_VALIDATION
E_INVALID_STATE_TRANSITION
E_UNKNOWN_OUTCOME
E_INFLIGHT_MUTATION
E_INTENT_COLLISION_UNKNOWN_OUTCOME
E_ALREADY_COMMITTED
E_RECONCILIATION_REQUIRED
E_HUMAN_RESOLUTION_REQUIRED
E_RETRY_NOT_AUTHORIZED
E_PARTIAL_TARGET_OUTCOME
```

Errors are values with a `code`, a bounded message, a bounded detail bucket, and
bounded agent actions. Expected domain failures return a discriminated
`{ ok: true, value }` or `{ ok: false, error }`; they do not throw.

Serialized errors never contain stack traces, raw payloads, upstream response
bodies, or arbitrary exception values. A round-trip through
`parseSchemaError` re-validates the envelope.

## Purity

`@safepulse/schema` is a pure domain package. Its production source does not
import Node built-ins, read the clock, derive randomness, touch the network,
the filesystem, the process, or the environment, and performs no I/O. Callers
supply identifiers and timestamps explicitly, which is what makes the whole
package deterministic and its tests reproducible. Only the contract generator
script and the test suites may touch the filesystem, and both live outside
`src/` or in `*.test.ts`.
