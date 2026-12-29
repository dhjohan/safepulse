/**
 * Pure SafePulse IPC protocol v1.
 *
 * This module decides what a well-formed IPC message is and which facade an
 * operation belongs to. It performs no socket, filesystem, credential, clock,
 * or process work: transport authentication and framing bytes belong to the
 * Node adapter in later E3 steps. Reusing the schema package's validators here
 * keeps one definition of a valid intent, evidence item, resolution, and retry
 * authorization across the in-process and IPC boundaries.
 */

import { isLedgerErrorCode, isRecordVersion, LEDGER_LIMITS } from '@safepulse/ledger';
import type {
  CollisionQueryRequest,
  CommitRequest,
  EvidenceCommandRequest,
  GetIntentRequest,
  HumanResolutionCommandRequest,
  PrepareIntentRequest,
  RecordDispatchStartRequest,
  RecordVersion,
  RecoveryRequest,
  RetentionPolicy,
  RetryAuthorizationCommandRequest,
  SupersedingIntentCommandRequest,
  TargetEvidenceCommandRequest,
  UnknownOutcomeCommandRequest,
} from '@safepulse/ledger';
import {
  AgentIdentitySchema,
  AGENT_ACTIONS as SCHEMA_AGENT_ACTIONS,
  IdentifierSchema,
  INTENT_OPERATIONS,
  IntentPayloadSchema,
  INTERCEPTION_SURFACES,
  NaturalKeySchema,
  parseIntentRecord,
  ReconciliationEvidenceSchema,
  ResolutionRecordSchema,
  RetryAuthorizationSchema,
  SCHEMA_LIMITS,
  TargetSchema,
  UNKNOWN_OUTCOME_CAUSES,
  UtcTimestampSchema,
} from '@safepulse/schema';
import type {
  AgentIdentity,
  Identifier,
  IntentOperation,
  IntentPayload,
  InterceptionSurface,
  NaturalKey,
  ReconciliationEvidence,
  ResolutionRecord,
  RetryAuthorization,
  SafeMessage,
  Target,
  UnknownOutcomeCause,
  UtcTimestamp,
} from '@safepulse/schema';

import {
  DAEMON_ERROR_CODES,
  daemonFailure,
  daemonOk,
  type AgentAction,
  type CoordinatorError,
  type DaemonError,
  type DaemonResult,
} from './errors.js';

/** IPC protocol version stamped on every handshake, request, and response. */
export const DAEMON_IPC_PROTOCOL_VERSION = 1 as const;

/** Bounds from ADR 0005 / daemon-v1. Values are part of the wire contract. */
export const DAEMON_IPC_LIMITS = {
  /** Maximum UTF-8 bytes in one request JSON value, excluding its terminator. */
  requestBytes: 256 * 1024,
  /** Maximum simultaneous connections on either role listener. */
  connectionsPerListener: 16,
  /** Maximum unresolved mutations across both listeners, execution included. */
  queuedMutations: 128,
  /** Default client wait before an outcome becomes unknown. */
  defaultResponseTimeoutMs: 30_000,
  /** Maximum time the server waits before responding unknown. */
  maxOperationDurationMs: 5 * 60_000,
  /** Maximum time the server waits for the handshake frame before failing a connection. */
  handshakeTimeoutMs: 10_000,
} as const;

/** Length of one credential before base64url encoding. */
export const DAEMON_IPC_CREDENTIAL_BYTES = 32;

/** Length of the unpadded base64url text form of a 32-byte credential. */
export const DAEMON_IPC_CREDENTIAL_TEXT_LENGTH = 43;

/** Maximum IPC instance-name length; endpoint builders reject anything longer. */
export const DAEMON_IPC_INSTANCE_MAX_LENGTH = 48;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const DISPATCH_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CREDENTIAL_TEXT_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/u;

/**
 * The one id the transport never correlates: `handshake` is carried only by the
 * server's own bounded handshake-failure frames, so it is not a legal request
 * correlation id. Rejecting it everywhere a request id is accepted keeps a
 * client (or a hand-crafted frame) from making a response uncorrelatable, or
 * from masquerading as the server's control frame.
 */
export const DAEMON_IPC_RESERVED_REQUEST_ID = 'handshake' as const;

const AGENT_EXCLUSIVE_IPC_OPERATIONS = [
  'prepareIntent',
  'recordDispatchStart',
  'commitDispatchedIntent',
  'markFailedSafe',
  'markUnknownOutcome',
  'recordInconclusiveProbe',
  'reconcileCommit',
  'reconcileAbsent',
  'applyTargetEvidence',
  'evaluateIntentCollision',
] as const;

const OPERATOR_EXCLUSIVE_IPC_OPERATIONS = [
  'requestHumanResolution',
  'resolveHuman',
  'registerRetryAuthorization',
  'createSupersedingIntent',
  'runRecovery',
  'runRetention',
  'inspectIntegrity',
  'describe',
  'quiesce',
  'resume',
  'reacquire',
  'shutdown',
] as const;

