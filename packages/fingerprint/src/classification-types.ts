/**
 * Shared types for mutation classification version 1.
 *
 * Classification describes an intended side effect only. It is deliberately
 * disconnected from replay eligibility, natural keys, dispatch, and retry
 * authorization, which belong to the intent and future ledger contracts.
 */

import type { FingerprintSurface } from './constants.js';

export const CLASSIFICATION_VERSION = 1;

export const MUTATION_CLASSES = [
  'read-only',
  'local-mutating',
  'external-mutating',
  'ambiguous',
] as const;

export type MutationClass = (typeof MUTATION_CLASSES)[number];

export const CLASSIFICATION_REASON_CODES = [
  'MATCHED_RULE',
  'UNKNOWN_OPERATION',
  'UNSUPPORTED_ARGUMENTS',
  'ARBITRARY_EXECUTION',
  'AMBIGUOUS_RULE',
  'CONFLICTING_RULES',
  'MANIFEST_REQUIRED',
] as const;

export type ClassificationReasonCode = (typeof CLASSIFICATION_REASON_CODES)[number];

export interface MutationClassification {
  readonly classificationVersion: 1;
  readonly surface: FingerprintSurface;
  readonly mutationClass: MutationClass;
  readonly ruleId: string;
  readonly reasonCode: ClassificationReasonCode;
}

/** A caller-supplied trusted MCP tool classification. */
export interface McpToolClassification {
  readonly server: string;
  readonly toolName: string;
  readonly mutationClass: MutationClass;
  readonly ruleId: string;
}

/**
 * Trusted MCP semantics supplied by the caller. The pure package never reads
 * this manifest from disk, the environment, or the network.
 */
export interface McpClassificationManifest {
  readonly version: 1;
  readonly tools: readonly McpToolClassification[];
}

export interface ClassificationRequest {
  readonly surface: FingerprintSurface;
  readonly payload: unknown;
  readonly mcpManifest?: McpClassificationManifest;
}

export function classification(
  surface: FingerprintSurface,
  mutationClass: MutationClass,
  ruleId: string,
  reasonCode: ClassificationReasonCode,
): MutationClassification {
  return {
    classificationVersion: CLASSIFICATION_VERSION,
    surface,
    mutationClass,
    ruleId,
    reasonCode,
  };
}
