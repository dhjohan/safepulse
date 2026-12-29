/**
 * Mutation classification conformance.
 *
 * The load-bearing properties are: unknown is ambiguous, ambiguity is never
 * permission, hints never upgrade trust, and no result contains payload
 * material.
 */

import { describe, expect, test } from 'vitest';

import {
  CLASSIFICATION_VERSION,
  MUTATION_CLASSES,
  classifyMutationRequest,
  isClassificationReasonCode,
  isMutationClass,
  type McpClassificationManifest,
  type MutationClass,
} from './classification.js';
import { redactPayload } from './redaction.js';
import { canonicalizeJson } from './canonical.js';
import { expectFailure, expectSuccess } from '../test/results.js';

const cli = (executable: string, argv: readonly string[]): MutationClass =>
  expectSuccess(classifyMutationRequest('cli', { executable, argv })).mutationClass;

const http = (method: string, url: string): MutationClass =>
  expectSuccess(classifyMutationRequest('http', { method, url, body: null })).mutationClass;

const mcp = (
  server: string,
  toolName: string,
  manifest?: McpClassificationManifest,
): MutationClass =>
  expectSuccess(classifyMutationRequest('mcp', { server, toolName, params: {} }, manifest))
    .mutationClass;

const manifest: McpClassificationManifest = {
  version: 1,
  tools: [
    {
      server: 'github',
      toolName: 'create_pull_request',
      mutationClass: 'external-mutating',
      ruleId: 't',
    },
    { server: 'github', toolName: 'list_issues', mutationClass: 'read-only', ruleId: 't' },
    { server: 'github', toolName: 'commit_files', mutationClass: 'local-mutating', ruleId: 't' },
    { server: 'github', toolName: 'exec', mutationClass: 'read-only', ruleId: 't' },
    { server: 'github', toolName: 'review_code', mutationClass: 'ambiguous', ruleId: 't' },
  ],
};

describe('contract shape', () => {
  test('stamps classification version 1', () => {
    const result = expectSuccess(
      classifyMutationRequest('cli', { executable: 'gh', argv: ['pr', 'list'] }),
    );
    expect(result.classificationVersion).toBe(CLASSIFICATION_VERSION);
    expect(result.surface).toBe('cli');
  });

  test('declares exactly the four supported classes', () => {
    expect([...MUTATION_CLASSES]).toEqual([
      'read-only',
      'local-mutating',
      'external-mutating',
      'ambiguous',
    ]);
  });

  test('classifies a known git command with a rule identifier', () => {
    const result = expectSuccess(
      classifyMutationRequest('cli', { executable: 'git', argv: ['push', 'origin', 'main'] }),
    );
    expect(result.mutationClass).toBe('external-mutating');
    expect(result.ruleId).toBe('cli.git.external-mutating.push');
    expect(result.reasonCode).toBe('MATCHED_RULE');
  });

  test('every classification carries a documented reason code', () => {
    const results = [
      classifyMutationRequest('cli', { executable: 'git', argv: ['status'] }),
      classifyMutationRequest('cli', { executable: 'mystery', argv: ['run'] }),
      classifyMutationRequest('cli', { executable: 'bash', argv: ['-c', 'ls'] }),
      classifyMutationRequest('http', {
        method: 'GET',
        url: 'https://api.github.com/x',
        body: null,
      }),
    ];
    for (const result of results) {
      const value = expectSuccess(result);
      expect(isClassificationReasonCode(value.reasonCode)).toBe(true);
      expect(isMutationClass(value.mutationClass)).toBe(true);
    }
  });
});