const SHARED_IPC_OPERATIONS = ['getIntent', 'listClaims', 'status', 'heartbeat'] as const;

/** Operations callable through the agent listener. */
export const AGENT_IPC_OPERATIONS = [...AGENT_EXCLUSIVE_IPC_OPERATIONS, ...SHARED_IPC_OPERATIONS];

/** Operations callable through the operator listener. */
export const OPERATOR_IPC_OPERATIONS = [
  ...OPERATOR_EXCLUSIVE_IPC_OPERATIONS,
  ...SHARED_IPC_OPERATIONS,
];

/** Every operation callable through either IPC listener, exactly once. */
export const DAEMON_IPC_OPERATIONS = [
  ...AGENT_EXCLUSIVE_IPC_OPERATIONS,
  ...OPERATOR_EXCLUSIVE_IPC_OPERATIONS,
  ...SHARED_IPC_OPERATIONS,
] as const;

/** Coordinator methods that deliberately remain host-only and off both listeners. */
export const DAEMON_IPC_HOST_ONLY_OPERATIONS = ['start', 'close'] as const;

export type DaemonIpcRole = 'agent' | 'operator';
export type AgentIpcOperation = (typeof AGENT_IPC_OPERATIONS)[number];
export type OperatorIpcOperation = (typeof OPERATOR_IPC_OPERATIONS)[number];
export type DaemonIpcOperation = (typeof DAEMON_IPC_OPERATIONS)[number];
export type DaemonIpcHostOnlyOperation = (typeof DAEMON_IPC_HOST_ONLY_OPERATIONS)[number];

/** Read-only operations may be safely retried after overload; mutations may not. */
export type DaemonIpcOperationClass = 'safe-read' | 'mutation';

const SAFE_READ_IPC_OPERATIONS: ReadonlySet<DaemonIpcOperation> = new Set([
  'getIntent',
  'listClaims',
  'status',
  'evaluateIntentCollision',
  'inspectIntegrity',
  'describe',
]);

/** Classifies an operation for IPC overload and retry decisions. */
export function daemonIpcOperationClass(operation: DaemonIpcOperation): DaemonIpcOperationClass {
  return SAFE_READ_IPC_OPERATIONS.has(operation) ? 'safe-read' : 'mutation';
}

/** True when an operation belongs to the facade selected by a role listener. */
export function isDaemonIpcOperationForRole(
  operation: DaemonIpcOperation,
  role: DaemonIpcRole,
): boolean {
  return role === 'agent'
    ? (AGENT_IPC_OPERATIONS as readonly string[]).includes(operation)
    : (OPERATOR_IPC_OPERATIONS as readonly string[]).includes(operation);
}

/** True when a value is a legal IPC instance name for endpoint construction. */
export function isDaemonIpcInstanceName(value: unknown): value is string {
  return typeof value === 'string' && INSTANCE_NAME_PATTERN.test(value);
}

/**
 * Builds the role-specific endpoint base name. Platform prefixes and suffixes
 * are added by the Node transport; this pure name is the shared contract.
 */
export function daemonIpcEndpointBaseName(instance: string, role: DaemonIpcRole): string | null {
  return isDaemonIpcInstanceName(instance) ? `safepulse-${instance}-${role}` : null;
}

/** The one credential-bearing frame allowed on a connection. */
export interface DaemonIpcHandshake {
  readonly v: typeof DAEMON_IPC_PROTOCOL_VERSION;
  /** Canonical unpadded base64url text for exactly 32 bytes. */
  readonly credential: string;
}

/** Validated arguments for every IPC operation. */
export interface DaemonIpcArgsByOperation {
  readonly prepareIntent: PrepareIntentRequest;
  readonly recordDispatchStart: RecordDispatchStartRequest & {
    readonly requestId: string;
  };
  readonly commitDispatchedIntent: CommitRequest;
  readonly markFailedSafe: CommitRequest;
  readonly markUnknownOutcome: UnknownOutcomeCommandRequest;
  readonly recordInconclusiveProbe: EvidenceCommandRequest;
  readonly reconcileCommit: EvidenceCommandRequest;
  readonly reconcileAbsent: EvidenceCommandRequest;
  readonly applyTargetEvidence: TargetEvidenceCommandRequest;
  readonly evaluateIntentCollision: CollisionQueryRequest;
  readonly getIntent: GetIntentRequest;
  readonly listClaims: { readonly intentId: Identifier };
  readonly status: Record<string, never>;
  readonly heartbeat: Record<string, never>;
  readonly requestHumanResolution: CommitRequest;
  readonly resolveHuman: HumanResolutionCommandRequest;
  readonly registerRetryAuthorization: RetryAuthorizationCommandRequest;
  readonly createSupersedingIntent: SupersedingIntentCommandRequest;
  readonly runRecovery: RecoveryRequest;
  readonly runRetention: RetentionPolicy;
  readonly inspectIntegrity: Record<string, never>;
  readonly describe: Record<string, never>;
  readonly quiesce: { readonly timeoutMs?: number };
  readonly resume: Record<string, never>;
  readonly reacquire: Record<string, never>;
  readonly shutdown: { readonly timeoutMs?: number };
}

