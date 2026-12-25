/**
 * The versioned SafePulse intent record model.
 *
 * A record is JSON-compatible metadata about an intended external mutation. It
 * deliberately stores no raw material: no argv, no environment, no headers, no
 * cookies, no request or response bodies, no connection strings, and no
 * unredacted output. Anything that cannot be represented by these strict
 * schemas is rejected instead of silently dropped.
 */

import { z } from 'zod';

import {
  ABSENCE_CLASSIFICATIONS,
  EVIDENCE_PROVENANCE,
  INCONCLUSIVE_REASONS,
  INCONCLUSIVE_REASONS_WITHOUT_UPSTREAM_STATUS,
  INTENT_ADAPTERS,
  INTENT_OPERATIONS,
  INTENT_SCHEMA_VERSION,
  INTENT_STATES,
  INTERCEPTION_SURFACES,
  REDACTION_POLICY_VERSION,
  SCHEMA_LIMITS,
  STATE_REASON_CODES,
  RESOLUTION_OUTCOMES,
} from './constants.js';
import {
  type DomainResult,
  createSchemaError,
  createValidationError,
  failure,
  ok,
} from './errors.js';
import {
  EvidenceReferenceSchema,
  IdentifierSchema,
  isTimestampNotBefore,
  JustificationSchema,
  NaturalKeySchema,
  SafeMessageSchema,
  Sha256DigestSchema,
  UpstreamResourceIdSchema,
  UpstreamStatusCodeSchema,
  UtcTimestampSchema,
} from './identifiers.js';
import { deriveIntentStateFromTargets } from './targets.js';

/** Intent lifecycle states, shared by records, transitions, and contracts. */
export const IntentStateSchema = z.enum(INTENT_STATES);

/** Field names that must never reach the ledger, at any nesting depth. */
export const FORBIDDEN_RECORD_FIELDS = [
  'argv',
  'args',
  'env',
  'environ',
  'environment',
  'headers',
  'cookies',
  'cookie',
  'authorization',
  'body',
  'request',
  'response',
  'rawrequest',
  'rawresponse',
  'connectionstring',
  'connectionstrings',
  'password',
  'secret',
  'token',
  'accesstoken',
  'credentials',
  'stdout',
  'stderr',
  'rawoutput',
  'metadata',
  'extra',
  'extras',
  'labels',
  'annotations',
  'tags',
] as const;

/** Nested inputs deeper than this are rejected before recursing further. */
const MAX_FORBIDDEN_SCAN_DEPTH = 16;

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !isUnknownArray(value);
}

function isForbiddenFieldName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return FORBIDDEN_RECORD_FIELDS.some((field) => field === normalized);
}

/** Outcome of the raw-material scan performed before contract parsing. */
export interface ForbiddenFieldScan {
  readonly key: string | null;
  readonly exceededDepth: boolean;
}

/**
 * Walks an unknown input looking for field names that must never be persisted.
 * The walk is depth bounded so a hostile input cannot force deep recursion.
 */