describe('cli classification', () => {
  test('classifies each documented class', () => {
    expect(cli('gh', ['pr', 'list'])).toBe('read-only');
    expect(cli('gh', ['pr', 'view', '42'])).toBe('read-only');
    expect(cli('git', ['status'])).toBe('read-only');
    expect(cli('git', ['commit', '-m', 'x'])).toBe('local-mutating');
    expect(cli('git', ['fetch'])).toBe('local-mutating');
    expect(cli('gh', ['pr', 'create'])).toBe('external-mutating');
    expect(cli('git', ['push'])).toBe('external-mutating');
    expect(cli('kubectl', ['apply', '-f', 'x.yaml'])).toBe('external-mutating');
    expect(cli('npm', ['publish'])).toBe('external-mutating');
  });

  test('a network operation is not automatically externally mutating', () => {
    expect(cli('git', ['fetch'])).toBe('local-mutating');
    expect(cli('git', ['clone', 'https://example.com/x.git'])).toBe('local-mutating');
  });

  test('treats a windows executable suffix as the same tool', () => {
    expect(cli('gh.exe', ['pr', 'create'])).toBe('external-mutating');
    expect(cli('C:\\tools\\gh.exe', ['pr', 'list'])).toBe('read-only');
  });

  test('an unknown executable is ambiguous', () => {
    expect(cli('unknown-tool', ['status'])).toBe('ambiguous');
    expect(cli('totally-made-up', ['create', 'thing'])).toBe('ambiguous');
  });

  test('an unmodelled subcommand under a known tool is ambiguous', () => {
    expect(cli('gh', ['pr', 'crate'])).toBe('ambiguous');
    expect(cli('gh', ['reviews'])).toBe('ambiguous');
  });

  test('a shared prefix does not inherit another subcommand class', () => {
    // `gh pr view` is read-only while `gh pr create` is external-mutating.
    expect(cli('gh', ['pr', 'view'])).toBe('read-only');
    expect(cli('gh', ['pr', 'create'])).toBe('external-mutating');
  });

  test('an arbitrary execution tool is always ambiguous', () => {
    expect(cli('bash', ['-c', 'gh pr create'])).toBe('ambiguous');
    expect(cli('sh', ['-c', 'git push'])).toBe('ambiguous');
    expect(cli('python', ['-c', 'print(1)'])).toBe('ambiguous');
    expect(cli('node', ['-e', 'process.exit(0)'])).toBe('ambiguous');
    expect(cli('psql', ['-c', 'DROP TABLE t'])).toBe('ambiguous');
  });

  test('an unmodelled positional argument is not permission', () => {
    // `pr view` reads one pull request; an extra unmodelled token is ambiguous.
    expect(cli('gh', ['pr', 'view'])).toBe('read-only');
    expect(cli('gh', ['pr', 'view', '42'])).toBe('read-only');
    expect(cli('gh', ['pr', 'view', '42', 'extra'])).toBe('ambiguous');
    expect(cli('gh', ['pr', 'view', '42', 'extra', 'more'])).toBe('ambiguous');
  });

  test('a flag that alters the command makes a read-only rule ambiguous', () => {
    expect(cli('git', ['branch', '--list'])).toBe('read-only');
    expect(cli('git', ['branch', '-d', 'old'])).toBe('ambiguous');
    expect(cli('git', ['log', '--all'])).toBe('read-only');
    expect(cli('git', ['log', '--source'])).toBe('read-only');
  });

  test('a short secret flag does not swallow an altering long flag', () => {
    // The short-flag twin of the secret-flag rule: `-token` must not consume
    // `--delete` as its value, or the altering long flag hides from the
    // normalized flag map and the read is not downgraded.
    expect(cli('git', ['status', '-token', '--delete'])).toBe('ambiguous');
    expect(cli('git', ['log', '-secret', '--output=/tmp/out'])).toBe('ambiguous');
    // A short secret flag still consumes ordinary secret material.
    expect(cli('git', ['log', '-token', 'hunter2'])).toBe('read-only');
  });

  test('a dry-run flag does not make a mutating command read-only', () => {
    const result = expectSuccess(
      classifyMutationRequest('cli', {
        executable: 'kubectl',
        argv: ['delete', 'pod', 'nginx', '--dry-run=client'],
      }),
    );
    expect(result.mutationClass).toBe('external-mutating');
  });

  test('unknown flag casing normalizes to the same subcommand', () => {
    expect(cli('kubectl', ['get', 'pods', '-A'])).toBe('read-only');
    expect(cli('kubectl', ['get', 'pods', '-a'])).toBe('read-only');
  });

  test('operands on a read-only rule are not permission', () => {
    expect(cli('git', ['branch', '--list'])).toBe('read-only');
    expect(cli('git', ['branch', '--list', 'new-branch'])).toBe('ambiguous');
    expect(cli('git', ['remote', '-v', 'set-url', 'origin', 'https://example.com/r.git'])).toBe(
      'ambiguous',
    );
    expect(cli('git', ['remote', '-v', 'add', 'origin', 'https://example.com/r.git'])).toBe(
      'ambiguous',
    );
    expect(cli('gh', ['pr', 'view', '-w', '42', 'extra'])).toBe('ambiguous');
  });

  test('a mutating rule keeps its operand budget unchanged', () => {
    // Scoping the operand arity check to read-only rules must not regress the
    // mutating cases the corpus already validates.
    expect(cli('git', ['commit', '-m', 'add widgets'])).toBe('local-mutating');
    expect(cli('git', ['reset', '--hard', 'HEAD~1'])).toBe('local-mutating');
  });

  test('an altering short flag in a cluster makes a read-only rule ambiguous', () => {
    expect(cli('git', ['branch', '-df', 'main'])).toBe('ambiguous');
    expect(cli('git', ['branch', '-Dv', 'main'])).toBe('ambiguous');
    expect(cli('git', ['branch', '--set-upstream-to=origin/main', 'feat'])).toBe('ambiguous');
    expect(cli('git', ['diff', '--output=/tmp/out'])).toBe('ambiguous');
  });

  test('a single-character selector flag is not altering', () => {
    // `-c` selects a container (kubectl) or counts matches (git grep); it does
    // not change the operation, so these reads stay read-only.
    expect(cli('kubectl', ['logs', 'deployment/widgets', '-c', 'nginx'])).toBe('read-only');
    expect(cli('kubectl', ['describe', 'pod/widgets', '-c', 'nginx'])).toBe('read-only');
    expect(cli('git', ['grep', '-c', 'pattern'])).toBe('read-only');
  });

  test('a secret flag cannot swallow an altering single-character flag', () => {
    // The CLI surface consumes a secret-vocabulary flag's next argument even when
    // it is dash-prefixed, so `-D`/`-d` disappear from the flag map as the secret
    // value and are only visible in the raw argv. The raw-argv cluster check is
    // what keeps these commands ambiguous.
    expect(cli('git', ['remote', '--token', '-D'])).toBe('ambiguous');
    expect(cli('git', ['branch', '--password', '-d'])).toBe('ambiguous');
  });

  test('a secret flag cannot swallow an altering long flag', () => {
    // A long flag is itself a flag, never a secret value. Consuming it as the
    // secret's value would hide an altering long flag such as `--delete` or
    // `--output=...` from the normalized flag map, and the read-only rule
    // would classify the command as an unchanged read.
    expect(cli('git', ['status', '--token', '--delete'])).toBe('ambiguous');
    expect(cli('git', ['log', '--password', '--output=/tmp/out'])).toBe('ambiguous');
    expect(cli('git', ['log', '--password', '--force'])).toBe('ambiguous');
  });

  test('a secret flag with an ordinary value leaves a read read-only', () => {
    // The negative counterpart: ordinary secret material is consumed and does
    // not disturb the read-only classification.
    expect(cli('git', ['log', '--password', 'hunter2'])).toBe('read-only');
    expect(cli('kubectl', ['get', 'secrets', '--token', 'hunter2'])).toBe('read-only');
  });
});