/** One validated IPC request for a specific operation. */
export interface DaemonIpcRequest<Op extends DaemonIpcOperation = DaemonIpcOperation> {
  readonly v: typeof DAEMON_IPC_PROTOCOL_VERSION;
  /** Correlation only. Request IDs never deduplicate an operation. */
  readonly id: string;
  readonly operation: Op;
  readonly args: DaemonIpcArgsByOperation[Op];
}

/** Any validated IPC request. */
export type DaemonIpcParsedRequest = {
  [Op in DaemonIpcOperation]: DaemonIpcRequest<Op>;
}[DaemonIpcOperation];

/** A bounded error as it appears inside an IPC response. */
export interface DaemonIpcErrorEnvelope {
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
  readonly agentActions: readonly string[];
}

/** The three response shapes permitted by protocol v1. */
export type DaemonIpcResponse =
  | {
      readonly v: typeof DAEMON_IPC_PROTOCOL_VERSION;
      readonly id: string;
      readonly result: { readonly ok: true; readonly value: unknown };
    }
  | {
      readonly v: typeof DAEMON_IPC_PROTOCOL_VERSION;
      readonly id: string;
      readonly result: { readonly ok: false; readonly error: DaemonIpcErrorEnvelope };
    }
  | {
      readonly v: typeof DAEMON_IPC_PROTOCOL_VERSION;
      readonly id: string;
      readonly outcome: 'UNKNOWN';
      readonly error: DaemonIpcErrorEnvelope;
    };

interface SafeParser<Output> {
  safeParse(
    input: unknown,
  ): { readonly success: true; readonly data: Output } | { readonly success: false };
}

function parseWith<Output>(parser: SafeParser<Output>, input: unknown): Output | null {
  const parsed = parser.safeParse(input);
  return parsed.success ? parsed.data : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function hasRequiredKeys(record: Record<string, unknown>, required: readonly string[]): boolean {
  return required.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

function protocolFailure(field: string): DaemonResult<never> {
  return daemonFailure('E_DAEMON_PROTOCOL', 'the IPC message is malformed', { field }, [
    'operator-action',
  ]);
}

function operationNotFound(): DaemonResult<never> {
  return daemonFailure(
    'E_DAEMON_OPERATION_NOT_FOUND',
    'the operation is not available on this listener',
    {},
    ['none'],
  );
}

function parseIdentifier(value: unknown): Identifier | null {
  return parseWith(IdentifierSchema, value);
}

function parseTimestamp(value: unknown): UtcTimestamp | null {
  return parseWith(UtcTimestampSchema, value);
}

/**
 * True when a value is a legal IPC request-correlation identifier. The
 * reserved handshake id is never a request id: it belongs to the server's own
 * bounded handshake-failure frames.
 */
export function isDaemonIpcRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== DAEMON_IPC_RESERVED_REQUEST_ID &&
    REQUEST_ID_PATTERN.test(value)
  );
}

function parseRequestId(value: unknown): string | null {
  return isDaemonIpcRequestId(value) ? value : null;
}

function parseDispatchRequestId(value: unknown): string | null {
  return typeof value === 'string' && DISPATCH_REQUEST_ID_PATTERN.test(value) ? value : null;
}

function parseRecordVersion(value: unknown): RecordVersion | null {
  return isRecordVersion(value) ? value : null;
}

const INVALID_DETAIL = Symbol('invalid-detail');

const SAFE_MESSAGE_PATTERN = /^[\x20-\x7E]*$/u;

function parseSafeMessage(value: unknown): SafeMessage | null {
  return typeof value === 'string' &&
    value.length <= SCHEMA_LIMITS.safeMessageMaxLength &&
    SAFE_MESSAGE_PATTERN.test(value)
    ? value
    : null;
}

function parseOptionalDetail(
  record: Record<string, unknown>,
): string | null | undefined | typeof INVALID_DETAIL {
  if (!Object.prototype.hasOwnProperty.call(record, 'detail') || record['detail'] === undefined) {
    return undefined;
  }
  if (record['detail'] === null) {
    return null;
  }
  return parseSafeMessage(record['detail']) ?? INVALID_DETAIL;
}

function parseTimeoutArgs(
  record: Record<string, unknown>,
): DaemonResult<{ readonly timeoutMs?: number }> {
  if (!hasOnlyKeys(record, ['timeoutMs'])) {
    return protocolFailure('args');
  }
  if (
    !Object.prototype.hasOwnProperty.call(record, 'timeoutMs') ||
    record['timeoutMs'] === undefined
  ) {
    return daemonOk({});
  }
  const timeoutMs = record['timeoutMs'];
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return protocolFailure('timeoutMs');
  }
  return daemonOk({ timeoutMs });
}

