/**
 * Built-artifact integration checks.
 *
 * These run against `@safepulse/schema` as resolved from its `dist` output, so
 * they prove the published shape of the package: the ESM entrypoint loads, the
 * contract documents it generates match the committed artifacts, and one
 * successful and one rejected operation each behave as documented.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

import * as schema from '@safepulse/schema';
import type { DomainResult, SchemaError } from '@safepulse/schema';

function expectSuccess<T>(result: DomainResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(`expected a successful result, received ${result.error.code}`);
}

function expectFailure<T>(result: DomainResult<T>): SchemaError {
  if (result.ok) {
    throw new Error('expected a failed result, received a successful one');
  }
  return result.error;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function committedContract(fileName: string): string {
  return readFileSync(join(packageRoot, 'contracts', fileName), 'utf8');
}

test('the built package exposes the contract surface', () => {
  for (const name of [
    'INTENT_SCHEMA_VERSION',
    'INTENT_STATES',
    'LEGAL_TRANSITIONS',
    'TERMINAL_INTENT_STATES',
    'SCHEMA_ERROR_CODES',
    'AGENT_ACTIONS',
    'INCONCLUSIVE_REASONS',
    'SCHEMA_LIMITS',
    'CONTRACT_DOCUMENTS',
    'parseIntentRecord',
    'scanForForbiddenFields',
    'isIntentState',
    'isTransitionLegal',
    'legalTransitionsFrom',
    'markDispatched',
    'markFailedSafe',
    'markUnknownOutcome',
    'cancelInFlight',
    'recoverFromCrash',
    'recordInconclusiveProbe',
    'escalateInconclusiveProbe',
    'reconcileCommit',
    'reconcileAbsent',
    'applyTargetEvidence',
    'requestHumanResolution',
    'resolveHuman',
    'evaluateDispatchEligibility',
    'evaluateIntentCollision',
    'evaluatePartialTargetOutcome',
    'deriveIntentStateFromTargets',
    'validateRetryAuthorization',
    'isRetryAuthorizedFor',
    'buildSupersedingIntent',
    'createSchemaError',
    'createValidationError',
    'serializeSchemaError',
    'parseSchemaError',
    'ok',
    'failure',
    'okVoid',
    'buildIntentV1JsonSchema',
    'buildTransitionV1JsonSchema',
    'serializeContractDocument',
  ]) {
    expect(schema, `missing export ${name}`).toHaveProperty(name);
  }
});

test('the built package reports contract version 1', () => {
  expect(schema.INTENT_SCHEMA_VERSION).toBe(1);
});

test('the built package exposes no generic outcome-setting transition API', () => {
  expect(schema).not.toHaveProperty('applyTransition');
});

test('a successful operation validates a lawful record and advances the state', () => {
  const record = {
    version: 1,
    intentId: 'intent-2026-01-05-0001',
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-coding-01', identityKind: 'agent', displayName: 'coding agent' },
    payload: {
      storage: 'redacted',
      sha256: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
      redactionPolicyVersion: 1,
    },
    targets: [
      {
        targetId: 'target-pr-0001',
        naturalKey: 'github:acme/widgets:pull-request',
        targetState: 'INTENT_PREPARED',
        payloadSha256: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
        anchorRef: 'anchor-preflight-0001',
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: '2026-01-05T09:00:00Z',
    updatedAt: '2026-01-05T09:00:00Z',
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };

  const parsed = expectSuccess(schema.parseIntentRecord(record));

  expect(schema.isIntentState('UNKNOWN_OUTCOME')).toBe(true);
  expect(schema.isTransitionLegal('INTENT_PREPARED', 'DISPATCHED')).toBe(true);
  expect(schema.isTransitionLegal('COMMITTED', 'DISPATCHED')).toBe(false);
  expect(schema.isTransitionLegal('UNKNOWN_OUTCOME', 'COMMITTED')).toBe(false);

  const dispatched = expectSuccess(
    schema.markDispatched(parsed, { dispatchedAt: '2026-01-05T09:00:05Z' }),
  );
  expect(dispatched.state).toBe('DISPATCHED');
  expect(dispatched.dispatch?.dispatchedAt).toBe('2026-01-05T09:00:05Z');

  const unknown = expectSuccess(
    schema.markUnknownOutcome(dispatched, {
      occurredAt: '2026-01-05T09:00:30Z',
      cause: 'COMMAND_FAILED_NONZERO',
      detail: null,
    }),
  );
  expect(unknown.state).toBe('UNKNOWN_OUTCOME');
  expect(unknown.state).not.toBe('RECONCILED_ABSENT');
});

test('a rejected operation reports a stable error with no payload', () => {
  const parsed = schema.parseIntentRecord({
    version: 1,
    intentId: 'intent-2026-01-05-0002',
    operation: 'push-git-refs',
    surface: 'cli',
    adapter: 'git',
    agent: { identityId: 'agent-coding-02', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: '0'.repeat(64) },
    targets: [
      {
        targetId: 'target-ref-0001',
        naturalKey: 'git:github.com:acme/widgets:refs/heads/main',
        targetState: 'UNKNOWN_OUTCOME',
        payloadSha256: null,
        anchorRef: 'anchor-preflight-0001',
        evidenceRefs: [],
      },
    ],
    state: 'UNKNOWN_OUTCOME',
    stateReason: { code: 'CRASH_INTERRUPTED', detail: null },
    createdAt: '2026-01-05T09:00:00Z',
    updatedAt: '2026-01-05T09:00:30Z',
    dispatch: { dispatchedAt: '2026-01-05T09:00:05Z', adapter: 'git', surface: 'cli' },
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  });
  const unknownRecord = expectSuccess(parsed);

  const error = expectFailure(
    schema.markDispatched(unknownRecord, {
      dispatchedAt: '2026-01-05T09:01:00Z',
    }),
  );
  expect(error.code).toBe('E_INVALID_STATE_TRANSITION');
  expect(error.details['fromState']).toBe('UNKNOWN_OUTCOME');
  expect(error.details['toState']).toBe('DISPATCHED');

  const serialized = schema.serializeSchemaError(error);
  expect(serialized).not.toContain('at ');
  expect(serialized).not.toContain('sha256');
  expect(serialized).not.toContain('aabbccddeeff0011');
  const roundTripped = schema.parseSchemaError(JSON.parse(serialized) as unknown);
  expect(roundTripped.ok).toBe(true);
});

test('a raw-material record is rejected before parsing', () => {
  const parsed = schema.parseIntentRecord({
    argv: ['gh', 'pr', 'create'],
    headers: { authorization: 'Bearer secret' },
  });
  const error = expectFailure(parsed);
  expect(error.code).toBe('E_SCHEMA_VALIDATION');
});

test('the built contract generators match the committed artifacts', () => {
  expect(schema.serializeContractDocument(schema.buildIntentV1JsonSchema())).toBe(
    committedContract('intent-v1.schema.json'),
  );
  expect(schema.serializeContractDocument(schema.buildTransitionV1JsonSchema())).toBe(
    committedContract('transition-v1.schema.json'),
  );
});