export function scanForForbiddenFields(value: unknown): ForbiddenFieldScan {
  const stack: { readonly value: unknown; readonly depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined) {
      continue;
    }
    const { value: current, depth } = next;
    if (depth > MAX_FORBIDDEN_SCAN_DEPTH) {
      return { key: null, exceededDepth: true };
    }
    if (isUnknownArray(current)) {
      for (const entry of current) {
        stack.push({ value: entry, depth: depth + 1 });
      }
      continue;
    }
    if (!isPlainObject(current)) {
      continue;
    }
    for (const [key, child] of Object.entries(current)) {
      if (isForbiddenFieldName(key)) {
        return { key, exceededDepth: false };
      }
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return { key: null, exceededDepth: false };
}

/** Who or what produced the intent. */
export const AgentIdentitySchema = z.strictObject({
  identityId: IdentifierSchema,
  identityKind: z.enum(['agent', 'operator', 'system']),
  displayName: SafeMessageSchema.nullable(),
});

export type AgentIdentity = z.infer<typeof AgentIdentitySchema>;

/**
 * How a payload was treated before persistence. Only these fields exist: no
 * raw payload, no unredacted output, no connection strings.
 */
export const IntentPayloadSchema = z.discriminatedUnion('storage', [
  z.strictObject({
    storage: z.literal('none'),
    sha256: Sha256DigestSchema,
  }),
  z.strictObject({
    storage: z.literal('redacted'),
    sha256: Sha256DigestSchema,
    redactionPolicyVersion: z.literal(REDACTION_POLICY_VERSION),
  }),
]);

export type IntentPayload = z.infer<typeof IntentPayloadSchema>;

/** Dispatch metadata. Raw arguments never appear here. */
export const DispatchRecordSchema = z.strictObject({
  dispatchedAt: UtcTimestampSchema,
  adapter: z.enum(INTENT_ADAPTERS),
  surface: z.enum(INTERCEPTION_SURFACES),
});

export type DispatchRecord = z.infer<typeof DispatchRecordSchema>;

/** Machine-readable state reason plus bounded free-text detail. */
export const StateReasonSchema = z.strictObject({
  code: z.enum(STATE_REASON_CODES),
  detail: SafeMessageSchema.nullable(),
});

export type StateReason = z.infer<typeof StateReasonSchema>;

/** An anchor is a pre-dispatch observation that distinguishes this attempt. */
export const AnchorReferenceSchema = EvidenceReferenceSchema;

/** Evidence that a mutation landed upstream. */
export const CommitEvidenceSchema = z.strictObject({
  evidenceId: IdentifierSchema,
  kind: z.literal('commit'),
  adapter: z.enum(INTENT_ADAPTERS),
  observedAt: UtcTimestampSchema,
  evidenceDigest: Sha256DigestSchema,
  upstreamResourceId: UpstreamResourceIdSchema.nullable(),
  provenance: z.enum(EVIDENCE_PROVENANCE),
  anchorRef: EvidenceReferenceSchema.nullable(),
});

export type CommitEvidence = z.infer<typeof CommitEvidenceSchema>;

/** Evidence that a mutation did not land upstream. */
export const AbsenceEvidenceSchema = z.strictObject({
  evidenceId: IdentifierSchema,
  kind: z.literal('absence'),
  adapter: z.enum(INTENT_ADAPTERS),
  probedAt: UtcTimestampSchema,
  absenceClassification: z.enum(ABSENCE_CLASSIFICATIONS),
  evidenceDigest: Sha256DigestSchema,
  anchorRef: EvidenceReferenceSchema.nullable(),
});

export type AbsenceEvidence = z.infer<typeof AbsenceEvidenceSchema>;

/**
 * Inconclusive probe evidence. This kind never proves absence and never proves
 * a commit; it can only leave the intent unknown or escalate it.
 */
export const InconclusiveEvidenceSchema = z
  .strictObject({
    evidenceId: IdentifierSchema,
    kind: z.literal('inconclusive'),
    adapter: z.enum(INTENT_ADAPTERS),
    probedAt: UtcTimestampSchema,
    reason: z.enum(INCONCLUSIVE_REASONS),
    upstreamStatus: UpstreamStatusCodeSchema.nullable(),
    anchorRef: EvidenceReferenceSchema.nullable(),
  })
  .refine(
    (evidence) =>
      evidence.upstreamStatus === null ||
      !INCONCLUSIVE_REASONS_WITHOUT_UPSTREAM_STATUS.some((reason) => reason === evidence.reason),
    'upstream status is only representable for reasons that carry a response',
  );

export type InconclusiveEvidence = z.infer<typeof InconclusiveEvidenceSchema>;

/** Any read-only reconciliation evidence item. */
export const ReconciliationEvidenceSchema = z.discriminatedUnion('kind', [
  CommitEvidenceSchema,
  AbsenceEvidenceSchema,
  InconclusiveEvidenceSchema,
]);

export type ReconciliationEvidence = z.infer<typeof ReconciliationEvidenceSchema>;

/** Timestamp a piece of evidence was produced, regardless of its kind. */
export function evidenceTimestamp(evidence: ReconciliationEvidence): string {
  return evidence.kind === 'commit' ? evidence.observedAt : evidence.probedAt;
}

/** A single real-world object an intent mutates. */
export const TargetSchema = z.strictObject({
  targetId: IdentifierSchema,
  naturalKey: NaturalKeySchema,
  targetState: IntentStateSchema,
  payloadSha256: Sha256DigestSchema.nullable(),
  anchorRef: EvidenceReferenceSchema.nullable(),
  evidenceRefs: z.array(EvidenceReferenceSchema).max(SCHEMA_LIMITS.maxTargetEvidenceRefs),
});

export type Target = z.infer<typeof TargetSchema>;

/** Operator resolution of an unknown or escalated intent. */
export const ResolutionRecordSchema = z.strictObject({
  resolutionId: IdentifierSchema,
  operatorId: IdentifierSchema,
  resolvedAt: UtcTimestampSchema,
  outcome: z.enum(RESOLUTION_OUTCOMES),
  justification: JustificationSchema.nullable(),
  evidenceRefs: z.array(EvidenceReferenceSchema).max(SCHEMA_LIMITS.maxTargetEvidenceRefs),
});

export type ResolutionRecord = z.infer<typeof ResolutionRecordSchema>;

/** Human authorization that permits a superseding intent to be created. */
export const RetryAuthorizationSchema = z.strictObject({
  authorizationId: IdentifierSchema,
  originalIntentId: IdentifierSchema,
  originalTargetNaturalKeys: z
    .array(NaturalKeySchema)
    .min(1)
    .max(SCHEMA_LIMITS.maxTargetsPerIntent),
  operatorId: IdentifierSchema,
  authorizedAt: UtcTimestampSchema,
  justification: JustificationSchema.nullable(),
  supersedingIntentId: IdentifierSchema.nullable(),
});

export type RetryAuthorization = z.infer<typeof RetryAuthorizationSchema>;

/** The intent record itself. */
export const IntentRecordSchema = z
  .strictObject({
    version: z.literal(INTENT_SCHEMA_VERSION),
    intentId: IdentifierSchema,
    operation: z.enum(INTENT_OPERATIONS),
    surface: z.enum(INTERCEPTION_SURFACES),
    adapter: z.enum(INTENT_ADAPTERS),
    agent: AgentIdentitySchema,
    payload: IntentPayloadSchema,
    targets: z.array(TargetSchema).min(1).max(SCHEMA_LIMITS.maxTargetsPerIntent),
    state: IntentStateSchema,
    stateReason: StateReasonSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
    dispatch: DispatchRecordSchema.nullable(),
    supersedesIntentId: IdentifierSchema.nullable(),
    supersededByIntentId: IdentifierSchema.nullable(),
    retryAuthorization: RetryAuthorizationSchema.nullable(),
    evidence: z.array(ReconciliationEvidenceSchema).max(SCHEMA_LIMITS.maxEvidenceEntries),
    resolution: z.array(ResolutionRecordSchema).max(SCHEMA_LIMITS.maxResolutionEntries),
  })
  .superRefine((record, ctx) => {
    if (!isTimestampNotBefore(record.updatedAt, record.createdAt)) {
      ctx.addIssue({
        code: 'custom',
        message: 'updatedAt must not precede createdAt',
        path: ['updatedAt'],
      });
    }
    if (record.dispatch !== null) {
      if (!isTimestampNotBefore(record.dispatch.dispatchedAt, record.createdAt)) {
        ctx.addIssue({
          code: 'custom',
          message: 'dispatch must not precede creation',
          path: ['dispatch', 'dispatchedAt'],
        });
      }
      if (!isTimestampNotBefore(record.updatedAt, record.dispatch.dispatchedAt)) {
        ctx.addIssue({
          code: 'custom',
          message: 'record must not be updated before dispatch',
          path: ['updatedAt'],
        });
      }
      if (
        record.dispatch.adapter !== record.adapter ||
        record.dispatch.surface !== record.surface
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'dispatch metadata must match the intent adapter and surface',
          path: ['dispatch'],
        });
      }
    }
    if (
      (record.state === 'DISPATCHED' || record.state === 'COMMITTED') &&
      record.dispatch === null
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'dispatched and directly committed records require dispatch metadata',
        path: ['dispatch'],
      });
    }
    const aggregate = deriveIntentStateFromTargets(
      record.targets.map((target) => target.targetState),
    );
    if (
      aggregate.ok &&
      aggregate.value.state !== record.state &&
      record.stateReason.code !== 'HUMAN_RESOLVED'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'intent state must equal the aggregate target outcome',
        path: ['state'],
      });
    }
    if (
      record.stateReason.code === 'HUMAN_RESOLVED' &&
      record.resolution.at(-1)?.outcome !== record.state
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'a human aggregate override requires a matching resolution',
        path: ['resolution'],
      });
    }
    const evidenceIds = new Set(record.evidence.map((evidence) => evidence.evidenceId));
    if (evidenceIds.size !== record.evidence.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'evidence identifiers must be unique',
        path: ['evidence'],
      });
    }
    const targetIds = new Set(record.targets.map((target) => target.targetId));
    if (targetIds.size !== record.targets.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'target identifiers must be unique',
        path: ['targets'],
      });
    }
    const naturalKeys = new Set(record.targets.map((target) => target.naturalKey));
    if (naturalKeys.size !== record.targets.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'target natural keys must be unique within one intent',
        path: ['targets'],
      });
    }
    for (const [index, target] of record.targets.entries()) {
      for (const [refIndex, ref] of target.evidenceRefs.entries()) {
        const referencedEvidence = record.evidence.find((evidence) => evidence.evidenceId === ref);
        if (referencedEvidence === undefined) {
          ctx.addIssue({
            code: 'custom',
            message: 'target evidence reference does not resolve',
            path: ['targets', index, 'evidenceRefs', refIndex],
          });
          continue;
        }
        if (
          (referencedEvidence.kind !== 'inconclusive' || referencedEvidence.anchorRef !== null) &&
          (target.anchorRef === null || referencedEvidence.anchorRef !== target.anchorRef)
        ) {
          ctx.addIssue({
            code: 'custom',
            message: 'target evidence anchor does not match the target anchor',
            path: ['targets', index, 'evidenceRefs', refIndex],
          });
        }
      }
    }
    for (const [index, resolution] of record.resolution.entries()) {
      if (!isTimestampNotBefore(resolution.resolvedAt, record.createdAt)) {
        ctx.addIssue({
          code: 'custom',
          message: 'resolution must not predate intent creation',
          path: ['resolution', index, 'resolvedAt'],
        });
      }
      if (!isTimestampNotBefore(record.updatedAt, resolution.resolvedAt)) {
        ctx.addIssue({
          code: 'custom',
          message: 'resolution must not postdate the record update',
          path: ['resolution', index, 'resolvedAt'],
        });
      }
      for (const [refIndex, ref] of resolution.evidenceRefs.entries()) {
        if (!evidenceIds.has(ref)) {
          ctx.addIssue({
            code: 'custom',
            message: 'resolution evidence reference does not resolve',
            path: ['resolution', index, 'evidenceRefs', refIndex],
          });
        }
      }
    }
    if (record.supersedesIntentId !== null && record.retryAuthorization === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'a superseding intent requires its retry authorization',
        path: ['retryAuthorization'],
      });
    }
    if (record.retryAuthorization !== null) {
      if (record.retryAuthorization.originalIntentId === record.intentId) {
        ctx.addIssue({
          code: 'custom',
          message: 'a retry authorization references another intent',
          path: ['retryAuthorization', 'originalIntentId'],
        });
      }
      if (record.supersedesIntentId !== record.retryAuthorization.originalIntentId) {
        ctx.addIssue({
          code: 'custom',
          message: 'retry authorization must match the superseded intent',
          path: ['supersedesIntentId'],
        });
      }
      if (record.retryAuthorization.supersedingIntentId !== record.intentId) {
        ctx.addIssue({
          code: 'custom',
          message: 'retry authorization must name exactly one superseding intent',
          path: ['retryAuthorization', 'supersedingIntentId'],
        });
      }
    }
    for (const [index, evidence] of record.evidence.entries()) {
      if (!isTimestampNotBefore(evidenceTimestamp(evidence), record.createdAt)) {
        ctx.addIssue({
          code: 'custom',
          message: 'evidence must not predate intent creation',
          path: ['evidence', index],
        });
      }
      if (!isTimestampNotBefore(record.updatedAt, evidenceTimestamp(evidence))) {
        ctx.addIssue({
          code: 'custom',
          message: 'evidence must not postdate the record update',
          path: ['evidence', index],
        });
      }
      if (
        record.dispatch !== null &&
        !isTimestampNotBefore(evidenceTimestamp(evidence), record.dispatch.dispatchedAt)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'reconciliation evidence must not predate dispatch',
          path: ['evidence', index],
        });
      }
    }
  });

export type IntentRecord = z.infer<typeof IntentRecordSchema>;

/** Parses an unknown value into a validated intent record. */
export function parseIntentRecord(input: unknown): DomainResult<IntentRecord> {
  const scan = scanForForbiddenFields(input);
  if (scan.key !== null) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'record contains a field that must never be persisted',
        details: { field: scan.key.slice(0, SCHEMA_LIMITS.maxErrorDetailKeyLength) },
        agentActions: ['amend-intent'],
      }),
    );
  }
  if (scan.exceededDepth) {
    return failure(
      createSchemaError({
        code: 'E_SCHEMA_VALIDATION',
        message: 'record is nested too deeply to scan safely',
        agentActions: ['amend-intent'],
      }),
    );
  }
  const parsed = IntentRecordSchema.safeParse(input);
  if (!parsed.success) {
    return failure(createValidationError(parsed.error));
  }
  return ok(parsed.data);
}

/** True when an unknown value satisfies the intent record contract. */
export function isIntentRecord(input: unknown): input is IntentRecord {
  return parseIntentRecord(input).ok;
}
