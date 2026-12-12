/**
 * End-to-end fingerprint conformance tests for CLI, MCP, and HTTP payloads.
 */

import { describe, expect, test } from 'vitest';

import { MAX_CANONICAL_BYTES } from './constants.js';
import { createNodeDigestProvider } from './node-digest.js';
import { fingerprintRequest } from './payload.js';
import { expectFailure, expectFailureCode, expectSuccess } from '../test/results.js';

const digestProvider = createNodeDigestProvider();
const machineSalt = new TextEncoder().encode('unit-test-machine-salt-not-used-in-production');

describe('mcp requests', () => {
  test('fingerprints non-secret params and maps to a schema-compatible digest', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'mcp',
          payload: {
            server: 'github',
            toolName: 'create_pull_request',
            params: { owner: 'acme', repository: 'widgets' },
          },
        },
        { digestProvider },
      ),
    );

    expect(result.schemaVersion).toBe(1);
    expect(result.canonicalizationVersion).toBe(1);
    expect(result.redactionPolicyVersion).toBe(1);
    expect(result.payloadStorage).toBe('none');
    expect(result.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.redactions).toEqual([]);

    const canonical = JSON.stringify({
      params: { owner: 'acme', repository: 'widgets' },
      server: 'github',
      toolName: 'create_pull_request',
    });
    expect(result.payloadSha256).toBe(
      await digestProvider.sha256(new TextEncoder().encode(canonical)),
    );
  });

  test('redacts secret params before hashing', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'mcp',
          payload: {
            server: 'github',
            toolName: 'create_pull_request',
            params: { owner: 'acme', password: 'mcp-secret' },
          },
        },
        { digestProvider, machineSalt },
      ),
    );

    expect(result.payloadStorage).toBe('redacted');
    expect(result.redactions).toEqual([
      { path: ['params', 'password'], category: 'password', equality: true },
    ]);
  });
});

describe('cli requests', () => {
  test('normalizes argv and flags without preserving raw argv', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'cli',
          adapter: 'github',
          operation: 'create-pull-request',
          payload: {
            executable: 'C:\\tools\\gh.exe',
            argv: ['pr', 'create', '--title', 'Fix auth', '--body', 'Fixes login'],
          },
        },
        { digestProvider },
      ),
    );

    expect(result.payloadStorage).toBe('none');
    expect(result.adapter).toBe('github');
    expect(result.operation).toBe('create-pull-request');
    expect(result.redactions).toEqual([]);
  });

  test('redacts secret CLI flag values', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'cli',
          payload: {
            executable: '/usr/bin/psql',
            argv: ['--password', 'database-secret', '-c', 'SELECT 1'],
          },
        },
        { digestProvider, machineSalt },
      ),
    );

    expect(result.payloadStorage).toBe('redacted');
    expect(result.redactions).toEqual([
      { path: ['flags', 'password'], category: 'password', equality: true },
    ]);
  });

  test('fails closed when secret CLI input lacks a salt', async () => {
    expectFailureCode(
      await fingerprintRequest(
        {
          surface: 'cli',
          payload: {
            executable: 'psql',
            argv: ['--password', 'database-secret'],
          },
        },
        { digestProvider },
      ),
      'E_REDACTION_SALT_REQUIRED',
    );
  });
});

describe('http requests', () => {
  test('normalizes method, URL, and safe query parameters', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'http',
          payload: {
            method: 'post',
            url: 'https://api.example.com/v1/refunds?charge=charge-1&amount=1250',
            body: { reason: 'requested_by_customer' },
          },
        },
        { digestProvider },
      ),
    );

    expect(result.payloadStorage).toBe('none');
    const canonical = JSON.stringify({
      body: { reason: 'requested_by_customer' },
      host: 'api.example.com',
      includesHeaders: false,
      method: 'POST',
      path: '/v1/refunds',
      query: { amount: '1250', charge: 'charge-1' },
      scheme: 'https',
      userinfo: null,
    });
    expect(result.payloadSha256).toBe(
      await digestProvider.sha256(new TextEncoder().encode(canonical)),
    );
  });

  test('redacts URL userinfo passwords', async () => {
    const result = expectSuccess(
      await fingerprintRequest(
        {
          surface: 'http',
          payload: {
            method: 'POST',
            url: 'https://user:url-secret@api.example.com/v1/refunds',
            body: { charge: 'charge-1' },
          },
        },
        { digestProvider, machineSalt },
      ),
    );

    expect(result.payloadStorage).toBe('redacted');
    expect(result.redactions).toEqual([
      { path: ['userinfo', 'password'], category: 'password', equality: true },
    ]);
  });
});

describe('failure-closed fingerprints', () => {
  test('rejects unsupported surface payloads', async () => {
    expectFailureCode(
      await fingerprintRequest(
        { surface: 'mcp', payload: { server: 'github' } },
        { digestProvider },
      ),
      'E_UNSUPPORTED_PAYLOAD',
    );
  });

  test('rejects payloads above the canonical byte limit', async () => {
    expectFailureCode(
      await fingerprintRequest(
        {
          surface: 'mcp',
          payload: {
            server: 'github',
            toolName: 'large_tool',
            params: { value: 'a'.repeat(MAX_CANONICAL_BYTES + 1) },
          },
        },
        { digestProvider },
      ),
      'E_PAYLOAD_TOO_LARGE',
    );
  });

  test('rejects invalid adapter and operation metadata', async () => {
    expectFailureCode(
      await fingerprintRequest(
        {
          surface: 'mcp',
          adapter: 'a'.repeat(65),
          payload: { server: 'github', toolName: 'tool', params: {} },
        },
        { digestProvider },
      ),
      'E_SCHEMA_CONSTRAINT',
    );
  });

  test('does not silently downgrade an unknown secret-equality policy', async () => {
    expectFailureCode(
      await fingerprintRequest(
        {
          surface: 'mcp',
          payload: { server: 'github', toolName: 'tool', params: {} },
        },
        {
          digestProvider,
          secretEqualityPolicy: 'unsafe' as unknown as 'hmac',
        },
      ),
      'E_SCHEMA_CONSTRAINT',
    );
  });
});

describe('digest provider failures', () => {
  test('converts a throwing digest provider into a bounded error', async () => {
    const result = await fingerprintRequest(
      {
        surface: 'mcp',
        payload: { server: 'github', toolName: 'tool', params: { owner: 'acme' } },
      },
      {
        digestProvider: {
          ...digestProvider,
          sha256: () => Promise.reject(new Error('digest provider exploded')),
        },
      },
    );

    const error = expectFailure(result);
    expect(error.code).toBe('E_SCHEMA_CONSTRAINT');
    expect(error.message).not.toContain('digest provider exploded');
  });

  test('rejects a provider that returns a non-digest payload hash', async () => {
    expectFailureCode(
      await fingerprintRequest(
        {
          surface: 'mcp',
          payload: { server: 'github', toolName: 'tool', params: { owner: 'acme' } },
        },
        {
          digestProvider: { ...digestProvider, sha256: () => Promise.resolve('not-a-digest') },
        },
      ),
      'E_SCHEMA_CONSTRAINT',
    );
  });
});
