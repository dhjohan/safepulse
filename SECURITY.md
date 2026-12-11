# Security Policy

## Report a Vulnerability

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/dhjohan/safepulse/security/advisories/new).

**Do not open a public issue for an exploitable vulnerability.** Public reports can expose users before a fix is available.

Include, where possible:

- The affected commit, release, and platform.
- The security impact and the trust boundary crossed.
- A minimal reproduction or proof of concept.
- Any relevant logs, with credentials and personal information removed.

Never include live tokens, private keys, production data, or third-party secrets in a report. Use the private advisory to coordinate investigation, remediation, and disclosure.

## Supported Versions

Until versioned releases are published, security fixes target the `main` branch. The supported release policy will be updated when releases begin.

## Security-Sensitive Scope

SafePulse is intended to mediate external mutations and store redacted intent metadata. Reports involving duplicate dispatch, unsafe reconciliation, credential persistence, IPC authorization, proxy CA handling, sandbox bypass, or CI supply-chain compromise are especially relevant.
