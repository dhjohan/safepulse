import { describe, expect, test } from 'vitest';

import type {
  CollisionDecision,
  CollisionQueryRequest,
  CommitRequest,
  EvidenceCommandRequest,
  GetIntentRequest,
  HumanResolutionCommandRequest,
  IntegrityReport,
  LedgerClaim,
  LedgerEngineInfo,
  LedgerIntent,
  LedgerRetryAuthorization,
  PrepareIntentRequest,
  RecordDispatchStartRequest,
  RecoveryReport,
  RecoveryRequest,
  RetentionPolicy,
  RetentionReport,
  RetryAuthorizationCommandRequest,
  SupersedingIntentCommandRequest,
  TargetEvidenceCommandRequest,
  UnknownOutcomeCommandRequest,
} from '@safepulse/ledger';
import type {
  IntentRecord,
  ReconciliationEvidence,
  ResolutionRecord,
  RetryAuthorization,
} from '@safepulse/schema';

import {
  daemonFailure,
  daemonOk,
  type CoordinatorError,
  type CoordinatorResult,
} from './errors.js';
import type { DaemonStatus } from './index.js';
import type { AgentCoordinator, OperatorCoordinator } from './node-store.js';
import type { DaemonIpcHandlerContext } from './node-ipc-server.js';
import type { DaemonIpcTimerScheduler } from './node-ipc-timers.js';
import { createDaemonIpcDispatcher } from './node-ipc-dispatcher.js';
import {
  DAEMON_IPC_LIMITS,
  DAEMON_IPC_OPERATIONS,
  daemonIpcFailureResponse,
  daemonIpcSuccessResponse,
  daemonIpcUnknownOutcomeResponse,
  isDaemonIpcOperationForRole,
  type DaemonIpcOperation,
  type DaemonIpcResponse,
  type DaemonIpcRole,
} from './protocol.js';

const INTENT_ID = 'intent-ipc-0001';
const NEW_INTENT_ID = 'intent-ipc-0002';
const NATURAL_KEY = 'github:acme/widgets:pull-request-ipc';
const CREATED_AT = '2026-02-01T10:00:00Z';
const OCCURRED_AT = '2026-02-01T10:01:00Z';
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);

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

const INTENT: LedgerIntent = { record: candidate, recordVersion: 1 };

const supersedingAuthorization: RetryAuthorization = {
  ...retryAuthorization,
  supersedingIntentId: NEW_INTENT_ID,
};

const COMMIT_ARGS = {
  intentId: INTENT_ID,
  expectedRecordVersion: 2,
  occurredAt: OCCURRED_AT,
};

const DISPATCH_START_ARGS = {
  intentId: INTENT_ID,
  expectedRecordVersion: 1,
  dispatchedAt: OCCURRED_AT,
  requestId: 'dispatch-request-0001',
};

