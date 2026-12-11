/**
 * Built-package integration tests for fingerprint payload schema mapping.
 */

import { expect, test } from 'vitest';

import {
  fingerprintRequest,
  isSha256Digest,
  type FingerprintSuccess,
  type DomainResult,
} from '@safepulse/fingerprint';
import { createNodeDigestProvider } from '@safepulse/fingerprint/node';
import { IntentPayloadSchema } from '@safepulse/schema';

test('successful fingerprints satisfy the intent payload contract', async () => {
  const result: DomainResult<FingerprintSuccess> = await fingerprintRequest(
    {
      surface: 'mcp',
      payload: {
        server: 'github',
        toolName: 'create_pull_request',
        params: { owner: 'acme', repository: 'widgets', password: 'schema-secret' },
      },
    },
    {
      digestProvider: createNodeDigestProvider(),
      machineSalt: new TextEncoder().encode('integration-salt'),
    },
  );

  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }

  const payload = {
    storage: result.value.payloadStorage,
    sha256: result.value.payloadSha256,
    redactionPolicyVersion: result.value.redactionPolicyVersion,
  };
  const parsed = IntentPayloadSchema.safeParse(payload);

  expect(parsed.success).toBe(true);
  expect(isSha256Digest(result.value.payloadSha256)).toBe(true);
  expect(result.value.payloadStorage).toBe('redacted');
  expect(result.value.redactions).toEqual([
    { path: ['params', 'password'], category: 'password', equality: true },
  ]);
});
