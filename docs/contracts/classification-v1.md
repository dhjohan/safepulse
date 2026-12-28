# SafePulse Classification Contract — Version 1

Mutation classification answers one question: **what side effect is this request intended to have?** It is a pure, deterministic description of intent, and it deliberately does not answer any permission question.

## What this contract is not

Classification does **not** authorize anything. Concretely, it must never be read as an answer to any of these:

| Question                                           | Where it lives                                 |
| :------------------------------------------------- | :--------------------------------------------- |
| May this request be replayed?                      | intent contract and future ledger              |
| Do two requests mutate the same real-world object? | natural-key derivation, future ledger          |
| May SafePulse dispatch this request?               | `evaluateDispatchEligibility`, operator policy |
| Did the mutation actually land upstream?           | read-only reconciliation                       |
| May a retry be authorized?                         | `RetryAuthorization`, operator decision        |
| Was the upstream effect idempotent?                | nothing in v1 asserts this                     |

A `read-only` class is a statement about the request, not a licence to run it. An `ambiguous` class is not an error and not a green light.

## Classes

| Class               | Meaning                                                             |
| :------------------ | :------------------------------------------------------------------ |
| `read-only`         | The request inspects state and is not intended to change it.        |
| `local-mutating`    | The request changes local state only; nothing visible upstream.     |
| `external-mutating` | The request changes state on a service or cluster outside the host. |
| `ambiguous`         | The rules cannot describe the operation, so no class is granted.    |

## Versioning

Every result carries:

```json
{
  "classificationVersion": 1
}
```

Version 1 behaviour must not change silently. Adding a rule, changing a class, or changing the precedence requires a new classification version and a corpus update.

## Result shape

```json
{
  "classificationVersion": 1,
  "surface": "cli",
  "mutationClass": "external-mutating",
  "ruleId": "cli.git.external-mutating.push",
  "reasonCode": "MATCHED_RULE"
}
```

Reason codes:

| Code                    | Meaning                                                |
| :---------------------- | :----------------------------------------------------- |
| `MATCHED_RULE`          | An exact rule matched, including its class.            |
| `UNKNOWN_OPERATION`     | The operation is not modelled.                         |
| `UNSUPPORTED_ARGUMENTS` | The arguments exceed or contradict the modelled arity. |
| `ARBITRARY_EXECUTION`   | The tool can run an arbitrary command or statement.    |
| `AMBIGUOUS_RULE`        | An operation-carrying route or tool, not modelled.     |
| `CONFLICTING_RULES`     | More than one rule matched with different classes.     |
| `MANIFEST_REQUIRED`     | Trusted semantics must be supplied by the caller.      |

The result contains classification metadata only. It never contains argv, URLs, bodies, headers, credentials, or free-text explanations.

## Rule precedence

1. A malformed request is a schema violation, not an `ambiguous` classification.
2. An explicit ambiguous or arbitrary-execution rule overrides every allow rule.
3. Conflicting matches with different classes produce `ambiguous`.
4. Exact external-mutating rule.
5. Exact local-mutating rule.
6. Exact read-only rule.
7. No match at all produces `ambiguous`.

Ambiguity always wins over permission. A request is only granted a class when one rule, and only one, describes it.

## CLI rules

Commands are matched as a **subcommand prefix plus a bounded number of trailing positional tokens**. Trailing positionals matter because they can change what a command does: `gh pr view 42` reads one pull request, but an extra unmodelled token is not permission to assume the same thing. For a **read-only** rule the bound counts operands as well as trailing subcommand tokens: a read-only listing with an operand it does not model (`git remote -v set-url …`, `git branch --list new-branch`) is `ambiguous`. Mutating rules carry their operands as part of the operation and keep the plain trailing-token bound.

Rules exist for `gh`, `git`, `kubectl`, `npm`, `pnpm`, `pip`, and `docker`, and are keyed by executable. A Windows executable suffix (`gh.exe`) names the same tool as the bare name.

Examples:

| Request                   | Class               |
| :------------------------ | :------------------ |
| `gh pr list`              | `read-only`         |
| `gh pr view 42`           | `read-only`         |
| `gh pr create`            | `external-mutating` |
| `git status`              | `read-only`         |
| `git commit`              | `local-mutating`    |
| `git fetch` / `git clone` | `local-mutating`    |
| `git push`                | `external-mutating` |
| `kubectl get pods`        | `read-only`         |
| `kubectl apply -f x.yaml` | `external-mutating` |

### Deliberate CLI limits

- **Network access does not imply external mutation.** `git fetch` and `git clone` change local state only.
- **A shell or interpreter is arbitrary execution.** `bash`, `sh`, `zsh`, `dash`, `cmd`, `powershell`, `pwsh`, `python`, `python3`, `node`, `ruby`, `perl`, and `eval` are always `ambiguous`, whatever their arguments.
- **A database client is arbitrary execution.** `psql` and `mysql` are always `ambiguous`, because a statement can do anything the credentials allow.
- **Flag identity is case-sensitive.** `--Force` and `--force` are different requests, so no adapter-independent short-alias table is applied: the normalizer receives only an executable name, and one tool's aliases must not be applied to another.
- **A flag that changes the operation downgrades a read.** `git branch -d old` is not a read, even though `git branch --list` is. Combined short-flag clusters are split before the check, so `-df` and `-Dv` are treated like their individual altering characters.
- **A secret flag never swallows a long flag.** A secret-vocabulary flag consumes its next argument as its value only when that argument does not start with `--`: `--password -secret` consumes `-secret` as secret material, but `--password --delete` keeps `--delete` visible as the altering flag it is, so the read above is downgraded.
- **`kubectl exec` is arbitrary remote execution**, not a modelled mutation.
- **A dry-run flag does not make a mutation read-only.** `kubectl delete pod x --dry-run=client` is still `external-mutating`.
- **An unknown executable, and an unmodelled subcommand under a known tool, are `ambiguous`.**