const validArgsByOperation: Record<DaemonIpcOperation, unknown> = {
  prepareIntent: { candidate },
  recordDispatchStart: DISPATCH_START_ARGS,
  commitDispatchedIntent: COMMIT_ARGS,
  markFailedSafe: COMMIT_ARGS,
  markUnknownOutcome: { ...COMMIT_ARGS, cause: 'CRASH_INTERRUPTED' },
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
  requestHumanResolution: COMMIT_ARGS,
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

const STATUS: DaemonStatus = {
  lifecycle: 'READY',
  startup: 'HEARTBEATING',
  health: 'HEALTHY',
  outstandingCount: 0,
  schemaVersion: 5,
  origin: null,
};

function roleFor(operation: DaemonIpcOperation): DaemonIpcRole {
  return isDaemonIpcOperationForRole(operation, 'agent') ? 'agent' : 'operator';
}

interface RequestEnvelope {
  readonly v: 1;
  readonly id: string;
  readonly operation: DaemonIpcOperation;
  readonly args: unknown;
}

function requestEnvelope(
  operation: DaemonIpcOperation,
  args: unknown = validArgsByOperation[operation],
  id = 'request-ipc-0001',
): RequestEnvelope {
  return { v: 1, id, operation, args };
}

function responseErrorCode(response: DaemonIpcResponse): string {
  if ('outcome' in response) {
    return response.error.code;
  }
  return response.result.ok ? 'OK' : response.result.error.code;
}

function responseValue(response: DaemonIpcResponse): unknown {
  if ('outcome' in response) {
    throw new Error('expected an ordinary response, received UNKNOWN');
  }
  if (!response.result.ok) {
    throw new Error(`expected success, received ${response.result.error.code}`);
  }
  return response.result.value;
}

type Async<T> = Promise<CoordinatorResult<T>>;

interface FacadeOverrides {
  prepareIntent: (request: PrepareIntentRequest) => Async<LedgerIntent>;
  recordDispatchStart: (
    request: RecordDispatchStartRequest,
    meta: { readonly requestId: string },
  ) => Async<LedgerIntent>;
  commitDispatchedIntent: (request: CommitRequest) => Async<LedgerIntent>;
  markFailedSafe: (request: CommitRequest) => Async<LedgerIntent>;
  markUnknownOutcome: (request: UnknownOutcomeCommandRequest) => Async<LedgerIntent>;
  recordInconclusiveProbe: (request: EvidenceCommandRequest) => Async<LedgerIntent>;
  reconcileCommit: (request: EvidenceCommandRequest) => Async<LedgerIntent>;
  reconcileAbsent: (request: EvidenceCommandRequest) => Async<LedgerIntent>;
  applyTargetEvidence: (request: TargetEvidenceCommandRequest) => Async<LedgerIntent>;
  evaluateIntentCollision: (request: CollisionQueryRequest) => Async<CollisionDecision>;
  getIntent: (request: GetIntentRequest) => Async<LedgerIntent>;
  listClaims: (intentId: string) => Async<readonly LedgerClaim[]>;
  status: () => DaemonStatus;
  heartbeat: () => Async<DaemonStatus>;
  requestHumanResolution: (request: CommitRequest) => Async<LedgerIntent>;
  resolveHuman: (request: HumanResolutionCommandRequest) => Async<LedgerIntent>;
  registerRetryAuthorization: (
    request: RetryAuthorizationCommandRequest,
  ) => Async<LedgerRetryAuthorization>;
  createSupersedingIntent: (request: SupersedingIntentCommandRequest) => Async<LedgerIntent>;
  runRecovery: (request?: RecoveryRequest) => Async<RecoveryReport>;
  runRetention: (policy: RetentionPolicy) => Async<RetentionReport>;
  inspectIntegrity: () => Async<IntegrityReport>;
  describe: () => Async<LedgerEngineInfo>;
  quiesce: (timeoutMs?: number) => Async<DaemonStatus>;
  resume: () => Async<DaemonStatus>;
  reacquire: () => Async<DaemonStatus>;
  shutdown: (timeoutMs?: number) => Async<DaemonStatus>;
}

interface FacadeCall {
  readonly facade: 'agent' | 'operator';
  readonly method: keyof FacadeOverrides;
  readonly args: readonly unknown[];
}

interface Harness {
  readonly agent: AgentCoordinator;
  readonly operator: OperatorCoordinator;
  readonly calls: FacadeCall[];
}

const unscripted = (): Promise<CoordinatorResult<never>> =>
  Promise.resolve(daemonFailure('E_DAEMON_INVARIANT', 'unscripted facade method'));

function ok<T>(value: T): Promise<CoordinatorResult<T>> {
  return Promise.resolve(daemonOk(value));
}

function createHarness(overrides: Partial<FacadeOverrides> = {}): Harness {
  const calls: FacadeCall[] = [];
  function record<A extends readonly unknown[], R>(
    facade: 'agent' | 'operator',
    method: keyof FacadeOverrides,
    args: A,
    override: ((...args: A) => R) | undefined,
    fallback: () => R,
  ): R {
    calls.push({ facade, method, args });
    return override === undefined ? fallback() : override(...args);
  }

  const agent: AgentCoordinator = {
    status: () => record('agent', 'status', [], overrides.status, () => STATUS),
    heartbeat: () => record('agent', 'heartbeat', [], overrides.heartbeat, unscripted),
    prepareIntent: (request) =>
      record('agent', 'prepareIntent', [request], overrides.prepareIntent, unscripted),
    getIntent: (request) =>
      record('agent', 'getIntent', [request], overrides.getIntent, unscripted),
    recordDispatchStart: (request, meta) =>
      record(
        'agent',
        'recordDispatchStart',
        [request, meta],
        overrides.recordDispatchStart,
        unscripted,
      ),
    commitDispatchedIntent: (request) =>
      record(
        'agent',
        'commitDispatchedIntent',
        [request],
        overrides.commitDispatchedIntent,
        unscripted,
      ),
    markUnknownOutcome: (request) =>
      record('agent', 'markUnknownOutcome', [request], overrides.markUnknownOutcome, unscripted),
    markFailedSafe: (request) =>
      record('agent', 'markFailedSafe', [request], overrides.markFailedSafe, unscripted),
    recordInconclusiveProbe: (request) =>
      record(
        'agent',
        'recordInconclusiveProbe',
        [request],
        overrides.recordInconclusiveProbe,
        unscripted,
      ),
    reconcileCommit: (request) =>
      record('agent', 'reconcileCommit', [request], overrides.reconcileCommit, unscripted),
    reconcileAbsent: (request) =>
      record('agent', 'reconcileAbsent', [request], overrides.reconcileAbsent, unscripted),
    applyTargetEvidence: (request) =>
      record('agent', 'applyTargetEvidence', [request], overrides.applyTargetEvidence, unscripted),
    evaluateIntentCollision: (request) =>
      record(
        'agent',
        'evaluateIntentCollision',
        [request],
        overrides.evaluateIntentCollision,
        unscripted,
      ),
    listClaims: (intentId) =>
      record('agent', 'listClaims', [intentId], overrides.listClaims, unscripted),
  };

  const operator: OperatorCoordinator = {
    status: () => record('operator', 'status', [], overrides.status, () => STATUS),
    heartbeat: () => record('operator', 'heartbeat', [], overrides.heartbeat, unscripted),
    getIntent: (request) =>
      record('operator', 'getIntent', [request], overrides.getIntent, unscripted),
    listClaims: (intentId) =>
      record('operator', 'listClaims', [intentId], overrides.listClaims, unscripted),
    quiesce: (timeoutMs) =>
      record('operator', 'quiesce', [timeoutMs], overrides.quiesce, unscripted),
    resume: () => record('operator', 'resume', [], overrides.resume, unscripted),
    reacquire: () => record('operator', 'reacquire', [], overrides.reacquire, unscripted),
    shutdown: (timeoutMs) =>
      record('operator', 'shutdown', [timeoutMs], overrides.shutdown, unscripted),
    requestHumanResolution: (request) =>
      record(
        'operator',
        'requestHumanResolution',
        [request],
        overrides.requestHumanResolution,
        unscripted,
      ),
    resolveHuman: (request) =>
      record('operator', 'resolveHuman', [request], overrides.resolveHuman, unscripted),
    registerRetryAuthorization: (request) =>
      record(
        'operator',
        'registerRetryAuthorization',
        [request],
        overrides.registerRetryAuthorization,
        unscripted,
      ),
    createSupersedingIntent: (request) =>
      record(
        'operator',
        'createSupersedingIntent',
        [request],
        overrides.createSupersedingIntent,
        unscripted,
      ),
    runRecovery: (request) =>
      record('operator', 'runRecovery', [request], overrides.runRecovery, unscripted),
    runRetention: (policy) =>
      record('operator', 'runRetention', [policy], overrides.runRetention, unscripted),
    inspectIntegrity: () =>
      record('operator', 'inspectIntegrity', [], overrides.inspectIntegrity, unscripted),
    describe: () => record('operator', 'describe', [], overrides.describe, unscripted),
  };

  return { agent, operator, calls };
}

class ManualScheduler implements DaemonIpcTimerScheduler {
  readonly #timers: {
    readonly callback: () => void;
    readonly delayMs: number;
    readonly handle: number;
  }[] = [];
  #nextHandle = 1;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#timers.push({ callback, delayMs, handle });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    const index = this.#timers.findIndex((timer) => timer.handle === handle);
    if (index >= 0) {
      this.#timers.splice(index, 1);
    }
  }

  get delays(): readonly number[] {
    return this.#timers.map((timer) => timer.delayMs);
  }

  get scheduledCount(): number {
    return this.#timers.length;
  }

  fireDelay(delayMs: number): void {
    const due = this.#timers.filter((timer) => timer.delayMs === delayMs);
    for (const timer of due) {
      const index = this.#timers.indexOf(timer);
      if (index >= 0) {
        this.#timers.splice(index, 1);
      }
    }
    for (const timer of due) {
      timer.callback();
    }
  }

  fireAll(): void {
    for (const timer of this.#timers.splice(0)) {
      timer.callback();
    }
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
  readonly settled: boolean;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason: unknown) => void;
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: (value) => {
      settled = true;
      resolvePromise(value);
    },
    reject: (reason) => {
      settled = true;
      rejectPromise(reason);
    },
    get settled() {
      return settled;
    },
  };
}