function parseNoArgs(record: Record<string, unknown>): DaemonResult<Record<string, never>> {
  return hasOnlyKeys(record, []) ? daemonOk({}) : protocolFailure('args');
}

function parseIntentIdArgs(
  record: Record<string, unknown>,
): DaemonResult<{ readonly intentId: Identifier }> {
  if (!hasOnlyKeys(record, ['intentId']) || !hasRequiredKeys(record, ['intentId'])) {
    return protocolFailure('args');
  }
  const intentId = parseIdentifier(record['intentId']);
  return intentId === null ? protocolFailure('intentId') : daemonOk({ intentId });
}

function parseCommitArgs(record: Record<string, unknown>): DaemonResult<CommitRequest> {
  if (
    !hasOnlyKeys(record, ['intentId', 'expectedRecordVersion', 'occurredAt', 'detail']) ||
    !hasRequiredKeys(record, ['intentId', 'expectedRecordVersion', 'occurredAt'])
  ) {
    return protocolFailure('args');
  }
  const intentId = parseIdentifier(record['intentId']);
  if (intentId === null) {
    return protocolFailure('intentId');
  }
  const expectedRecordVersion = parseRecordVersion(record['expectedRecordVersion']);
  if (expectedRecordVersion === null) {
    return protocolFailure('expectedRecordVersion');
  }
  const occurredAt = parseTimestamp(record['occurredAt']);
  if (occurredAt === null) {
    return protocolFailure('occurredAt');
  }
  const detail = parseOptionalDetail(record);
  if (detail === INVALID_DETAIL) {
    return protocolFailure('detail');
  }
  return daemonOk({
    intentId,
    expectedRecordVersion,
    occurredAt,
    ...(detail === undefined ? {} : { detail }),
  });
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function parseUnknownOutcomeArgs(
  record: Record<string, unknown>,
): DaemonResult<UnknownOutcomeCommandRequest> {
  if (
    !hasOnlyKeys(record, ['intentId', 'expectedRecordVersion', 'occurredAt', 'cause', 'detail']) ||
    !hasRequiredKeys(record, ['intentId', 'expectedRecordVersion', 'occurredAt', 'cause'])
  ) {
    return protocolFailure('args');
  }
  const commitRecord: Record<string, unknown> = { ...record };
  delete commitRecord['cause'];
  const committed = parseCommitArgs(commitRecord);
  if (!committed.ok) {
    return committed;
  }
  if (!isOneOf(record['cause'], UNKNOWN_OUTCOME_CAUSES)) {
    return protocolFailure('cause');
  }
  const cause: UnknownOutcomeCause = record['cause'];
  return daemonOk({
    intentId: committed.value.intentId,
    expectedRecordVersion: committed.value.expectedRecordVersion,
    occurredAt: committed.value.occurredAt,
    cause,
    ...('detail' in committed.value ? { detail: committed.value.detail } : {}),
  });
}

function parseEvidenceArgs(
  record: Record<string, unknown>,
  expectedKind: ReconciliationEvidence['kind'] | undefined,
): DaemonResult<EvidenceCommandRequest> {
  if (
    !hasOnlyKeys(record, [
      'intentId',
      'expectedRecordVersion',
      'evidence',
      'occurredAt',
      'detail',
    ]) ||
    !hasRequiredKeys(record, ['intentId', 'expectedRecordVersion', 'evidence', 'occurredAt'])
  ) {
    return protocolFailure('args');
  }
  const intentId = parseIdentifier(record['intentId']);
  if (intentId === null) {
    return protocolFailure('intentId');
  }
  const expectedRecordVersion = parseRecordVersion(record['expectedRecordVersion']);
  if (expectedRecordVersion === null) {
    return protocolFailure('expectedRecordVersion');
  }
  const occurredAt = parseTimestamp(record['occurredAt']);
  if (occurredAt === null) {
    return protocolFailure('occurredAt');
  }
  const evidence = parseWith(ReconciliationEvidenceSchema, record['evidence']);
  if (evidence === null || (expectedKind !== undefined && evidence.kind !== expectedKind)) {
    return protocolFailure('evidence');
  }
  const detail = parseOptionalDetail(record);
  if (detail === INVALID_DETAIL) {
    return protocolFailure('detail');
  }
  return daemonOk({
    intentId,
    expectedRecordVersion,
    evidence,
    occurredAt,
    ...(detail === undefined ? {} : { detail }),
  });
}

function parseTargetEvidenceArgs(
  record: Record<string, unknown>,
): DaemonResult<TargetEvidenceCommandRequest> {
  if (
    !hasOnlyKeys(record, [
      'intentId',
      'expectedRecordVersion',
      'naturalKey',
      'evidence',
      'occurredAt',
    ]) ||
    !hasRequiredKeys(record, [
      'intentId',
      'expectedRecordVersion',
      'naturalKey',
      'evidence',
      'occurredAt',
    ])
  ) {
    return protocolFailure('args');
  }
  const intentId = parseIdentifier(record['intentId']);
  if (intentId === null) {
    return protocolFailure('intentId');
  }
  const expectedRecordVersion = parseRecordVersion(record['expectedRecordVersion']);
  if (expectedRecordVersion === null) {
    return protocolFailure('expectedRecordVersion');
  }
  const naturalKey = parseWith(NaturalKeySchema, record['naturalKey']);
  if (naturalKey === null) {
    return protocolFailure('naturalKey');
  }
  const evidence = parseWith(ReconciliationEvidenceSchema, record['evidence']);
  if (evidence === null) {
    return protocolFailure('evidence');
  }
  const occurredAt = parseTimestamp(record['occurredAt']);
  if (occurredAt === null) {
    return protocolFailure('occurredAt');
  }
  return daemonOk({ intentId, expectedRecordVersion, naturalKey, evidence, occurredAt });
}

function parseRecordDispatchStartArgs(
  record: Record<string, unknown>,
): DaemonResult<RecordDispatchStartRequest & { readonly requestId: string }> {
  if (
    !hasOnlyKeys(record, ['intentId', 'expectedRecordVersion', 'dispatchedAt', 'requestId']) ||
    !hasRequiredKeys(record, ['intentId', 'expectedRecordVersion', 'dispatchedAt', 'requestId'])
  ) {
    return protocolFailure('args');
  }
  const intentId = parseIdentifier(record['intentId']);
  if (intentId === null) {
    return protocolFailure('intentId');
  }
  const expectedRecordVersion = parseRecordVersion(record['expectedRecordVersion']);
  if (expectedRecordVersion === null) {
    return protocolFailure('expectedRecordVersion');
  }
  const dispatchedAt = parseTimestamp(record['dispatchedAt']);
  if (dispatchedAt === null) {
    return protocolFailure('dispatchedAt');
  }
  const requestId = parseDispatchRequestId(record['requestId']);
  if (requestId === null) {
    return protocolFailure('requestId');
  }
  return daemonOk({ intentId, expectedRecordVersion, dispatchedAt, requestId });
}

function parseRetryAuthorization(value: unknown): RetryAuthorization | null {
  return parseWith(RetryAuthorizationSchema, value);
}

function parseCollisionArgs(record: Record<string, unknown>): DaemonResult<CollisionQueryRequest> {
  if (
    !hasOnlyKeys(record, ['candidateNaturalKeys', 'authorization']) ||
    !hasRequiredKeys(record, ['candidateNaturalKeys'])
  ) {
    return protocolFailure('args');
  }
  if (!Array.isArray(record['candidateNaturalKeys'])) {
    return protocolFailure('candidateNaturalKeys');
  }
  if (record['candidateNaturalKeys'].length < 1 || record['candidateNaturalKeys'].length > 32) {
    return protocolFailure('candidateNaturalKeys');
  }
  const candidateNaturalKeys: NaturalKey[] = [];
  const seen = new Set<string>();
  for (const candidate of record['candidateNaturalKeys']) {
    const naturalKey = parseWith(NaturalKeySchema, candidate);
    if (naturalKey === null || seen.has(naturalKey)) {
      return protocolFailure('candidateNaturalKeys');
    }
    seen.add(naturalKey);
    candidateNaturalKeys.push(naturalKey);
  }
  let authorization: RetryAuthorization | undefined;
  if (
    Object.prototype.hasOwnProperty.call(record, 'authorization') &&
    record['authorization'] !== undefined
  ) {
    const parsed = parseRetryAuthorization(record['authorization']);
    if (parsed === null) {
      return protocolFailure('authorization');
    }
    authorization = parsed;
  }
  return daemonOk({
    candidateNaturalKeys,
    ...(authorization === undefined ? {} : { authorization }),
  });
}

function parseSupersedingArgs(
  record: Record<string, unknown>,
): DaemonResult<SupersedingIntentCommandRequest> {
  const required = [
    'authorization',
    'originalIntentId',
    'intentId',
    'operation',
    'surface',
    'agent',
    'payload',
    'targets',
    'createdAt',
  ] as const;
  if (!hasOnlyKeys(record, required) || !hasRequiredKeys(record, required)) {
    return protocolFailure('args');
  }
  const authorization = parseRetryAuthorization(record['authorization']);
  if (authorization === null) {
    return protocolFailure('authorization');
  }
  const originalIntentId = parseIdentifier(record['originalIntentId']);
  if (originalIntentId === null) {
    return protocolFailure('originalIntentId');
  }
  const intentId = parseIdentifier(record['intentId']);
  if (intentId === null) {
    return protocolFailure('intentId');
  }
  if (!isOneOf(record['operation'], INTENT_OPERATIONS)) {
    return protocolFailure('operation');
  }
  const operation: IntentOperation = record['operation'];
  if (!isOneOf(record['surface'], INTERCEPTION_SURFACES)) {
    return protocolFailure('surface');
  }
  const surface: InterceptionSurface = record['surface'];
  const agent: AgentIdentity | null = parseWith(AgentIdentitySchema, record['agent']);
  if (agent === null) {
    return protocolFailure('agent');
  }
  const payload: IntentPayload | null = parseWith(IntentPayloadSchema, record['payload']);
  if (payload === null) {
    return protocolFailure('payload');
  }
  if (
    !Array.isArray(record['targets']) ||
    record['targets'].length < 1 ||
    record['targets'].length > 32
  ) {
    return protocolFailure('targets');
  }
  const targets: Target[] = [];
  for (const target of record['targets']) {
    const parsed = parseWith(TargetSchema, target);
    if (parsed === null) {
      return protocolFailure('targets');
    }
    targets.push(parsed);
  }
  const createdAt = parseTimestamp(record['createdAt']);
  if (createdAt === null) {
    return protocolFailure('createdAt');
  }
  return daemonOk({
    authorization,
    originalIntentId,
    intentId,
    operation,
    surface,
    agent,
    payload,
    targets,
    createdAt,
  });
}

function parseResolution(value: unknown): ResolutionRecord | null {
  return parseWith(ResolutionRecordSchema, value);
}

function parseRetentionArgs(record: Record<string, unknown>): DaemonResult<RetentionPolicy> {
  if (
    !hasOnlyKeys(record, ['retainedAt', 'maxFailedSafeAgeDays', 'batchSize']) ||
    !hasRequiredKeys(record, ['retainedAt', 'maxFailedSafeAgeDays', 'batchSize'])
  ) {
    return protocolFailure('args');
  }
  const retainedAt = parseTimestamp(record['retainedAt']);
  if (retainedAt === null) {
    return protocolFailure('retainedAt');
  }
  const maxFailedSafeAgeDays = record['maxFailedSafeAgeDays'];
  if (
    typeof maxFailedSafeAgeDays !== 'number' ||
    !Number.isSafeInteger(maxFailedSafeAgeDays) ||
    maxFailedSafeAgeDays < 0
  ) {
    return protocolFailure('maxFailedSafeAgeDays');
  }
  const batchSize = record['batchSize'];
  if (
    typeof batchSize !== 'number' ||
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > LEDGER_LIMITS.maxRetentionBatchSize
  ) {
    return protocolFailure('batchSize');
  }
  return daemonOk({ retainedAt, maxFailedSafeAgeDays, batchSize });
}

type DaemonIpcArgsParser<Op extends DaemonIpcOperation> = (
  record: Record<string, unknown>,
) => DaemonResult<DaemonIpcArgsByOperation[Op]>;

const DAEMON_IPC_ARG_PARSERS: { [Op in DaemonIpcOperation]: DaemonIpcArgsParser<Op> } = {
  prepareIntent: (record) => {
    if (!hasOnlyKeys(record, ['candidate']) || !hasRequiredKeys(record, ['candidate'])) {
      return protocolFailure('args');
    }
    const candidate = parseIntentRecord(record['candidate']);
    return candidate.ok ? daemonOk({ candidate: candidate.value }) : protocolFailure('candidate');
  },
  recordDispatchStart: parseRecordDispatchStartArgs,
  commitDispatchedIntent: parseCommitArgs,
  markFailedSafe: parseCommitArgs,
  markUnknownOutcome: parseUnknownOutcomeArgs,
  recordInconclusiveProbe: (record) => parseEvidenceArgs(record, 'inconclusive'),
  reconcileCommit: (record) => parseEvidenceArgs(record, 'commit'),
  reconcileAbsent: (record) => parseEvidenceArgs(record, 'absence'),
  applyTargetEvidence: parseTargetEvidenceArgs,
  evaluateIntentCollision: parseCollisionArgs,
  getIntent: parseIntentIdArgs,
  listClaims: parseIntentIdArgs,
  status: parseNoArgs,
  heartbeat: parseNoArgs,
  requestHumanResolution: parseCommitArgs,
  resolveHuman: (record) => {
    if (
      !hasOnlyKeys(record, ['intentId', 'expectedRecordVersion', 'resolution', 'occurredAt']) ||
      !hasRequiredKeys(record, ['intentId', 'expectedRecordVersion', 'resolution', 'occurredAt'])
    ) {
      return protocolFailure('args');
    }
    const intentId = parseIdentifier(record['intentId']);
    if (intentId === null) {
      return protocolFailure('intentId');
    }
    const expectedRecordVersion = parseRecordVersion(record['expectedRecordVersion']);
    if (expectedRecordVersion === null) {
      return protocolFailure('expectedRecordVersion');
    }
    const resolution = parseResolution(record['resolution']);
    if (resolution === null) {
      return protocolFailure('resolution');
    }
    const occurredAt = parseTimestamp(record['occurredAt']);
    if (occurredAt === null) {
      return protocolFailure('occurredAt');
    }
    return daemonOk({ intentId, expectedRecordVersion, resolution, occurredAt });
  },
  registerRetryAuthorization: (record) => {
    if (!hasOnlyKeys(record, ['authorization']) || !hasRequiredKeys(record, ['authorization'])) {
      return protocolFailure('args');
    }
    const authorization = parseRetryAuthorization(record['authorization']);
    return authorization === null ? protocolFailure('authorization') : daemonOk({ authorization });
  },
  createSupersedingIntent: parseSupersedingArgs,
  runRecovery: (record) => {
    if (!hasOnlyKeys(record, ['recoveredAt']) || !hasRequiredKeys(record, ['recoveredAt'])) {
      return protocolFailure('args');
    }
    const recoveredAt = parseTimestamp(record['recoveredAt']);
    return recoveredAt === null ? protocolFailure('recoveredAt') : daemonOk({ recoveredAt });
  },
  runRetention: parseRetentionArgs,
  inspectIntegrity: parseNoArgs,
  describe: parseNoArgs,
  quiesce: parseTimeoutArgs,
  resume: parseNoArgs,
  reacquire: parseNoArgs,
  shutdown: parseTimeoutArgs,
};

function isDaemonIpcOperation(value: string): value is DaemonIpcOperation {
  return (DAEMON_IPC_OPERATIONS as readonly string[]).includes(value);
}

/**
 * Validates the single credential-bearing handshake frame. A well-formed but
 * wrong credential is an authentication decision for the Node transport; this
 * parser rejects only malformed handshake shapes.
 */
export function parseDaemonIpcHandshake(input: unknown): DaemonResult<DaemonIpcHandshake> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ['v', 'credential']) ||
    !hasRequiredKeys(input, ['v', 'credential'])
  ) {
    return protocolFailure('message');
  }
  if (input['v'] !== DAEMON_IPC_PROTOCOL_VERSION) {
    return protocolFailure('v');
  }
  if (
    typeof input['credential'] !== 'string' ||
    !CREDENTIAL_TEXT_PATTERN.test(input['credential'])
  ) {
    return protocolFailure('credential');
  }
  return daemonOk({ v: DAEMON_IPC_PROTOCOL_VERSION, credential: input['credential'] });
}