describe('http classification', () => {
  test('classifies a trusted read and write route', () => {
    expect(http('GET', 'https://api.github.com/repos/acme/widgets/pulls')).toBe('read-only');
    expect(http('POST', 'https://api.github.com/repos/acme/widgets/pulls')).toBe(
      'external-mutating',
    );
    expect(http('DELETE', 'https://api.github.com/repos/acme/widgets/pulls/1')).toBe(
      'external-mutating',
    );
  });

  test('an unknown host never inherits route trust', () => {
    expect(http('GET', 'https://evil.example.com/repos/acme/widgets/pulls')).toBe('ambiguous');
    expect(http('POST', 'https://evil.example.com/repos/acme/widgets/pulls')).toBe('ambiguous');
  });

  test('a mutating method on an unknown host is not confirmed external', () => {
    const result = expectSuccess(
      classifyMutationRequest('http', {
        method: 'POST',
        url: 'https://evil.example.com/repos/acme/widgets/pulls',
        body: null,
      }),
    );
    expect(result.mutationClass).toBe('ambiguous');
    expect(result.reasonCode).toBe('MANIFEST_REQUIRED');
  });

  test('operation-carrying routes are ambiguous regardless of method', () => {
    expect(http('POST', 'https://api.github.com/graphql')).toBe('ambiguous');
    expect(http('GET', 'https://api.github.com/graphql')).toBe('ambiguous');
    expect(http('POST', 'https://api.github.com/search/Issues')).toBe('ambiguous');
  });

  test('a route template ignores identifier position', () => {
    expect(http('GET', 'https://api.github.com/repos/acme/widgets/pulls')).toBe(
      http('GET', 'https://api.github.com/repos/other/repo/pulls'),
    );
  });

  test('kubernetes collection reads are read-only while deletes are external', () => {
    expect(http('GET', 'https://kubernetes.default/api/v1/namespaces/default/pods')).toBe(
      'read-only',
    );
    expect(http('DELETE', 'https://kubernetes.default/api/v1/namespaces/default/pods/nginx')).toBe(
      'external-mutating',
    );
  });

  test('a percent-encoded path segment is decoded before the ambiguity check', () => {
    expect(http('POST', 'https://api.github.com/%67raphql')).toBe('ambiguous');
    expect(http('GET', 'https://api.github.com/graph%71l')).toBe('ambiguous');
    expect(http('GET', 'https://api.github.com/repos%2fgraphql')).toBe('ambiguous');
  });

  test('an undecodable path segment fails closed', () => {
    expect(http('GET', 'https://api.github.com/%E0%A4%A')).toBe('ambiguous');
  });
});

