import { describe, expect, test } from 'vitest';

import type {
  IntentRecord,
  ReconciliationEvidence,
  ResolutionRecord,
  RetryAuthorization,
} from '@safepulse/schema';

import {
  AGENT_IPC_OPERATIONS,
  OPERATOR_IPC_OPERATIONS,
  DAEMON_IPC_HOST_ONLY_OPERATIONS,
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_OPERATIONS,
  DAEMON_IPC_RESERVED_REQUEST_ID,
  daemonIpcEndpointBaseName,
  daemonIpcFailureResponse,
  daemonIpcOperationClass,
  daemonIpcSuccessResponse,
  daemonIpcUnknownOutcomeResponse,
  isDaemonIpcInstanceName,
  isDaemonIpcOperationForRole,
  isDaemonIpcRequestId,
  parseDaemonIpcHandshake,
  parseDaemonIpcRequest,
  parseDaemonIpcResponse,
  type DaemonIpcOperation,
  type DaemonIpcRole,
} from './protocol.js';
import type { DaemonResult } from './errors.js';

const INTENT_ID = 'intent-ipc-0001';
const NEW_INTENT_ID = 'intent-ipc-0002';
const NATURAL_KEY = 'github:acme/widgets:pull-request-ipc';
const CREATED_AT = '2026-02-01T10:00:00Z';
const OCCURRED_AT = '2026-02-01T10:01:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);