interface SessionFailureRecorder {
  readonly context: DaemonIpcHandlerContext;
  readonly failures: DaemonIpcResponse[];
}

function sessionContext(): SessionFailureRecorder {
  const failures: DaemonIpcResponse[] = [];
  return {
    failures,
    context: {
      failSession: (response: DaemonIpcResponse): Promise<void> => {
        failures.push(response);
        return Promise.resolve();
      },
    },
  };
}

const LEDGER_ERROR: CoordinatorError = {
  code: 'E_LEDGER_CONFLICT',
  message: 'the intent record version did not match',
  details: { field: 'expectedRecordVersion', retryable: 'false' },
  agentActions: ['await-human-resolution'],
};

function pendingMutation(): Deferred<CoordinatorResult<LedgerIntent>> {
  return deferred<CoordinatorResult<LedgerIntent>>();
}

describe('dispatcher routing and response mapping', () => {
  test('every IPC operation reaches exactly its intended facade with mapped arguments', async () => {
    const harness = createHarness({
      listClaims: () => ok([]),
      evaluateIntentCollision: () => ok({ allowed: true, blockers: [] }),
      inspectIntegrity: () => unscripted(),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });

    for (const operation of DAEMON_IPC_OPERATIONS) {
      const role = roleFor(operation);
      const callsBefore = harness.calls.length;
      const id = `request-${operation}`;
      const response = await handler(
        requestEnvelope(operation, validArgsByOperation[operation], id),
        role,
      );
      const newCalls = harness.calls.slice(callsBefore);
      expect(newCalls, `calls for ${operation}`).toHaveLength(1);
      const call = newCalls[0];
      if (call === undefined) {
        throw new Error(`no call recorded for ${operation}`);
      }
      const expectedFacade: 'agent' | 'operator' = role === 'operator' ? 'operator' : 'agent';
      expect(call.facade, `facade for ${operation}`).toBe(expectedFacade);

      switch (operation) {
        case 'recordDispatchStart':
          expect(call.method).toBe('recordDispatchStart');
          expect(call.args).toEqual([
            {
              intentId: DISPATCH_START_ARGS.intentId,
              expectedRecordVersion: DISPATCH_START_ARGS.expectedRecordVersion,
              dispatchedAt: DISPATCH_START_ARGS.dispatchedAt,
            },
            { requestId: DISPATCH_START_ARGS.requestId },
          ]);
          break;
        case 'listClaims':
          expect(call.method).toBe('listClaims');
          expect(call.args).toEqual([INTENT_ID]);
          expect(responseErrorCode(response)).toBe('OK');
          break;
        case 'status':
          expect(call.method).toBe('status');
          expect(call.args).toEqual([]);
          expect(responseErrorCode(response)).toBe('OK');
          expect(responseValue(response)).toEqual(STATUS);
          break;
        case 'heartbeat':
        case 'resume':
        case 'reacquire':
        case 'inspectIntegrity':
        case 'describe':
          expect(call.method).toBe(operation);
          expect(call.args).toEqual([]);
          break;
        case 'quiesce':
          expect(call.method).toBe(operation);
          expect(call.args).toEqual([1_000]);
          break;
        case 'shutdown':
          expect(call.method).toBe(operation);
          // The fixture omits the optional timeout.
          expect(call.args).toEqual([undefined]);
          break;
        default:
          expect(call.method).toBe(operation);
          expect(call.args).toEqual([validArgsByOperation[operation]]);
      }
      expect(response.id).toBe(id);
    }
  });

  test('operator operations never route to the agent facade and agent operations never route to operator', async () => {
    const harness = createHarness({});
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    for (const operation of DAEMON_IPC_OPERATIONS) {
      const role = roleFor(operation);
      harness.calls.length = 0;
      await handler(requestEnvelope(operation), role);
      const call = harness.calls[0];
      if (call === undefined) {
        throw new Error(`no call recorded for ${operation}`);
      }
      if (role === 'operator') {
        expect(call.facade, `${operation} must use the operator facade`).toBe('operator');
      } else {
        // Shared reads may use either; agent-exclusive operations must not touch operator.
        if (
          operation !== 'getIntent' &&
          operation !== 'listClaims' &&
          operation !== 'status' &&
          operation !== 'heartbeat'
        ) {
          expect(call.facade, `${operation} must use the agent facade`).toBe('agent');
        }
      }
    }
  });

  test('an omitted optional timeout is passed as undefined', async () => {
    const harness = createHarness({
      quiesce: () => ok(STATUS),
      shutdown: () => ok(STATUS),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    const quiesced = await handler(
      requestEnvelope('quiesce', {}, 'request-quiesce-01'),
      'operator',
    );
    const stopped = await handler(
      requestEnvelope('shutdown', {}, 'request-shutdown-01'),
      'operator',
    );
    expect(responseErrorCode(quiesced)).toBe('OK');
    expect(responseErrorCode(stopped)).toBe('OK');
    expect(harness.calls.map((call) => [call.method, ...call.args])).toEqual([
      ['quiesce', undefined],
      ['shutdown', undefined],
    ]);
  });

  test('success and ledger failures cross unchanged without translation', async () => {
    const intent = INTENT;
    const conflict: CoordinatorResult<LedgerIntent> = { ok: false, error: LEDGER_ERROR };
    const harness = createHarness({
      prepareIntent: () => ok(intent),
      commitDispatchedIntent: () => Promise.resolve(conflict),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });

    const success = await handler(
      requestEnvelope('prepareIntent', undefined, 'request-success-01'),
      'agent',
    );
    expect(success).toEqual(daemonIpcSuccessResponse('request-success-01', intent));

    const failure = await handler(
      requestEnvelope('commitDispatchedIntent', undefined, 'request-conflict-01'),
      'agent',
    );
    expect(failure).toEqual(daemonIpcFailureResponse('request-conflict-01', LEDGER_ERROR));
    if ('outcome' in failure || failure.result.ok) {
      throw new Error('expected a failed ordinary response');
    }
    expect(failure.result.error).toEqual({
      code: 'E_LEDGER_CONFLICT',
      message: LEDGER_ERROR.message,
      details: LEDGER_ERROR.details,
      agentActions: LEDGER_ERROR.agentActions,
    });
  });

  test('refuses unknown, cross-role, and host-only operations before invocation', async () => {
    const harness = createHarness({});
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    const recorder = sessionContext();

    const operatorOnAgent = await handler(
      requestEnvelope('shutdown', {}, 'request-cross-01'),
      'agent',
      recorder.context,
    );
    expect(responseErrorCode(operatorOnAgent)).toBe('E_DAEMON_OPERATION_NOT_FOUND');
    const agentOnOperator = await handler(
      requestEnvelope('prepareIntent', undefined, 'request-cross-02'),
      'operator',
      recorder.context,
    );
    expect(responseErrorCode(agentOnOperator)).toBe('E_DAEMON_OPERATION_NOT_FOUND');
    for (const hostOnly of ['start', 'close', 'describeMember'] as const) {
      const response = await handler(
        { v: 1, id: `request-${hostOnly}`, operation: hostOnly, args: {} },
        'operator',
        recorder.context,
      );
      expect(responseErrorCode(response)).toBe('E_DAEMON_OPERATION_NOT_FOUND');
    }
    expect(harness.calls).toEqual([]);
    // Operation refusals are per-request responses, never session failures.
    expect(recorder.failures).toEqual([]);
  });

  test('malformed requests are protocol failures that latch the session and never invoke a facade', async () => {
    const harness = createHarness({});
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    const malformed: readonly unknown[] = [
      { v: 1, id: 'request-malformed-01', operation: 'prepareIntent', args: { candidate: {} } },
      { v: 1, id: 'request-malformed-02', operation: 'status', args: { extra: true } },
      { v: 1, id: 'bad id', operation: 'status', args: {} },
      { v: 1, id: 'request-malformed-04', operation: 'status', args: {}, extra: true },
    ];
    for (const message of malformed) {
      const recorder = sessionContext();
      const response = await handler(message, 'agent', recorder.context);
      expect(responseErrorCode(response)).toBe('E_DAEMON_PROTOCOL');
      expect(recorder.failures).toHaveLength(1);
      expect(recorder.failures[0]).toEqual(response);
    }
    expect(harness.calls).toEqual([]);
  });

  test('synchronous throws and rejected facade promises become bounded invariants', async () => {
    const secret = 'secret-credential-or-path-0001';
    const harness = createHarness({
      prepareIntent: () => {
        throw new Error(secret);
      },
      markFailedSafe: () => Promise.reject(new Error(secret)),
      getIntent: () => ok(INTENT),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });

    for (const operation of ['prepareIntent', 'markFailedSafe'] as const) {
      const response = await handler(
        requestEnvelope(operation, undefined, `request-${operation}`),
        'agent',
      );
      expect(responseErrorCode(response)).toBe('E_DAEMON_INVARIANT');
      expect(JSON.stringify(response)).not.toContain(secret);
    }

    // The failed invocations released their mutation slots.
    const read = await handler(
      requestEnvelope('getIntent', undefined, 'request-after-failure'),
      'agent',
    );
    expect(responseErrorCode(read)).toBe('OK');
  });

  test('a credential field is refused before invocation and never echoed', async () => {
    const rawSecret = 'super-secret-credential-text';
    const harness = createHarness({
      prepareIntent: () => ok(INTENT),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    const response = await handler(
      {
        v: 1,
        id: 'request-redaction-01',
        operation: 'prepareIntent',
        args: { candidate },
        credential: rawSecret,
      },
      'agent',
    );
    expect(responseErrorCode(response)).toBe('E_DAEMON_PROTOCOL');
    expect(JSON.stringify(response)).not.toContain(rawSecret);
    expect(harness.calls).toEqual([]);
  });
});

describe('dispatcher mutation accounting', () => {
  test('admits 128 unresolved mutations across both roles and refuses the 129th before invocation', async () => {
    const pending: Deferred<CoordinatorResult<LedgerIntent>>[] = [];
    const harness = createHarness({
      prepareIntent: () => {
        const d = pendingMutation();
        pending.push(d);
        return d.promise;
      },
      requestHumanResolution: () => {
        const d = pendingMutation();
        pending.push(d);
        return d.promise;
      },
      markFailedSafe: () => {
        const d = pendingMutation();
        pending.push(d);
        return d.promise;
      },
      getIntent: () => ok(INTENT),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });

    const responses: Promise<DaemonIpcResponse>[] = [];
    for (let i = 0; i < DAEMON_IPC_LIMITS.queuedMutations; i += 1) {
      const operation = i % 2 === 0 ? 'prepareIntent' : 'requestHumanResolution';
      const role = i % 2 === 0 ? 'agent' : 'operator';
      responses.push(
        Promise.resolve(
          handler(requestEnvelope(operation, undefined, `request-fill-${String(i)}`), role),
        ),
      );
    }
    expect(pending).toHaveLength(128);

    const overloaded = await handler(
      requestEnvelope('markFailedSafe', undefined, 'request-overload-01'),
      'agent',
    );
    expect(responseErrorCode(overloaded)).toBe('E_DAEMON_OVERLOADED');
    if ('outcome' in overloaded || overloaded.result.ok) {
      throw new Error('expected an overload failure');
    }
    expect(overloaded.id).toBe('request-overload-01');
    expect(overloaded.result.error.details).toEqual({ retryable: 'false' });
    expect(overloaded.result.error.agentActions).toEqual([]);
    expect(pending).toHaveLength(128);

    // Safe reads never consume mutation slots and are still served while full.
    const read = await handler(requestEnvelope('getIntent', undefined, 'request-read-01'), 'agent');
    expect(responseErrorCode(read)).toBe('OK');
    const status = await handler(requestEnvelope('status', {}, 'request-status-01'), 'operator');
    expect(responseErrorCode(status)).toBe('OK');

    // A settled success frees exactly one slot.
    const firstCall = responses[0];
    const firstDeferred = pending[0];
    if (firstCall === undefined || firstDeferred === undefined) {
      throw new Error('missing first mutation');
    }
    firstDeferred.resolve(daemonOk(INTENT));
    const completed = await firstCall;
    expect(responseErrorCode(completed)).toBe('OK');

    let afterSuccessSettled = false;
    const afterSuccess = Promise.resolve(
      handler(requestEnvelope('prepareIntent', undefined, 'request-after-success'), 'agent'),
    ).then((response) => {
      afterSuccessSettled = true;
      return response;
    });
    await Promise.resolve();
    expect(afterSuccessSettled).toBe(false);
    expect(pending).toHaveLength(129);

    // A settled ledger failure also frees exactly one slot.
    const secondCall = responses[1];
    const secondDeferred = pending[1];
    if (secondCall === undefined || secondDeferred === undefined) {
      throw new Error('missing second mutation');
    }
    secondDeferred.resolve({ ok: false, error: LEDGER_ERROR });
    const failed = await secondCall;
    expect(responseErrorCode(failed)).toBe('E_LEDGER_CONFLICT');

    let afterFailureSettled = false;
    const afterFailure = Promise.resolve(
      handler(
        requestEnvelope('requestHumanResolution', undefined, 'request-after-failure'),
        'operator',
      ),
    ).then((response) => {
      afterFailureSettled = true;
      return response;
    });
    await Promise.resolve();
    expect(afterFailureSettled).toBe(false);
    expect(pending).toHaveLength(130);

    // Filling the freed slots back to the cap refuses the next mutation again.
    afterSuccessSettled = false;
    afterFailureSettled = false;
    const saturated = await handler(
      requestEnvelope('markFailedSafe', undefined, 'request-saturated-01'),
      'agent',
    );
    // Both freed slots were re-occupied by afterSuccess and afterFailure, so
    // the count is back at 128 and this call is refused.
    expect(pending).toHaveLength(130);
    expect(responseErrorCode(saturated)).toBe('E_DAEMON_OVERLOADED');

    for (const d of pending) {
      d.resolve(daemonOk(INTENT));
    }
    await Promise.all([afterSuccess, afterFailure]);
    expect(afterSuccessSettled).toBe(true);
    expect(afterFailureSettled).toBe(true);
  });

  test('a rejection frees its slot and is observed without an unhandled rejection', async () => {
    const hold = pendingMutation();
    const harness = createHarness({
      prepareIntent: () => hold.promise,
      commitDispatchedIntent: () => ok(INTENT),
    });
    const handler = createDaemonIpcDispatcher({ agent: harness.agent, operator: harness.operator });
    const pendingResponse = handler(
      requestEnvelope('prepareIntent', undefined, 'request-reject-01'),
      'agent',
    );
    hold.reject(new Error('unexpected facade defect'));
    const response = await pendingResponse;
    expect(responseErrorCode(response)).toBe('E_DAEMON_INVARIANT');

    const next = await handler(
      requestEnvelope('commitDispatchedIntent', undefined, 'request-reject-02'),
      'agent',
    );
    expect(responseErrorCode(next)).toBe('OK');
  });
});

describe('dispatcher operation deadline', () => {
  test('expiry answers UNKNOWN without cancelling, releasing the slot, or answering twice', async () => {
    const scheduler = new ManualScheduler();
    const held = pendingMutation();
    const later: Deferred<CoordinatorResult<LedgerIntent>>[] = [];
    const harness = createHarness({
      prepareIntent: () => held.promise,
      commitDispatchedIntent: () => {
        const d = pendingMutation();
        later.push(d);
        return d.promise;
      },
    });
    const handler = createDaemonIpcDispatcher({
      agent: harness.agent,
      operator: harness.operator,
      scheduler,
    });

    const responsePromise = handler(
      requestEnvelope('prepareIntent', undefined, 'request-timeout-01'),
      'agent',
    );
    expect(scheduler.delays).toEqual([DAEMON_IPC_LIMITS.maxOperationDurationMs]);
    expect(held.settled).toBe(false);

    scheduler.fireDelay(DAEMON_IPC_LIMITS.maxOperationDurationMs);
    const response = await responsePromise;
    expect(response).toEqual(daemonIpcUnknownOutcomeResponse('request-timeout-01'));
    expect('outcome' in response).toBe(true);
    expect(responseErrorCode(response)).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    // The facade operation is still unresolved: the timeout cancelled nothing.
    expect(held.settled).toBe(false);
    expect(harness.calls.filter((call) => call.method === 'prepareIntent')).toHaveLength(1);
    expect(scheduler.scheduledCount).toBe(0);

    // The timed-out mutation still occupies its slot: 127 more reach the
    // limit and the next is refused before invocation.
    for (let i = 0; i < DAEMON_IPC_LIMITS.queuedMutations - 1; i += 1) {
      void handler(
        requestEnvelope('commitDispatchedIntent', undefined, `request-queue-${String(i)}`),
        'agent',
      );
    }
    expect(later).toHaveLength(127);
    const refused = await handler(
      requestEnvelope('commitDispatchedIntent', undefined, 'request-queue-overflow'),
      'agent',
    );
    expect(responseErrorCode(refused)).toBe('E_DAEMON_OVERLOADED');
    expect(later).toHaveLength(127);

    // The operation finally settles: the slot is released once, and no
    // second response is emitted for the timed-out call.
    held.resolve(daemonOk(INTENT));
    await Promise.resolve();
    let afterSettleSettled = false;
    const afterSettle = Promise.resolve(
      handler(
        requestEnvelope('commitDispatchedIntent', undefined, 'request-after-timeout'),
        'agent',
      ),
    ).then((value) => {
      afterSettleSettled = true;
      return value;
    });
    await Promise.resolve();
    expect(later).toHaveLength(128);
    expect(afterSettleSettled).toBe(false);
    for (const d of later) {
      d.resolve(daemonOk(INTENT));
    }
    const afterSettleResponse = await afterSettle;
    expect(responseErrorCode(afterSettleResponse)).toBe('OK');
    // The timed-out response remains the one UNKNOWN answer delivered.
    expect(responseErrorCode(response)).toBe('E_DAEMON_OUTCOME_UNKNOWN');
  });

  test('a late rejection after timeout is observed and releases the slot', async () => {
    const scheduler = new ManualScheduler();
    const held = pendingMutation();
    const harness = createHarness({
      prepareIntent: () => held.promise,
      commitDispatchedIntent: () => ok(INTENT),
    });
    const handler = createDaemonIpcDispatcher({
      agent: harness.agent,
      operator: harness.operator,
      scheduler,
    });
    const responsePromise = handler(
      requestEnvelope('prepareIntent', undefined, 'request-late-reject-01'),
      'agent',
    );
    scheduler.fireDelay(DAEMON_IPC_LIMITS.maxOperationDurationMs);
    const response = await responsePromise;
    expect(responseErrorCode(response)).toBe('E_DAEMON_OUTCOME_UNKNOWN');
    expect(held.settled).toBe(false);

    held.reject(new Error('late defect'));
    await Promise.resolve();
    const next = await handler(
      requestEnvelope('commitDispatchedIntent', undefined, 'request-late-reject-02'),
      'agent',
    );
    expect(responseErrorCode(next)).toBe('OK');
  });

  test('normal completion clears the operation timer', async () => {
    const scheduler = new ManualScheduler();
    const held = pendingMutation();
    const harness = createHarness({ prepareIntent: () => held.promise });
    const handler = createDaemonIpcDispatcher({
      agent: harness.agent,
      operator: harness.operator,
      scheduler,
    });
    const responsePromise = handler(
      requestEnvelope('prepareIntent', undefined, 'request-early-01'),
      'agent',
    );
    expect(scheduler.scheduledCount).toBe(1);
    held.resolve(daemonOk(INTENT));
    const response = await responsePromise;
    expect(responseErrorCode(response)).toBe('OK');
    expect(scheduler.scheduledCount).toBe(0);
    scheduler.fireAll();
    expect(responseErrorCode(response)).toBe('OK');
  });

  test('a synchronous throw schedules no timer and frees the slot', async () => {
    const scheduler = new ManualScheduler();
    const harness = createHarness({
      prepareIntent: () => {
        throw new Error('synchronous defect');
      },
    });
    const handler = createDaemonIpcDispatcher({
      agent: harness.agent,
      operator: harness.operator,
      scheduler,
    });
    const response = await handler(
      requestEnvelope('prepareIntent', undefined, 'request-sync-throw-01'),
      'agent',
    );
    expect(responseErrorCode(response)).toBe('E_DAEMON_INVARIANT');
    expect(scheduler.scheduledCount).toBe(0);

    const status = await handler(requestEnvelope('status', {}, 'request-sync-throw-02'), 'agent');
    expect(responseErrorCode(status)).toBe('OK');
  });
});