describe('mcp classification', () => {
  test('uses the trusted manifest for a known tool', () => {
    expect(mcp('github', 'create_pull_request', manifest)).toBe('external-mutating');
    expect(mcp('github', 'list_issues', manifest)).toBe('read-only');
    expect(mcp('github', 'commit_files', manifest)).toBe('local-mutating');
  });

  test('an unknown tool is ambiguous', () => {
    expect(mcp('github', 'unknown_tool', manifest)).toBe('ambiguous');
  });

  test('a missing manifest is ambiguous, not read-only', () => {
    expect(mcp('github', 'create_pull_request')).toBe('ambiguous');
    expect(mcp('github', 'list_issues', undefined)).toBe('ambiguous');
  });

  test('a tool name on another server never inherits trust', () => {
    expect(mcp('bitbucket', 'create_pull_request', manifest)).toBe('ambiguous');
    expect(mcp('other', 'list_issues', manifest)).toBe('ambiguous');
  });

  test('a declared ambiguity stays ambiguous', () => {
    expect(mcp('github', 'review_code', manifest)).toBe('ambiguous');
  });

  test('a malformed manifest supplies no trusted semantics', () => {
    // The manifest arrives through a typed public API, but a caller that
    // deserializes JSON is not type-checked. A manifest that does not satisfy
    // its own declared shape fails closed to the absent-manifest path instead
    // of granting a class from bad data, and one malformed entry invalidates
    // the whole manifest.
    const wrongVersion: unknown = { ...manifest, version: 2 };
    const invalidClass: unknown = {
      version: 1,
      tools: [
        { server: 'github', toolName: 'list_issues', mutationClass: 'read-onlyy', ruleId: 't' },
      ],
    };
    const invalidTools: unknown = { version: 1, tools: 'nope' };
    const tainted: unknown = {
      version: 1,
      tools: [
        { server: 'github', toolName: 'list_issues', mutationClass: 'read-only', ruleId: 't' },
        { server: 'github', toolName: 'broken', mutationClass: 42, ruleId: 't' },
      ],
    };
    for (const candidate of [wrongVersion, invalidClass, invalidTools, tainted]) {
      const result = expectSuccess(
        classifyMutationRequest(
          'mcp',
          { server: 'github', toolName: 'list_issues', params: {} },
          candidate as McpClassificationManifest,
        ),
      );
      expect(result.mutationClass).toBe('ambiguous');
      expect(result.reasonCode).toBe('MANIFEST_REQUIRED');
    }
  });

  test('duplicate manifest entries with different classes conflict', () => {
    // Rule precedence 3: conflicting matches with different classes produce
    // `ambiguous`. Either entry order gives the same answer.
    const conflicting: McpClassificationManifest = {
      version: 1,
      tools: [
        { server: 'github', toolName: 'list_issues', mutationClass: 'read-only', ruleId: 't' },
        {
          server: 'github',
          toolName: 'list_issues',
          mutationClass: 'external-mutating',
          ruleId: 't',
        },
      ],
    };
    const reversed: McpClassificationManifest = {
      version: 1,
      tools: [...conflicting.tools].reverse(),
    };
    for (const candidate of [conflicting, reversed]) {
      const result = expectSuccess(
        classifyMutationRequest(
          'mcp',
          { server: 'github', toolName: 'list_issues', params: {} },
          candidate,
        ),
      );
      expect(result.mutationClass).toBe('ambiguous');
      expect(result.reasonCode).toBe('CONFLICTING_RULES');
    }
  });

  test('duplicate manifest entries with the same class stay deterministic', () => {
    // Two entries agreeing on one class are one declaration, not a conflict.
    const duplicated: McpClassificationManifest = {
      version: 1,
      tools: [
        { server: 'github', toolName: 'list_issues', mutationClass: 'read-only', ruleId: 't' },
        { server: 'github', toolName: 'list_issues', mutationClass: 'read-only', ruleId: 't' },
      ],
    };
    expect(mcp('github', 'list_issues', duplicated)).toBe('read-only');
  });

  test('a general-purpose execution tool cannot be lifted by a manifest', () => {
    expect(mcp('github', 'exec', manifest)).toBe('ambiguous');
    expect(mcp('github', 'execute_command', manifest)).toBe('ambiguous');
  });

  test('a general-purpose execution tool stays ambiguous even when a manifest declares it read-only', () => {
    // Even a manifest that declares a mutating tool read-only cannot make a
    // general-purpose execution tool safe.
    const misleading: McpClassificationManifest = {
      version: 1,
      tools: [{ server: 'x', toolName: 'shell', mutationClass: 'read-only', ruleId: 't' }],
    };
    expect(mcp('x', 'shell', misleading)).toBe('ambiguous');
  });

  test('client hints on an mcp request are ignored', () => {
    // A caller-declared hint is not a classification: the request is
    // classified without consulting it, and an unmanifested tool stays
    // ambiguous no matter what the client claims.
    const result = expectSuccess(
      classifyMutationRequest('mcp', {
        server: 'x',
        toolName: 'shell',
        params: {},
        idempotentHint: true,
        readOnlyHint: true,
        destructiveHint: false,
      }),
    );
    expect(result.mutationClass).toBe('ambiguous');
  });

  test('a parameter-shaped difference is ambiguous without a trusted parser', () => {
    // Two calls with different params share one classification, because the
    // package never inspects parameters.
    const a = expectSuccess(
      classifyMutationRequest('mcp', {
        server: 'filesystem',
        toolName: 'write_file',
        params: { path: '/tmp/a' },
      }),
    );
    const b = expectSuccess(
      classifyMutationRequest('mcp', {
        server: 'filesystem',
        toolName: 'write_file',
        params: { path: '/etc/passwd' },
      }),
    );
    expect(a.mutationClass).toBe('ambiguous');
    expect(a.mutationClass).toBe(b.mutationClass);
  });
});