## HTTP rules

HTTP requires **host and method**, and route templates ignore identifier position so a reworded URL with the same template classifies identically.

Only a deliberately narrow set of hosts is trusted, because classification by method is only valid where it actually holds. The trusted hosts are `api.github.com`, `api.uploads.github.com`, `gitlab.com`, `api.gitlab.com`, `api.bitbucket.org`, and `kubernetes.default`.

On a trusted host:

- `GET`, `HEAD`, and `OPTIONS` are `read-only`.
- `POST`, `PUT`, `PATCH`, and `DELETE` are `external-mutating`.

### Deliberate HTTP limits

- **An unknown host never inherits route trust.** A lookalike host, or a familiar path on an untrusted host, is always `ambiguous`.
- **A mutating method on an unknown host is not confirmed external.** It returns `ambiguous` with reason `MANIFEST_REQUIRED`, not `external-mutating`.
- **Operation-carrying routes are always `ambiguous`**, because the effect lives in a body or parameter the rules do not parse: `graphql`, `gql`, `search`, `query`, `exec`, `proxy`, `raw`, and `sql` route segments.
- **Every path segment is percent-decoded before that check.** `%67raphql` is `graphql`, a decoded slash smuggles a route boundary (`repos%2fgraphql`), and an undecodable segment (`%E0%A4%A`) proves nothing about the route: all three are `ambiguous`.
- **Hosts with non-standard conventions are deliberately excluded** and therefore `ambiguous`. Slack uses POST for reads, so method alone cannot classify it. Model APIs can trigger agentic side effects that are not durable mutations of a named resource. Payment and issue-tracker APIs need per-route modelling.
- **Redirects are not followed and response bodies are never inspected.**
- **The documented limitation of the blanket GET rule:** classifying GET as a read on a trusted host assumes the host does not expose state-changing GET routes. If a trusted host does, the correct fix is a per-route rule for it, not a blanket downgrade.

## MCP rules

MCP classification requires the complete identity `server + toolName` to be supplied by a trusted, caller-provided manifest.

- An unknown server or tool is `ambiguous` with reason `MANIFEST_REQUIRED`.
- **A manifest that does not satisfy the declared shape supplies nothing.** `version` must be `1`, `tools` must be an array, and every entry must declare a string `server`, `toolName`, and `ruleId` plus a supported `mutationClass`. A malformed manifest is treated as absent — the tool is `ambiguous` with reason `MANIFEST_REQUIRED` — because a manifest that fails its own contract cannot grant a class. The manifest is caller-supplied data, not a request, so this fail-closed ambiguity does not contradict rule precedence 1.
- **Duplicate entries for one tool identity must agree.** Two entries with the same `server` and `toolName` and the same class are one declaration. Different classes are a conflicting match: `ambiguous` with reason `CONFLICTING_RULES` (rule precedence 3), in either entry order.
- A tool name on one server never inherits another server's classification.
- `idempotentHint`, `readOnlyHint`, `destructiveHint`, and every other client-supplied hint are ignored. A hint is attacker-controlled input, not a trust boundary.
- **General-purpose execution tool names are always `ambiguous`,** and no manifest can lift them: `exec`, `execute`, `executecommand`, `run`, `runcommand`, `shell`, `spawn`, `eval`, `evaluate`.
- The pure package never reads a manifest from disk, the environment, or the network.
- Parameters are never inspected, so two calls to the same tool share one classification.

## The corpus

The corpus is a reviewed, machine-readable contract at `packages/fingerprint/test/corpus/mutation-classification-v1.json`. Regenerate it with the owning command:

```sh
pnpm --filter @safepulse/fingerprint corpus:generate
```

The generator is strict: it classifies every case as it writes it, so a corpus entry can never encode an expectation the implementation does not produce. Expected values are the reviewed rule decisions captured in this document.

The conformance suite requires the corpus to be well formed and honest:

- valid JSON, schema version 1, unique identifiers, and a rationale per case;
- at least 100 cases, all four classes present, and all three surfaces present;
- every allow rule has at least one negative near miss on the same subject;
- every case reproduces exactly its documented class, rule, and reason;
- no result contains payload material.

### Updating the corpus

1. Change the rule, or the expectation, deliberately. Never weaken a case to make it pass.
2. Run `corpus:generate`.
3. Confirm the new case set still covers every allow rule with a negative near miss.
4. Add a positive and a negative case for any new rule.
5. Update this document in the same change.

## Purity and boundaries

`@safepulse/fingerprint` classification is pure. Production code imports no Node built-in and performs no filesystem, process, clock, randomness, network, or environment access. The machine salt and the digest provider are injected by the caller, and the MCP manifest is caller-provided data.

## Exclusions

Classification version 1 does not:

- derive natural keys or detect collisions;
- decide replay, retry, or dispatch eligibility;
- execute commands, resolve binaries, or follow redirects;
- inspect response bodies;
- parse SQL, GraphQL, or shell grammar;
- load manifests from disk, the environment, or the network;
- trust any client-supplied hint;
- assert idempotency or upstream outcome.
