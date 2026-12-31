/**
 * Unit tests for the pure `safepulse-gh` parsing, config, env, and clock
 * helpers. Zero Node built-ins: this file and the module under test never
 * touch the process, the filesystem, or the host clock, so it runs before
 * `pnpm build` on a clean checkout.
 */

import { describe, expect, test } from 'vitest';

import {
  DEFAULT_GH_AGENT_ID,
  DEFAULT_GH_EXEC_TIMEOUT_MS,
  loadGhShimConfigFromEnv,
  monotonicIso,
  parseGhCreateArgv,
  sanitizeChildEnv,
} from './gh-argv.js';

const BASE_ARGS = ['pr', 'create'];
const TARGET_ARGS = ['--repo', 'acme/widgets', '--base', 'main', '--head', 'feat/shim'];
const TEXT_ARGS = ['--title', 'Add shim', '--body', 'Body text'];

function parse(args: readonly string[]) {
  return parseGhCreateArgv(args);
}

describe('parseGhCreateArgv', () => {
  test('accepts canonical long flags and derives the lowercase-repo natural key', () => {
    const result = parse([...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS]);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.repo).toBe('acme/widgets');
    expect(result.value.base).toBe('main');
    expect(result.value.head).toBe('feat/shim');
    expect(result.value.naturalKey).toBe('github:acme/widgets:pr:main:feat/shim');
  });

  test('accepts short flags, equals-form values, and fill flags without title/body', () => {
    const short = parse([
      ...BASE_ARGS,
      '-R',
      'acme/widgets',
      '-B',
      'main',
      '-H',
      'feat/shim',
      '-t',
      'Add shim',
      '-b',
      'Body text',
      '-d',
      '-f',
    ]);
    expect(short.ok).toBe(true);
    if (short.ok) {
      expect(short.value.naturalKey).toBe('github:acme/widgets:pr:main:feat/shim');
    }

    const equalsForm = parse([
      ...BASE_ARGS,
      '--repo=acme/widgets',
      '--base=main',
      '--head=feat/shim',
      '--title=-leading-dash',
      '--body=b',
    ]);
    expect(equalsForm.ok).toBe(true);

    const fillOnly = parse([...BASE_ARGS, ...TARGET_ARGS, '--fill']);
    expect(fillOnly.ok).toBe(true);
    const fillFirst = parse([...BASE_ARGS, ...TARGET_ARGS, '--fill-first']);
    expect(fillFirst.ok).toBe(true);
    const fillVerbose = parse([...BASE_ARGS, ...TARGET_ARGS, '--fill-verbose']);
    expect(fillVerbose.ok).toBe(true);

    const optionalBooleans = parse([
      ...BASE_ARGS,
      ...TARGET_ARGS,
      ...TEXT_ARGS,
      '--draft',
      '--no-maintainer-edit',
    ]);
    expect(optionalBooleans.ok).toBe(true);
  });

  test('accepts a cross-fork head with an owner prefix', () => {
    const result = parse([
      ...BASE_ARGS,
      '--repo',
      'acme/widgets',
      '--base',
      'main',
      '--head',
      'forkuser:feat/branch',
      ...TEXT_ARGS,
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.head).toBe('forkuser:feat/branch');
      expect(result.value.naturalKey).toBe('github:acme/widgets:pr:main:forkuser:feat/branch');
    }
  });

  test('rejects non-pr-create commands', () => {
    for (const args of [
      [],
      ['pr'],
      ['pr', 'list'],
      ['pr', 'merge', '1'],
      ['api', 'graphql'],
      ['-R', 'a/b', 'pr', 'create'],
    ] as const) {
      const result = parse(args);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('unmodelled-command');
      }
    }
  });

  test('rejects dangerous and unmodelled flags', () => {
    const flags = [
      '--help',
      '-h',
      '--dry-run',
      '--web',
      '-w',
      '--editor',
      '-e',
      '--recover',
      '--body-file',
      '-F',
      '--role',
      '--endpoint',
      '--agent-credential',
      '--operator-credential',
      '--__proto__',
      '--constructor',
      '--prototype',
    ] as const;
    for (const flag of flags) {
      const result = parse([...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, flag]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('unsupported-flag');
      }
    }
  });

  test('rejects structural and value ambiguities', () => {
    const cases: { readonly args: readonly string[]; readonly reason: string }[] = [
      { args: [...BASE_ARGS, '--'], reason: 'end-of-options-unsupported' },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, 'extra'],
        reason: 'unexpected-positional',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, '-df'],
        reason: 'unsupported-short-flag',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, '-R=a/b'],
        reason: 'unsupported-short-flag',
      },
      {
        args: [...BASE_ARGS, '--repo', 'a/b', '--repo', 'c/d', ...TEXT_ARGS],
        reason: 'duplicate-flag',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, '-R', 'c/d'],
        reason: 'duplicate-flag',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, '-d', '--draft'],
        reason: 'duplicate-flag',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, ...TEXT_ARGS, '--draft=true'],
        reason: 'unexpected-flag-value',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, '--title', 't', '--body', ''],
        reason: 'missing-flag-value',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, '--title', 't', '--body=   '],
        reason: 'empty-flag-value',
      },
      {
        args: [...BASE_ARGS, ...TARGET_ARGS, '--title', '-bad', '--body', 'b'],
        reason: 'missing-flag-value',
      },
    ];
    for (const { args, reason } of cases) {
      const result = parse(args);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe(reason);
      }
    }
  });

  test('rejects missing target flags and interactive invocations', () => {
    const missingTargets = parse([...BASE_ARGS, ...TEXT_ARGS]);
    expect(missingTargets.ok).toBe(false);
    if (!missingTargets.ok) {
      expect(missingTargets.reason).toBe('missing-target-flags');
    }

    const partialTargets = parse([...BASE_ARGS, '--repo', 'a/b', '--base', 'main', ...TEXT_ARGS]);
    expect(partialTargets.ok).toBe(false);
    if (!partialTargets.ok) {
      expect(partialTargets.reason).toBe('missing-target-flags');
    }

    const interactive = parse([...BASE_ARGS, ...TARGET_ARGS]);
    expect(interactive.ok).toBe(false);
    if (!interactive.ok) {
      expect(interactive.reason).toBe('interactive-command-refused');
    }
  });

  test('rejects invalid repo, base, head, and oversized natural keys', () => {
    const invalidRepos = ['https://github.com/a/b', 'a/b.git', '../b', 'a'];
    for (const repo of invalidRepos) {
      const result = parse([
        ...BASE_ARGS,
        '--repo',
        repo,
        '--base',
        'main',
        '--head',
        'feat',
        ...TEXT_ARGS,
      ]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('invalid-repo');
      }
    }

    // The equals form is required for values that start with `-`, which the
    // space-separated form refuses as missing-flag-value before validation.
    const invalidBases = ['a..b', 'a//b', 'a/', '-branch'];
    for (const base of invalidBases) {
      const result = parse([
        ...BASE_ARGS,
        '--repo',
        'acme/widgets',
        `--base=${base}`,
        '--head',
        'feat/shim',
        ...TEXT_ARGS,
      ]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('invalid-base');
      }
    }

    const invalidHeads = ['fork:', '-branch', 'a..b'];
    for (const head of invalidHeads) {
      const result = parse([
        ...BASE_ARGS,
        '--repo',
        'acme/widgets',
        '--base',
        'main',
        `--head=${head}`,
        ...TEXT_ARGS,
      ]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('invalid-head');
      }
    }

    const oversized = parse([
      ...BASE_ARGS,
      '--repo',
      `${'r'.repeat(60)}/${'q'.repeat(60)}`,
      '--base',
      'b'.repeat(100),
      '--head',
      'h'.repeat(100),
      ...TEXT_ARGS,
    ]);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.reason).toBe('invalid-natural-key');
    }
  });

  test('refusal messages never echo raw values', () => {
    // A synthetic token-like string must never appear in any refusal message.
    const fakeToken = ['ghp', 'a'.repeat(36)].join('_');
    const result = parse([
      ...BASE_ARGS,
      ...TARGET_ARGS,
      '--title',
      `secret ${fakeToken}`,
      '--body',
      'body',
      '--help',
    ]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain(fakeToken);
      expect(result.message).not.toContain('ghp_');
      expect(result.message).not.toContain('secret');
    }
  });
});