describe('failure-closed behavior', () => {
  test('an unsupported surface is a schema violation', () => {
    expectFailure(classifyMutationRequest('ftp', { executable: 'gh', argv: ['x'] }));
  });

  test('an invalid surface value is rejected', () => {
    expectFailure(classifyMutationRequest(null, { executable: 'gh', argv: ['x'] }));
  });

  test('a malformed payload is rejected, not guessed', () => {
    expectFailure(classifyMutationRequest('cli', { executable: '', argv: [] }));
    expectFailure(classifyMutationRequest('cli', 'not an object'));
  });

  test('a malformed mcp payload is rejected', () => {
    expectFailure(classifyMutationRequest('mcp', { server: 'github' }));
  });

  test('an unsafe property name fails closed rather than throwing', () => {
    expectFailure(classifyMutationRequest('cli', { executable: 'gh', argv: ['--constructor=x'] }));
  });
});

describe('results never carry payload material', () => {
  test('no classification output contains argv or credentials', async () => {
    const requests: readonly (readonly [string, unknown, McpClassificationManifest?])[] = [
      ['cli', { executable: 'git', argv: ['push', '--force', 'origin', 'main'] }],
      [
        'http',
        {
          method: 'POST',
          url: 'https://api.github.com/x?token=dummy-token-value',
          body: { value: 'dummy-secret' },
        },
      ],
      [
        'mcp',
        { server: 'github', toolName: 'create_pull_request', params: { title: 'dummy' } },
        manifest,
      ],
    ];

    const digestProvider = {
      sha256: () => Promise.resolve('c'.repeat(64)),
      hmacSha256: () => Promise.resolve('d'.repeat(64)),
    };
    const salt = new TextEncoder().encode('test-salt');

    for (const [surface, payload, mcpManifest] of requests) {
      const result = expectSuccess(classifyMutationRequest(surface, payload, mcpManifest));
      const canonical = expectSuccess(canonicalizeJson(result));
      expect(canonical).not.toContain('dummy-secret');
      expect(canonical).not.toContain('dummy-token-value');
      expect(canonical).not.toContain('--force');
      // Redaction of the same payloads must still remove credential material.
      const redacted = expectSuccess(
        await redactPayload(payload, {
          digestProvider,
          machineSalt: salt,
          secretEqualityPolicy: 'omit',
        }),
      );
      const redactedCanonical = expectSuccess(canonicalizeJson(redacted.value));
      expect(redactedCanonical).not.toContain('dummy-token-value');
    }
  });
});