/**
 * Validates one post-handshake request against the facade selected by its
 * listener. Unknown and cross-role operations return
 * `E_DAEMON_OPERATION_NOT_FOUND`; malformed known operations return
 * `E_DAEMON_PROTOCOL`. Neither outcome invokes a facade.
 */
export function parseDaemonIpcRequest(
  input: unknown,
  role: DaemonIpcRole,
): DaemonResult<DaemonIpcParsedRequest> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ['v', 'id', 'operation', 'args']) ||
    !hasRequiredKeys(input, ['v', 'id', 'operation', 'args'])
  ) {
    return protocolFailure('message');
  }
  if (input['v'] !== DAEMON_IPC_PROTOCOL_VERSION) {
    return protocolFailure('v');
  }
  const id = parseRequestId(input['id']);
  if (id === null) {
    return protocolFailure('id');
  }
  if (
    typeof input['operation'] !== 'string' ||
    input['operation'].length === 0 ||
    input['operation'].length > 64
  ) {
    return protocolFailure('operation');
  }
  if (!isRecord(input['args'])) {
    return protocolFailure('args');
  }
  if (
    !isDaemonIpcOperation(input['operation']) ||
    !isDaemonIpcOperationForRole(input['operation'], role)
  ) {
    return operationNotFound();
  }
  const operation = input['operation'];
  const args = DAEMON_IPC_ARG_PARSERS[operation](input['args']);
  if (!args.ok) {
    return args;
  }
  const request = { v: DAEMON_IPC_PROTOCOL_VERSION, id, operation, args: args.value };
  return daemonOk(request as DaemonIpcParsedRequest);
}

