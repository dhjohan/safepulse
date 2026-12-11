## Summary

Describe the single logical change and link the approved plan step or issue.

## Verification

List every command run and its observed result. Do not mark checks complete without running them.

- [ ] `git diff --check`
- [ ] Pre-commit and secret-scanning checks passed.
- [ ] All applicable build, lint, typecheck, test, integration, and dependency-audit checks passed.
- [ ] Actual verification output is included below or in the linked checks.

```text
Paste concise raw output here.
```

## Security and Public-History Review

- [ ] No credentials, private URLs, personal data, local paths, or sensitive runtime state were added.
- [ ] Failure behavior remains conservative; uncertain mutations are not silently retried.
- [ ] New dependencies were registry-, maintainer-, and license-verified, with lockfiles updated.
- [ ] New Actions use full commit SHAs, and workflow permissions remain least-privilege.

## Review Focus

Call out trust boundaries, compatibility risks, and anything reviewers should test independently.