describe('loadGhShimConfigFromEnv', () => {
  const required = {
    SAFEPULSE_AGENT_CREDENTIAL: '/tmp/agent-cred',
    SAFEPULSE_REAL_GH: '/usr/bin/gh',
  };

  test('applies defaults and ignores the operator credential', () => {
    const result = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_OPERATOR_CREDENTIAL: '/tmp/operator-cred' },
      { platform: 'win32' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.config.instance).toBe('ledgerd');
    expect(result.config.agentId).toBe(DEFAULT_GH_AGENT_ID);
    expect(result.config.execTimeoutMs).toBe(DEFAULT_GH_EXEC_TIMEOUT_MS);
    expect(result.config.runtimeDir).toBeUndefined();
    expect(result.config.responseTimeoutMs).toBeUndefined();
  });

  test('requires SAFEPULSE_RUNTIME_DIR on POSIX and allows omitting it on Windows', () => {
    const posix = loadGhShimConfigFromEnv(required, { platform: 'linux' });
    expect(posix.ok).toBe(false);
    if (!posix.ok) {
      expect(posix.field).toBe('runtimeDir');
    }

    const withRuntimeDir = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_RUNTIME_DIR: '/tmp/runtime' },
      { platform: 'linux' },
    );
    expect(withRuntimeDir.ok).toBe(true);
    if (withRuntimeDir.ok) {
      expect(withRuntimeDir.config.runtimeDir).toBe('/tmp/runtime');
    }

    const windows = loadGhShimConfigFromEnv(required, { platform: 'win32' });
    expect(windows.ok).toBe(true);
  });

  test('rejects empty strings for instance and runtime dir', () => {
    const emptyInstance = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_INSTANCE: '' },
      { platform: 'win32' },
    );
    expect(emptyInstance.ok).toBe(false);
    if (!emptyInstance.ok) {
      expect(emptyInstance.field).toBe('instance');
    }

    const emptyRuntime = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_RUNTIME_DIR: '' },
      { platform: 'linux' },
    );
    expect(emptyRuntime.ok).toBe(false);
    if (!emptyRuntime.ok) {
      expect(emptyRuntime.field).toBe('runtimeDir');
    }
  });

  test('rejects missing required variables', () => {
    const missingCredential = loadGhShimConfigFromEnv(
      { SAFEPULSE_REAL_GH: '/usr/bin/gh' },
      { platform: 'win32' },
    );
    expect(missingCredential.ok).toBe(false);
    if (!missingCredential.ok) {
      expect(missingCredential.field).toBe('agentCredential');
    }

    const missingRealGh = loadGhShimConfigFromEnv(
      { SAFEPULSE_AGENT_CREDENTIAL: '/tmp/agent-cred' },
      { platform: 'win32' },
    );
    expect(missingRealGh.ok).toBe(false);
    if (!missingRealGh.ok) {
      expect(missingRealGh.field).toBe('realGhPath');
    }
  });

  test('validates the agent id and timeout integers', () => {
    const badAgentId = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_AGENT_ID: 'short' },
      { platform: 'win32' },
    );
    expect(badAgentId.ok).toBe(false);
    if (!badAgentId.ok) {
      expect(badAgentId.field).toBe('agentId');
    }

    const goodAgentId = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_AGENT_ID: 'agent-gh-test' },
      { platform: 'win32' },
    );
    expect(goodAgentId.ok).toBe(true);
    if (goodAgentId.ok) {
      expect(goodAgentId.config.agentId).toBe('agent-gh-test');
    }

    for (const field of ['SAFEPULSE_RESPONSE_TIMEOUT_MS', 'SAFEPULSE_EXEC_TIMEOUT_MS'] as const) {
      for (const bad of ['abc', '0', '-1', '1.5', '999999999999999999999999']) {
        const result = loadGhShimConfigFromEnv(
          { ...required, [field]: bad },
          { platform: 'win32' },
        );
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.message).toContain('positive integer');
        }
      }
    }

    const goodTimeouts = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_RESPONSE_TIMEOUT_MS: '5000', SAFEPULSE_EXEC_TIMEOUT_MS: '9000' },
      { platform: 'win32' },
    );
    expect(goodTimeouts.ok).toBe(true);
    if (goodTimeouts.ok) {
      expect(goodTimeouts.config.responseTimeoutMs).toBe(5000);
      expect(goodTimeouts.config.execTimeoutMs).toBe(9000);
    }
  });

  test('accepts a non-empty read token and rejects an empty one without falling back to GH_TOKEN', () => {
    const withToken = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_GITHUB_READ_TOKEN: 'read-token-value', GH_TOKEN: 'fallback-token' },
      { platform: 'win32' },
    );
    expect(withToken.ok).toBe(true);
    if (withToken.ok) {
      expect(withToken.config.githubReadToken).toBe('read-token-value');
    }

    const emptyToken = loadGhShimConfigFromEnv(
      { ...required, SAFEPULSE_GITHUB_READ_TOKEN: '', GH_TOKEN: 'fallback-token' },
      { platform: 'win32' },
    );
    expect(emptyToken.ok).toBe(false);
    if (!emptyToken.ok) {
      expect(emptyToken.field).toBe('githubReadToken');
    }

    const withoutToken = loadGhShimConfigFromEnv(
      { ...required, GH_TOKEN: 'fallback-token' },
      { platform: 'win32' },
    );
    expect(withoutToken.ok).toBe(true);
    if (withoutToken.ok) {
      expect(withoutToken.config.githubReadToken).toBeUndefined();
    }
  });
});