function toErrorEnvelope(error: CoordinatorError): DaemonIpcErrorEnvelope {
  return {
    code: error.code,
    message: error.message,
    details: { ...error.details },
    agentActions: [...error.agentActions],
  };
}

/** Builds a successful IPC response without validating the operation value. */
export function daemonIpcSuccessResponse(id: string, value: unknown): DaemonIpcResponse {
  return { v: DAEMON_IPC_PROTOCOL_VERSION, id, result: { ok: true, value } };
}

/** Builds a bounded failure response from an existing coordinator error. */
export function daemonIpcFailureResponse(id: string, error: CoordinatorError): DaemonIpcResponse {
  return {
    v: DAEMON_IPC_PROTOCOL_VERSION,
    id,
    result: { ok: false, error: toErrorEnvelope(error) },
  };
}

/** Builds the ambiguous-outcome response used when an operation may have landed. */
export function daemonIpcUnknownOutcomeResponse(id: string): DaemonIpcResponse {
  const error: DaemonError = {
    code: 'E_DAEMON_OUTCOME_UNKNOWN',
    message:
      'the operation outcome is unknown; establish the actual state with a read before retrying',
    details: {},
    agentActions: [],
  };
  return {
    v: DAEMON_IPC_PROTOCOL_VERSION,
    id,
    outcome: 'UNKNOWN',
    error: toErrorEnvelope(error),
  };
}