function unwrap<T>(result: DaemonResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function errorCode<T>(result: DaemonResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

const candidate: IntentRecord = {
  version: 1,
  intentId: INTENT_ID,
  operation: 'create-pull-request',
  surface: 'cli',
  adapter: 'github',
  agent: { identityId: 'agent-ipc-0001', identityKind: 'agent', displayName: null },
  payload: { storage: 'none', sha256: DIGEST },
  targets: [
    {
      targetId: 'target-ipc-0001',
      naturalKey: NATURAL_KEY,
      targetState: 'INTENT_PREPARED',
      payloadSha256: null,
      anchorRef: 'anchor-ipc-0001',
      evidenceRefs: [],
    },
  ],
  state: 'INTENT_PREPARED',
  stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  dispatch: null,
  supersedesIntentId: null,
  supersededByIntentId: null,
  retryAuthorization: null,
  evidence: [],
  resolution: [],
};

const commitEvidence: ReconciliationEvidence = {
  evidenceId: 'evidence-ipc-01',
  kind: 'commit',
  adapter: 'github',
  observedAt: OCCURRED_AT,
  evidenceDigest: EVIDENCE_DIGEST,
  upstreamResourceId: 'pull-request-1001',
  provenance: 'AUTOMATED_PROBE',
  anchorRef: 'anchor-ipc-0001',
};

const absenceEvidence: ReconciliationEvidence = {
  evidenceId: 'evidence-ipc-02',
  kind: 'absence',
  adapter: 'github',
  probedAt: OCCURRED_AT,
  absenceClassification: 'NOT_FOUND',
  evidenceDigest: EVIDENCE_DIGEST,
  anchorRef: 'anchor-ipc-0001',
};

const inconclusiveEvidence: ReconciliationEvidence = {
  evidenceId: 'evidence-ipc-03',
  kind: 'inconclusive',
  adapter: 'github',
  probedAt: OCCURRED_AT,
  reason: 'TIMEOUT',
  upstreamStatus: null,
  anchorRef: null,
};

const resolution: ResolutionRecord = {
  resolutionId: 'resolution-01',
  operatorId: 'operator-ipc1',
  resolvedAt: OCCURRED_AT,
  outcome: 'RECONCILED_COMMIT',
  justification: 'confirmed upstream',
  evidenceRefs: [],
};

const retryAuthorization: RetryAuthorization = {
  authorizationId: 'auth-ipc-00001',
  originalIntentId: INTENT_ID,
  originalTargetNaturalKeys: [NATURAL_KEY],
  operatorId: 'operator-ipc1',
  authorizedAt: OCCURRED_AT,
  justification: 'retry approved',
  supersedingIntentId: null,
};

const supersedingAuthorization: RetryAuthorization = {
  ...retryAuthorization,
  supersedingIntentId: NEW_INTENT_ID,
};

const commitArgs = {
  intentId: INTENT_ID,
  expectedRecordVersion: 2,
  occurredAt: OCCURRED_AT,
};

const validArgsByOperation: Record<DaemonIpcOperation, unknown> = {
  prepareIntent: { candidate },
  recordDispatchStart: {
    intentId: INTENT_ID,
    expectedRecordVersion: 1,
    dispatchedAt: OCCURRED_AT,
    requestId: 'dispatch-request-0001',
  },
  commitDispatchedIntent: commitArgs,
  markFailedSafe: commitArgs,
  markUnknownOutcome: { ...commitArgs, cause: 'CRASH_INTERRUPTED' },
  recordInconclusiveProbe: {
    intentId: INTENT_ID,
    expectedRecordVersion: 2,
    evidence: inconclusiveEvidence,
    occurredAt: OCCURRED_AT,
  },
  reconcileCommit: {
    intentId: INTENT_ID,
    expectedRecordVersion: 3,
    evidence: commitEvidence,
    occurredAt: OCCURRED_AT,
  },
  reconcileAbsent: {
    intentId: INTENT_ID,
    expectedRecordVersion: 3,
    evidence: absenceEvidence,
    occurredAt: OCCURRED_AT,
  },
  applyTargetEvidence: {
    intentId: INTENT_ID,
    expectedRecordVersion: 3,
    naturalKey: NATURAL_KEY,
    evidence: commitEvidence,
    occurredAt: OCCURRED_AT,
  },
  evaluateIntentCollision: { candidateNaturalKeys: [NATURAL_KEY] },
  getIntent: { intentId: INTENT_ID },
  listClaims: { intentId: INTENT_ID },
  status: {},
  heartbeat: {},
  requestHumanResolution: commitArgs,
  resolveHuman: {
    intentId: INTENT_ID,
    expectedRecordVersion: 4,
    resolution,
    occurredAt: OCCURRED_AT,
  },
  registerRetryAuthorization: { authorization: retryAuthorization },
  createSupersedingIntent: {
    authorization: supersedingAuthorization,
    originalIntentId: INTENT_ID,
    intentId: NEW_INTENT_ID,
    operation: 'create-pull-request',
    surface: 'cli',
    agent: candidate.agent,
    payload: candidate.payload,
    targets: [{ ...candidate.targets[0], targetId: 'target-ipc-0002' }],
    createdAt: OCCURRED_AT,
  },
  runRecovery: { recoveredAt: OCCURRED_AT },
  runRetention: { retainedAt: OCCURRED_AT, maxFailedSafeAgeDays: 30, batchSize: 500 },
  inspectIntegrity: {},
  describe: {},
  quiesce: { timeoutMs: 1_000 },
  resume: {},
  reacquire: {},
  shutdown: {},
};

function requestEnvelope(operation: string, args: unknown, id = 'request-ipc-0001'): unknown {
  return { v: 1, id, operation, args };
}

function roleFor(operation: DaemonIpcOperation): DaemonIpcRole {
  return isDaemonIpcOperationForRole(operation, 'agent') ? 'agent' : 'operator';
}

describe('IPC protocol constants and operation surfaces', () => {
  test('limits match ADR 0005', () => {
    expect(DAEMON_IPC_LIMITS).toEqual({
      requestBytes: 256 * 1024,
      connectionsPerListener: 16,
      queuedMutations: 128,
      defaultResponseTimeoutMs: 30_000,
      maxOperationDurationMs: 300_000,
      handshakeTimeoutMs: 10_000,
    });
  });

  test('operation sets partition the facades without duplicates', () => {
    expect(new Set(DAEMON_IPC_OPERATIONS).size).toBe(DAEMON_IPC_OPERATIONS.length);
    expect(AGENT_IPC_OPERATIONS).toHaveLength(14);
    expect(OPERATOR_IPC_OPERATIONS).toHaveLength(16);
    expect(DAEMON_IPC_OPERATIONS).toHaveLength(26);
    for (const operation of DAEMON_IPC_HOST_ONLY_OPERATIONS) {
      expect(DAEMON_IPC_OPERATIONS).not.toContain(operation);
    }
    expect(AGENT_IPC_OPERATIONS).not.toContain('runRetention');
    expect(OPERATOR_IPC_OPERATIONS).not.toContain('prepareIntent');
    expect(AGENT_IPC_OPERATIONS).toContain('heartbeat');
    expect(OPERATOR_IPC_OPERATIONS).toContain('shutdown');
  });

  test('safe-read classification is explicit', () => {
    for (const operation of DAEMON_IPC_OPERATIONS) {
      const expected = [
        'getIntent',
        'listClaims',
        'status',
        'evaluateIntentCollision',
        'inspectIntegrity',
        'describe',
      ].includes(operation)
        ? 'safe-read'
        : 'mutation';
      expect(daemonIpcOperationClass(operation), operation).toBe(expected);
    }
  });

  test('endpoint base names require a bounded instance name', () => {
    expect(isDaemonIpcInstanceName('local-1')).toBe(true);
    expect(daemonIpcEndpointBaseName('local-1', 'agent')).toBe('safepulse-local-1-agent');
    expect(daemonIpcEndpointBaseName('local-1', 'operator')).toBe('safepulse-local-1-operator');
    expect(daemonIpcEndpointBaseName('bad/name', 'agent')).toBeNull();
    expect(daemonIpcEndpointBaseName('', 'agent')).toBeNull();
    expect(daemonIpcEndpointBaseName('a'.repeat(49), 'agent')).toBeNull();
    expect(daemonIpcEndpointBaseName('a..b', 'agent')).toBeNull();
  });
});

describe('IPC handshake validation', () => {
  test('accepts the unpadded base64url shape for 32 bytes', () => {
    const credential = 'A'.repeat(43);
    expect(unwrap(parseDaemonIpcHandshake({ v: 1, credential }))).toEqual({ v: 1, credential });
  });

  test('rejects malformed handshakes as protocol errors', () => {
    const cases: readonly unknown[] = [
      { v: 2, credential: 'A'.repeat(43) },
      { v: 1 },
      { v: 1, credential: 'A'.repeat(42) },
      { v: 1, credential: `${'A'.repeat(42)}=` },
      { v: 1, credential: 'B'.repeat(43) },
      { v: 1, credential: 'A'.repeat(43), role: 'agent' },
      { v: 1, credential: 32 },
      [],
      null,
    ];
    for (const input of cases) {
      expect(errorCode(parseDaemonIpcHandshake(input))).toBe('E_DAEMON_PROTOCOL');
    }
  });
});

describe('IPC request validation', () => {
  test('accepts one valid argument object for every operation', () => {
    for (const operation of DAEMON_IPC_OPERATIONS) {
      const parsed = parseDaemonIpcRequest(
        requestEnvelope(operation, validArgsByOperation[operation]),
        roleFor(operation),
      );
      expect(errorCode(parsed), operation).toBe('OK');
      if (parsed.ok) {
        expect(parsed.value.operation).toBe(operation);
        expect(parsed.value.v).toBe(1);
        expect(parsed.value.id).toBe('request-ipc-0001');
      }
    }
  });

  test('shared operations are valid on both listeners', () => {
    for (const operation of ['getIntent', 'listClaims', 'status', 'heartbeat'] as const) {
      for (const role of ['agent', 'operator'] as const) {
        const parsed = parseDaemonIpcRequest(
          requestEnvelope(operation, validArgsByOperation[operation]),
          role,
        );
        expect(errorCode(parsed), `${operation}/${role}`).toBe('OK');
      }
    }
  });

  test('cross-role operations are operation-not-found, never routed', () => {
    for (const operation of DAEMON_IPC_OPERATIONS) {
      const wrongRole: DaemonIpcRole = roleFor(operation) === 'agent' ? 'operator' : 'agent';
      if (isDaemonIpcOperationForRole(operation, wrongRole)) {
        continue;
      }
      const parsed = parseDaemonIpcRequest(
        requestEnvelope(operation, validArgsByOperation[operation]),
        wrongRole,
      );
      expect(errorCode(parsed), `${operation} on ${wrongRole}`).toBe(
        'E_DAEMON_OPERATION_NOT_FOUND',
      );
    }
  });

  test('host-only and unknown operations are not found on either listener', () => {
    for (const operation of ['start', 'close', 'describeMember', 'notAnOperation']) {
      for (const role of ['agent', 'operator'] as const) {
        expect(errorCode(parseDaemonIpcRequest(requestEnvelope(operation, {}), role))).toBe(
          'E_DAEMON_OPERATION_NOT_FOUND',
        );
      }
    }
  });

  test('envelope authority and credential fields are rejected as malformed', () => {
    const base = requestEnvelope('getIntent', { intentId: INTENT_ID });
    const cases: readonly unknown[] = [
      { ...(base as object), role: 'operator' },
      { ...(base as object), credential: 'A'.repeat(43) },
      { ...(base as object), extra: true },
      { v: 1, id: 'request-ipc-0001', operation: 'getIntent' },
      { v: 1, id: 'request-ipc-0001', operation: 'getIntent', args: [] },
      { v: 2, id: 'request-ipc-0001', operation: 'getIntent', args: { intentId: INTENT_ID } },
      { v: 1, id: 'bad id', operation: 'getIntent', args: { intentId: INTENT_ID } },
      { v: 1, id: 'request-ipc-0001', operation: 7, args: {} },
    ];
    for (const input of cases) {
      expect(errorCode(parseDaemonIpcRequest(input, 'agent'))).toBe('E_DAEMON_PROTOCOL');
    }
  });

  test('argument validation covers nested domain objects and bounds', () => {
    const invalid: readonly (readonly [string, unknown])[] = [
      ['prepareIntent', { candidate: { ...candidate, token: 'raw-secret-value' } }],
      ['recordDispatchStart', { ...commitArgs, dispatchedAt: OCCURRED_AT }],
      ['commitDispatchedIntent', { ...commitArgs, expectedRecordVersion: 0 }],
      ['commitDispatchedIntent', { ...commitArgs, detail: 12 }],
      ['markUnknownOutcome', { ...commitArgs, cause: 'DONE' }],
      [
        'recordInconclusiveProbe',
        {
          intentId: INTENT_ID,
          expectedRecordVersion: 2,
          evidence: commitEvidence,
          occurredAt: OCCURRED_AT,
        },
      ],
      [
        'reconcileAbsent',
        {
          intentId: INTENT_ID,
          expectedRecordVersion: 2,
          evidence: commitEvidence,
          occurredAt: OCCURRED_AT,
        },
      ],
      ['evaluateIntentCollision', { candidateNaturalKeys: [] }],
      ['evaluateIntentCollision', { candidateNaturalKeys: [NATURAL_KEY, NATURAL_KEY] }],
      [
        'resolveHuman',
        {
          intentId: INTENT_ID,
          expectedRecordVersion: 2,
          resolution: { ...resolution, outcome: 'COMMITTED' },
          occurredAt: OCCURRED_AT,
        },
      ],
      ['runRecovery', {}],
      ['runRetention', { retainedAt: OCCURRED_AT, maxFailedSafeAgeDays: -1, batchSize: 1 }],
      ['runRetention', { retainedAt: OCCURRED_AT, maxFailedSafeAgeDays: 0, batchSize: 501 }],
      ['quiesce', { timeoutMs: 0 }],
      ['shutdown', { timeoutMs: 1.5 }],
      ['status', { verbose: true }],
    ];

    for (const [operation, args] of invalid) {
      const parsed = parseDaemonIpcRequest(
        requestEnvelope(operation, args),
        roleFor(operation as DaemonIpcOperation),
      );
      expect(errorCode(parsed), operation).toBe('E_DAEMON_PROTOCOL');
    }
  });

  test('optional detail is preserved only when supplied', () => {
    const without = unwrap(
      parseDaemonIpcRequest(requestEnvelope('commitDispatchedIntent', commitArgs), 'agent'),
    );
    expect(without.operation).toBe('commitDispatchedIntent');
    if (without.operation === 'commitDispatchedIntent') {
      expect(without.args).not.toHaveProperty('detail');
    }

    const withNull = unwrap(
      parseDaemonIpcRequest(
        requestEnvelope('commitDispatchedIntent', { ...commitArgs, detail: null }),
        'agent',
      ),
    );
    if (withNull.operation === 'commitDispatchedIntent') {
      expect(withNull.args.detail).toBeNull();
    }
  });
});

describe('IPC reserved request id', () => {
  test('the handshake id is not a legal request correlation id', () => {
    expect(DAEMON_IPC_RESERVED_REQUEST_ID).toBe('handshake');
    expect(isDaemonIpcRequestId('handshake')).toBe(false);
    expect(isDaemonIpcRequestId('request-ipc-0001')).toBe(true);
    expect(isDaemonIpcRequestId('handshake-2')).toBe(true);
  });

  test('a request carrying the reserved id is a protocol error on the id field', () => {
    const request = requestEnvelope('getIntent', { intentId: INTENT_ID }, 'handshake');
    const parsed = parseDaemonIpcRequest(request, 'agent');
    expect(errorCode(parsed)).toBe('E_DAEMON_PROTOCOL');
    if (!parsed.ok) {
      expect(parsed.error.details['field']).toBe('id');
    }
  });

  test('the response decoder carves out the server handshake-failure frame only', () => {
    const handshakeFailure = daemonIpcFailureResponse('handshake', {
      code: 'E_DAEMON_UNAUTHORIZED',
      message: 'the IPC credential was rejected',
      details: {},
      agentActions: ['none'],
    });
    expect(unwrap(parseDaemonIpcResponse(handshakeFailure))).toEqual(handshakeFailure);

    const success = { v: 1, id: 'handshake', result: { ok: true, value: {} } };
    expect(errorCode(parseDaemonIpcResponse(success))).toBe('E_DAEMON_PROTOCOL');
    expect(errorCode(parseDaemonIpcResponse(daemonIpcUnknownOutcomeResponse('handshake')))).toBe(
      'E_DAEMON_PROTOCOL',
    );
  });
});

describe('IPC response envelopes', () => {
  test('success, failure, and unknown responses round-trip', () => {
    const success = daemonIpcSuccessResponse('request-ipc-0001', { ok: true });
    expect(unwrap(parseDaemonIpcResponse(success))).toEqual(success);

    const failure = daemonIpcFailureResponse('request-ipc-0002', {
      code: 'E_LEDGER_CONFLICT',
      message: 'the record version conflicts',
      details: { field: 'expectedRecordVersion' },
      agentActions: ['reconcile-read-only'],
    });
    expect(unwrap(parseDaemonIpcResponse(failure))).toEqual(failure);

    const unknown = daemonIpcUnknownOutcomeResponse('request-ipc-0003');
    expect(unwrap(parseDaemonIpcResponse(unknown))).toEqual(unknown);
  });

  test('malformed responses are protocol errors', () => {
    const validError = {
      code: 'E_DAEMON_PROTOCOL',
      message: 'malformed',
      details: {},
      agentActions: ['operator-action'],
    };
    const cases: readonly unknown[] = [
      { v: 1, id: 'request-ipc-0001', result: { ok: true } },
      {
        v: 1,
        id: 'request-ipc-0001',
        result: { ok: false, error: { ...validError, code: 'E_SECRET' } },
      },
      {
        v: 1,
        id: 'request-ipc-0001',
        result: { ok: false, error: { ...validError, agentActions: ['operator-action', 'x'] } },
      },
      { v: 1, id: 'request-ipc-0001', outcome: 'UNKNOWN', error: validError },
      { v: 1, id: 'request-ipc-0001', result: { ok: true, value: {}, extra: true } },
      { v: 1, id: 'bad id', result: { ok: true, value: {} } },
    ];
    for (const input of cases) {
      expect(errorCode(parseDaemonIpcResponse(input))).toBe('E_DAEMON_PROTOCOL');
    }
  });

  test('error detail keys must be printable ASCII', () => {
    for (const key of ['\n', '\r', '\t', '\u0000', '\u007f', 'na\u00efve']) {
      const response = {
        v: 1,
        id: 'request-ipc-0001',
        result: {
          ok: false,
          error: {
            code: 'E_DAEMON_PROTOCOL',
            message: 'malformed',
            details: { [key]: 'value' },
            agentActions: ['operator-action'],
          },
        },
      };
      expect(errorCode(parseDaemonIpcResponse(response)), JSON.stringify(key)).toBe(
        'E_DAEMON_PROTOCOL',
      );
    }
    const valid = {
      v: 1,
      id: 'request-ipc-0002',
      result: {
        ok: false,
        error: {
          code: 'E_DAEMON_PROTOCOL',
          message: 'malformed',
          details: { 'field.name-1': 'value' },
          agentActions: ['operator-action'],
        },
      },
    };
    expect(errorCode(parseDaemonIpcResponse(valid))).toBe('OK');
  });
});
