# SafePulse Fingerprint Contract — Version 1

Fingerprint contract version 1 defines deterministic payload canonicalization, secret redaction, salted equality, digest computation, and bounded failure behavior. It is a pure contract: it does not ledger intents, dispatch mutations, execute commands, resolve binaries, follow redirects, inspect response bodies, or infer natural keys.

## Package boundary

`@safepulse/fingerprint` has two exports:

| Export                        | Boundary                                                                                                                                                                                   |
| :---------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@safepulse/fingerprint`      | Pure canonicalization, redaction, validation, and orchestration. Production source has no Node built-ins, filesystem, process, network, clock, randomness, console, or environment access. |
| `@safepulse/fingerprint/node` | Explicit Node-only digest adapter using `node:crypto`. This is the isolated cryptographic boundary.                                                                                        |

The machine salt is injected. It is not read from the environment or filesystem by this package.

## Versioning

Every result includes:

```json
{
  "schemaVersion": 1,
  "canonicalizationVersion": 1,
  "redactionPolicyVersion": 1
}
```

Version 1 behavior must not change silently. Any breaking canonicalization, boundary, redaction, or error-envelope change requires a new contract version.

## Supported surfaces

The public API accepts `surface` values:

- `cli`
- `mcp`
- `http`

Each surface payload must be an object.

### CLI

Input shape:

```ts
{
  executable: string;
  argv: readonly string[];
}
```

Normalization:

- Only the executable basename is retained. Path separators are stripped; the
  file extension is preserved, because the record names the executable as
  invoked.
- Raw `argv` is normalized into subcommands, operands, and flags.
- Includes `includesRawArgv: false`.
- Never reconstructs a shell command.
- Never executes the command or resolves the real binary.

Flag identity rules:

- Flag names preserve case, because CLI flags are frequently case-sensitive and
  `--Force`, `-A`, and `--force` are different requests. No adapter-independent
  alias table is applied: the normalizer receives only an executable name, and
  one tool's short aliases must not be applied to another.
- `--` ends option parsing; every following argument is an operand.
- A leading dash followed by a digit is a negative value, not a short flag.
- Repeated flags accumulate in order instead of overwriting each other.
- `__proto__`, `constructor`, and `prototype` are rejected as unsupported
  payloads rather than assigned into a parsed map.

### MCP

Input shape:

```ts
{
  server: string;
  toolName: string;
  params: unknown;
}
```

Rules:

- `idempotentHint` is not a safety or replay input.
- Missing tool names are rejected.
- Parameters must be canonicalizable JSON values.

### HTTP

Input shape:

```ts
{
  method: string;
  url: string;
  body: unknown;
}
```

Normalization:

- Method is uppercased.
- URL userinfo is parsed into explicit `username` and `password` fields.
- URL authority, path, and query parameters are retained.
- Query order is canonicalized by object key sorting.
- Redirect state is not represented.
- Headers are excluded by default and marked with `includesHeaders: false`.
- Response bodies are never accepted.
- `__proto__`, `constructor`, and `prototype` are rejected as unsupported
  payloads rather than assigned into the query map.

## Canonicalization

Canonicalization follows the RFC 8785-compatible strict JSON subset.

The canonical byte budget is enforced while emitting, so an oversized payload
is rejected before the full canonical form is assembled.

Accepted values:

- `null`
- `boolean`
- Finite `number`
- `string`
- Plain JSON objects
- Arrays of accepted values

Rules:

- Object keys sort by UTF-16 code-unit order.
- No insignificant whitespace is emitted.
- Non-finite numbers are rejected.
- Bigints, functions, symbols, maps, sets, class instances, dates, and other non-JSON values are rejected.
- Cyclic objects and arrays are rejected.
- Unsafe keys `__proto__`, `constructor`, and `prototype` are rejected.
- Maximum depth is bounded by `MAX_PAYLOAD_DEPTH`.
- Maximum canonical byte length is bounded by `MAX_CANONICAL_BYTES`.

Canonical bytes over the limit fail with `E_PAYLOAD_TOO_LARGE`.

## Secret redaction

Redaction runs before canonicalization. Raw secrets never enter canonicalizable output.

### Field-based redaction

Sensitive keys are normalized to case-insensitive alphanumeric tokens. Redacted categories include:

- Authorization and proxy-authorization headers
- Cookies
- API keys
- Access, auth, and security tokens
- Passwords
- Secrets and client secrets
- Connection strings
- Credentials and private keys
- Bearer tokens
- Generic token fields such as `token`, `refreshToken`, and `idToken`
- Credential and session fields from major providers, including `secretAccessKey`,
  `awsSecretAccessKey`, `awsSessionToken`, `x-amz-security-token`,
  `x-amz-credential`, and `x-goog-credential`
- Signing parameters such as `signature`, `x-amz-signature`, and `x-goog-signature`

CLI flag normalization and payload redaction share one secret-name vocabulary.
A CLI flag whose name is in that vocabulary consumes its value even when the
value starts with a dash (`--password -secret`), so a secret is never mistaken
for a cluster of single-character flags. On the HTTP surface, the normalized
`query` object applies the query-parameter vocabulary (including `sig`) to its
members; every other surface keeps the plain field-name behavior.

Matching is exact after normalization. Near misses such as `tokenCount`,
`tokenizer`, `secretary`, and `keyId` are deliberately not redacted, because
over-redacting destroys safe metadata without protecting a secret.

### Value-based redaction

Token-shaped strings are redacted without storing the value:

- GitHub `ghp_`, `gho_`, `ghs_`, `ghr_`, `ghu_`, and `github_pat_` forms
- Stripe-like `sk_live_`, `sk_test_`, `rk_live_`, and `whsec_` forms
- AWS access-key IDs beginning with `AKIA`
- Structured JWT-shaped tokens
- URLs carrying credential or signing material

URL handling is structured, not heuristic:

- A username with no password is not a password and is not redacted as one.
- A userinfo password is replaced with the marker `[REDACTED]`.
- Query parameters whose name carries credentials or whose value is token-shaped
  are replaced with the marker.
- The sanitized result is verified before it is returned: the original password
  is checked in raw and percent-encoded form, the result is re-parsed, and the
  whole string is scanned for token shapes.

When no secret-free representation can be proven, the readable URL is dropped
entirely and only the redaction marker survives. A partially sanitized URL is
never returned.

### Failure-closed behavior

The engine rejects rather than silently downgrades when:

- A secret is detected and salted equality is required but no salt or provider is supplied.
- The salt is not a `Uint8Array`.
- The payload contains unsupported JSON values or cycles.
- The payload contains an unsafe object key.
- The payload exceeds node, depth, byte, or redaction-record bounds.
- A canonicalization or digest invariant fails.
- An injected `DigestProvider` throws, or returns output that is not a lowercase
  64-character hexadecimal digest. Provider exception text and returned values
  are never copied into the error envelope.

The policy value `omit` is explicit. It produces a redaction marker without HMAC equality and records `equality: false`. It is not an implicit fallback.

## Salted HMAC equality

When `secretEqualityPolicy` is `hmac` and a secret is detected, the caller must supply:

- A `DigestProvider`
- A `Uint8Array` machine salt

The stored marker contains only:

```json
{
  "redacted": "<category>",
  "hmac": "<lowercase HMAC-SHA-256>"
}
```

Rules:

- The same secret and salt produce the same HMAC.
- Different secrets produce different HMACs.
- Different salts produce different HMACs.
- The HMAC pre-image is never stored.
- The readable canonical form never contains the HMAC pre-image.

The marker is not evidence that a credential was valid, and it is not a rate-limit or deduplication replacement for SafePulse intent semantics.

## Result and error envelopes

### Success

A successful fingerprint returns:

```json
{
  "schemaVersion": 1,
  "canonicalizationVersion": 1,
  "redactionPolicyVersion": 1,
  "surface": "cli",
  "adapter": "github",
  "operation": "create-pull-request",
  "payloadStorage": "redacted",
  "payloadSha256": "…",
  "byteLength": 123,
  "redactions": [
    {
      "path": ["flags", "password"],
      "category": "password",
      "equality": true
    }
  ]
}
```

`payloadStorage` is:

- `none` when no redaction record was produced.
- `redacted` when at least one redaction record was produced.

`payloadSha256` is a lowercase 64-character hexadecimal SHA-256 digest of the canonical redacted payload.

The canonical payload itself is not returned by the public success result.

### Failure

Failures return discriminated results with:

```json
{
  "code": "E_…",
  "message": "…",
  "details": {}
}
```

Failure codes:

- `E_SCHEMA_CONSTRAINT`
- `E_UNSUPPORTED_PAYLOAD`
- `E_CANONICALIZATION`
- `E_REDACTION_REQUIRED`
- `E_REDACTION_SALT_REQUIRED`
- `E_PAYLOAD_TOO_LARGE`

Messages are bounded and deterministic. Failures do not contain stack traces, raw payload material, header values, cookies, authorization values, connection strings, request bodies, or response bodies.

## Intent payload mapping

The result fields map directly to `@safepulse/schema` intent payload v1:

- `payloadStorage` maps to `payload.storage`
- `payloadSha256` maps to `payload.sha256`
- `redactionPolicyVersion` maps to `payload.redactionPolicyVersion`

This contract consumes the intent schema. It does not define a second payload version or change intent state semantics.

## Related contracts

Payload shape is defined here. What a payload _does_ is defined separately by the
mutation classification contract in
[`classification-v1.md`](classification-v1.md), which classifies CLI, MCP, and
HTTP requests as `read-only`, `local-mutating`, `external-mutating`, or
`ambiguous`. Fingerprinting v1 does not classify operations.

## Explicit exclusions

Fingerprint v1 does not:

- Write or read files
- Persist intent records
- Generate timestamps or random identifiers
- Compute natural target keys
- Classify operations as read-only, local-mutating, external-mutating, or ambiguous
- Decide replay or retry eligibility
- Handle WAL durability
- Intercept MCP, CLI, or HTTP traffic
- Trust MCP `idempotentHint`
- Reconcile upstream outcomes
- Authorize retries

Those responsibilities belong to later SafePulse components.
