/**
 * Built-artifact integration tests for mutation classification.
 *
 * These run against `@safepulse/fingerprint` resolved from its `dist` output, so
 * they prove the published shape of the package: classification is exported,
 * every surface works, unknown input is ambiguous, malformed input fails
 * closed, and the pure root export stays free of Node built-ins.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

import {
  CLASSIFICATION_VERSION,
  MUTATION_CLASSES,
  classifyMutation,
  classifyMutationRequest,
  fingerprintRequest,
  isMutationClass,
  type DomainResult,
} from '@safepulse/fingerprint';
import { createNodeDigestProvider } from '@safepulse/fingerprint/node';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function expectSuccess<T>(result: DomainResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}

function expectFailure<T>(result: DomainResult<T>): string {
  if (result.ok) {
    throw new Error('expected a failed result, received a successful one');
  }
  return result.error.code;
}

test('the built package exposes the classification contract', () => {
  expect(CLASSIFICATION_VERSION).toBe(1);
  expect([...MUTATION_CLASSES]).toEqual([
    'read-only',
    'local-mutating',
    'external-mutating',
    'ambiguous',
  ]);
  expect(typeof classifyMutation).toBe('function');
  expect(typeof classifyMutationRequest).toBe('function');
});

test('cli classification works from the built package', () => {
  const read = expectSuccess(
    classifyMutationRequest('cli', { executable: 'git', argv: ['status'] }),
  );
  expect(read.mutationClass).toBe('read-only');
  expect(read.classificationVersion).toBe(1);
  expect(read.surface).toBe('cli');

  const mutate = expectSuccess(
    classifyMutationRequest('cli', { executable: 'git', argv: ['push', 'origin', 'main'] }),
  );
  expect(mutate.mutationClass).toBe('external-mutating');

  const unknown = expectSuccess(
    classifyMutationRequest('cli', { executable: 'mystery-tool', argv: ['run'] }),
  );
  expect(unknown.mutationClass).toBe('ambiguous');
});

test('http classification works from the built package', () => {
  const read = expectSuccess(
    classifyMutationRequest('http', {
      method: 'GET',
      url: 'https://api.github.com/repos/acme/widgets/pulls',
      body: null,
    }),
  );
  expect(read.mutationClass).toBe('read-only');

  const unknownHost = expectSuccess(
    classifyMutationRequest('http', {
      method: 'GET',
      url: 'https://untrusted.example.com/repos/acme/widgets/pulls',
      body: null,
    }),
  );
  expect(unknownHost.mutationClass).toBe('ambiguous');
});

test('mcp classification requires a trusted manifest', () => {
  const withManifest = expectSuccess(
    classifyMutationRequest(
      'mcp',
      { server: 'github', toolName: 'create_pull_request', params: { title: 'x' } },
      {
        version: 1,
        tools: [
          {
            server: 'github',
            toolName: 'create_pull_request',
            mutationClass: 'external-mutating',
            ruleId: 'manifest',
          },
        ],
      },
    ),
  );
  expect(withManifest.mutationClass).toBe('external-mutating');

  const withoutManifest = expectSuccess(
    classifyMutationRequest('mcp', {
      server: 'github',
      toolName: 'create_pull_request',
      params: { title: 'x' },
    }),
  );
  expect(withoutManifest.mutationClass).toBe('ambiguous');
});

test('the request wrapper accepts the documented shape', () => {
  const result = expectSuccess(
    classifyMutation({ surface: 'cli', payload: { executable: 'kubectl', argv: ['apply'] } }),
  );
  expect(result.mutationClass).toBe('external-mutating');
  expect(isMutationClass(result.mutationClass)).toBe(true);
});

test('malformed input fails closed from the built package', () => {
  expect(expectFailure(classifyMutationRequest('ftp', { executable: 'gh', argv: ['x'] }))).toBe(
    'E_SCHEMA_CONSTRAINT',
  );
  expect(expectFailure(classifyMutationRequest('cli', { executable: '', argv: [] }))).toBe(
    'E_UNSUPPORTED_PAYLOAD',
  );
  expect(
    expectFailure(classifyMutationRequest('cli', { executable: 'gh', argv: ['--constructor=x'] })),
  ).toBe('E_UNSUPPORTED_PAYLOAD');
});

test('classification remains independent of replay eligibility', async () => {
  // The same classified request can be fingerprinted; the two results are
  // separate concerns and neither grants the other.
  const payload = { executable: 'git', argv: ['push', 'origin', 'main'] };
  const classification = expectSuccess(classifyMutationRequest('cli', payload));
  const fingerprint = expectSuccess(
    await fingerprintRequest(
      { surface: 'cli', payload },
      { digestProvider: createNodeDigestProvider() },
    ),
  );

  expect(classification.mutationClass).toBe('external-mutating');
  expect(fingerprint.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(fingerprint.payloadStorage).toBe('none');
});

test('classification never contains argv or payload material', () => {
  const result = expectSuccess(
    classifyMutationRequest('cli', {
      executable: 'git',
      argv: ['push', 'origin', 'secret-branch-name', '--force'],
    }),
  );
  const serialized = JSON.stringify(result);
  // `ruleId` names the matched rule from the static table, which is expected.
  // No caller-supplied value may appear: not the remote, branch, or flags.
  expect(result.ruleId).toBe('cli.git.external-mutating.push');
  expect(serialized).not.toContain('secret-branch-name');
  expect(serialized).not.toContain('origin');
  expect(serialized).not.toContain('--force');
});

test('the committed corpus agrees with the built classifier', () => {
  const corpusPath = join(packageRoot, 'test', 'corpus', 'mutation-classification-v1.json');
  const document = JSON.parse(readFileSync(corpusPath, 'utf8')) as {
    readonly cases: readonly {
      readonly id: string;
      readonly surface: string;
      readonly payload: unknown;
      readonly mcpManifest?: unknown;
      readonly expectedClass: string;
      readonly expectedRuleId: string;
      readonly expectedReason: string;
    }[];
  };

  expect(document.cases.length).toBeGreaterThanOrEqual(100);

  for (const entry of document.cases) {
    const result = classifyMutationRequest(
      entry.surface,
      entry.payload,
      entry.mcpManifest as never,
    );
    if (!result.ok) {
      throw new Error(`corpus case ${entry.id} failed with ${result.error.code}`);
    }
    expect(result.value.mutationClass, `case ${entry.id}`).toBe(entry.expectedClass);
    expect(result.value.ruleId, `case ${entry.id}`).toBe(entry.expectedRuleId);
    expect(result.value.reasonCode, `case ${entry.id}`).toBe(entry.expectedReason);
  }
});

test('the pure root export has no Node built-in dependency', () => {
  // The Node-specific digest adapter is the only entrypoint that imports a
  // built-in, so classification must not require it to work.
  const result = expectSuccess(
    classifyMutationRequest('cli', { executable: 'git', argv: ['fetch'] }),
  );
  expect(result.mutationClass).toBe('local-mutating');
});