const DAEMON_AGENT_ACTIONS: readonly AgentAction[] = [
  'await-retry',
  'await-human-resolution',
  'operator-action',
  'none',
];

function parseErrorEnvelope(input: unknown): DaemonIpcErrorEnvelope | null {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ['code', 'message', 'details', 'agentActions']) ||
    !hasRequiredKeys(input, ['code', 'message', 'details', 'agentActions'])
  ) {
    return null;
  }
  if (typeof input['code'] !== 'string') {
    return null;
  }
  const daemonCode = (DAEMON_ERROR_CODES as readonly string[]).includes(input['code']);
  if (!daemonCode && !isLedgerErrorCode(input['code'])) {
    return null;
  }
  const message = parseSafeMessage(input['message']);
  if (message === null) {
    return null;
  }
  if (!isRecord(input['details'])) {
    return null;
  }
  const detailEntries = Object.entries(input['details']);
  if (detailEntries.length > 8) {
    return null;
  }
  for (const [key, value] of detailEntries) {
    if (
      key.length === 0 ||
      key.length > 64 ||
      !SAFE_MESSAGE_PATTERN.test(key) ||
      typeof value !== 'string' ||
      value.length > 120 ||
      !SAFE_MESSAGE_PATTERN.test(value)
    ) {
      return null;
    }
  }
  const details = Object.fromEntries(detailEntries) as Record<string, string>;
  if (!Array.isArray(input['agentActions']) || input['agentActions'].length > 4) {
    return null;
  }
  const allowedActions: readonly string[] = daemonCode
    ? DAEMON_AGENT_ACTIONS
    : SCHEMA_AGENT_ACTIONS;
  const agentActions: string[] = [];
  for (const action of input['agentActions']) {
    if (typeof action !== 'string' || !allowedActions.includes(action)) {
      return null;
    }
    agentActions.push(action);
  }
  return { code: input['code'], message, details, agentActions };
}

