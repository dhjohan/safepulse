/**
 * Builders for the frozen contract documents.
 *
 * These functions are pure: they convert the validated schemas and the frozen
 * constants into plain JSON objects. Writing the artifacts to disk is a script
 * responsibility (`scripts/generate-contracts.mjs`), never production code.
 */

import { z } from 'zod';

import {
  CONTRACT_BASE_URI,
  INTENT_STATES,
  LEGAL_TRANSITIONS,
  SCHEMA_LIMITS,
  STATE_REASON_CODES,
  TERMINAL_INTENT_STATES,
} from './constants.js';
import { SafeMessageSchema, UtcTimestampSchema } from './identifiers.js';
import { IntentRecordSchema } from './records.js';
import { TARGET_AGGREGATE_PRECEDENCE } from './targets.js';

/** A generated contract document as a plain JSON-compatible object. */
export type ContractJsonSchema = Record<string, unknown>;

/** Intent states as a reusable schema, exported for the contract builders. */
export const IntentStateSchema = z.enum(INTENT_STATES);

/** A transition request as it appears at a trust boundary. */
export const TransitionRequestSchema = z.strictObject({
  fromState: IntentStateSchema,
  toState: IntentStateSchema,
  occurredAt: UtcTimestampSchema,
  reasonCode: z.enum(STATE_REASON_CODES),
  reasonDetail: SafeMessageSchema.nullable(),
});

/** The JSON Schema dialect declared by generated documents. */
export const CONTRACT_JSON_SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';

/** Serializes a contract document the way the generator writes it. */
export function serializeContractDocument(document: ContractJsonSchema): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Builds the intent record contract document. */
export function buildIntentV1JsonSchema(): ContractJsonSchema {
  const body = z.toJSONSchema(IntentRecordSchema, {
    target: 'draft-2020-12',
    io: 'input',
  });
  return {
    ...body,
    $id: `${CONTRACT_BASE_URI}intent-v1.schema.json`,
    title: 'SafePulse intent record contract version 1',
    description:
      'Versioned metadata about one intended external mutation. Records carry no raw payload, no credentials, and no arbitrary metadata bags. Reconciliation and resolution fields are read-only observations plus bounded references.',
  };
}

/** Builds the intent state transition contract document. */
export function buildTransitionV1JsonSchema(): ContractJsonSchema {
  const body = z.toJSONSchema(TransitionRequestSchema, {
    target: 'draft-2020-12',
    io: 'input',
  });
  return {
    ...body,
    $id: `${CONTRACT_BASE_URI}transition-v1.schema.json`,
    title: 'SafePulse intent state transition contract version 1',
    description:
      'The frozen legal transition matrix for intent contract version 1. A transition is legal only when the matrix permits the pair; timestamp monotonicity and evidence requirements are enforced separately and are documented in docs/contracts/intent-v1.md.',
    'x-safepulse': {
      schemaVersion: 1,
      states: [...INTENT_STATES],
      terminalStates: [...TERMINAL_INTENT_STATES],
      legalTransitions: { ...LEGAL_TRANSITIONS },
      targetAggregatePrecedence: [...TARGET_AGGREGATE_PRECEDENCE],
      evidenceBound: SCHEMA_LIMITS.maxEvidenceEntries,
    },
  };
}

/** Every generated contract document in deterministic order. */
export interface ContractDocument {
  readonly id: string;
  readonly fileName: string;
  readonly build: () => ContractJsonSchema;
}

export const CONTRACT_DOCUMENTS: readonly ContractDocument[] = [
  {
    id: 'safepulse.intent.v1',
    fileName: 'intent-v1.schema.json',
    build: buildIntentV1JsonSchema,
  },
  {
    id: 'safepulse.transition.v1',
    fileName: 'transition-v1.schema.json',
    build: buildTransitionV1JsonSchema,
  },
];