describe('sanitizeChildEnv', () => {
  test('drops every SAFEPULSE_* variable and undefined entries, preserving the rest', () => {
    const cleaned = sanitizeChildEnv({
      SAFEPULSE_AGENT_CREDENTIAL: '/tmp/agent-cred',
      SAFEPULSE_INSTANCE: 'ledgerd',
      safepulse_real_gh: '/usr/bin/gh',
      SAFEPULSE_RESPONSE_TIMEOUT_MS: '5000',
      SAFEPULSE_GITHUB_READ_TOKEN: 'read-token-value',
      GH_TOKEN: 'gh-token-value',
      GITHUB_TOKEN: 'github-token-value',
      PATH: '/usr/bin',
      MISSING: undefined,
    });

    expect(cleaned).toEqual({
      GH_TOKEN: 'gh-token-value',
      GITHUB_TOKEN: 'github-token-value',
      PATH: '/usr/bin',
    });
    for (const key of Object.keys(cleaned)) {
      expect(key.toUpperCase().startsWith('SAFEPULSE_')).toBe(false);
    }
  });
});

describe('monotonicIso', () => {
  test('advances forward normally', () => {
    expect(monotonicIso(1000)).toBe('1970-01-01T00:00:01.000Z');
    expect(monotonicIso(2000, '1970-01-01T00:00:01.000Z')).toBe('1970-01-01T00:00:02.000Z');
  });

  test('clamps to the previous timestamp when the clock steps backward', () => {
    expect(monotonicIso(500, '1970-01-01T00:00:03.000Z')).toBe('1970-01-01T00:00:03.000Z');
    expect(monotonicIso(500, 'not-a-timestamp')).toBe('1970-01-01T00:00:00.500Z');
  });
});