/**
 * Validates the response envelope received by a client. Operation values are
 * deliberately not decoded here; E3.4 owns operation-specific response typing.
 */
export function parseDaemonIpcResponse(input: unknown): DaemonResult<DaemonIpcResponse> {
  if (!isRecord(input) || !hasRequiredKeys(input, ['v', 'id'])) {
    return protocolFailure('message');
  }
  if (input['v'] !== DAEMON_IPC_PROTOCOL_VERSION) {
    return protocolFailure('v');
  }
  let id: string;
  if (input['id'] === DAEMON_IPC_RESERVED_REQUEST_ID) {
    // The reserved id is carried only by the server's own bounded
    // handshake-failure frame; any other envelope with it is malformed.
    const result = input['result'];
    if (!isRecord(result) || result['ok'] !== false) {
      return protocolFailure('result');
    }
    id = DAEMON_IPC_RESERVED_REQUEST_ID;
  } else {
    const parsedId = parseRequestId(input['id']);
    if (parsedId === null) {
      return protocolFailure('id');
    }
    id = parsedId;
  }
  if (hasOnlyKeys(input, ['v', 'id', 'result'])) {
    if (!isRecord(input['result']) || !hasRequiredKeys(input['result'], ['ok'])) {
      return protocolFailure('result');
    }
    if (input['result']['ok'] === true) {
      if (
        !hasOnlyKeys(input['result'], ['ok', 'value']) ||
        !hasRequiredKeys(input['result'], ['ok', 'value'])
      ) {
        return protocolFailure('result');
      }
      return daemonOk({
        v: DAEMON_IPC_PROTOCOL_VERSION,
        id,
        result: { ok: true, value: input['result']['value'] },
      });
    }
    if (input['result']['ok'] === false) {
      if (
        !hasOnlyKeys(input['result'], ['ok', 'error']) ||
        !hasRequiredKeys(input['result'], ['ok', 'error'])
      ) {
        return protocolFailure('result');
      }
      const error = parseErrorEnvelope(input['result']['error']);
      return error === null
        ? protocolFailure('error')
        : daemonOk({ v: DAEMON_IPC_PROTOCOL_VERSION, id, result: { ok: false, error } });
    }
    return protocolFailure('result');
  }
  if (hasOnlyKeys(input, ['v', 'id', 'outcome', 'error'])) {
    if (input['outcome'] !== 'UNKNOWN') {
      return protocolFailure('outcome');
    }
    const error = parseErrorEnvelope(input['error']);
    if (error?.code !== 'E_DAEMON_OUTCOME_UNKNOWN') {
      return protocolFailure('error');
    }
    return daemonOk({ v: DAEMON_IPC_PROTOCOL_VERSION, id, outcome: 'UNKNOWN', error });
  }
  return protocolFailure('message');
}
