/**
 * Bounded primitive identifiers and the pure timestamp rules for contract v1.
 *
 * Nothing in this module reads the clock: timestamps arrive as already-produced
 * strings and are only parsed into ordering keys so that monotonicity can be
 * checked without a trusted source of time.
 */

import { z } from 'zod';

import { SCHEMA_LIMITS } from './constants.js';

/** Identifiers: no slashes, no angle brackets, no whitespace, no CRLF. */
export const IDENTIFIER_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;

/** Natural keys are structured tokens, never URLs or shell fragments. */
export const NATURAL_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;

/** Separator-free-natural-key rejection: no traversal and no URL authority. */
export const NATURAL_KEY_FORBIDDEN_SEQUENCES = ['//', '..'] as const;

/** Hexadecimal SHA-256 digests only; raw material never enters the ledger. */
export const SHA256_REGEX = /^[a-f0-9]{64}$/;

/** UTC RFC 3339 timestamps: uppercase separators and a mandatory `Z`. */
export const TIMESTAMP_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

/** Calendar support for the pure timestamp parser. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const NANOS_PER_DAY = 86_400_000_000_000n;
const NANOS_PER_SECOND = 1_000_000_000n;

/** Identifiers are bounded on both ends and cannot contain separators. */
export const IdentifierSchema = z
  .string()
  .min(SCHEMA_LIMITS.identifierMinLength)
  .max(SCHEMA_LIMITS.identifierMaxLength)
  .regex(IDENTIFIER_REGEX);

export type Identifier = z.infer<typeof IdentifierSchema>;

export const EvidenceReferenceSchema = z
  .string()
  .min(SCHEMA_LIMITS.identifierMinLength)
  .max(SCHEMA_LIMITS.evidenceReferenceMaxLength)
  .regex(IDENTIFIER_REGEX);

export type EvidenceReference = z.infer<typeof EvidenceReferenceSchema>;

/** Natural keys name the real-world object being mutated. */
export const NaturalKeySchema = z
  .string()
  .min(SCHEMA_LIMITS.naturalKeyMinLength)
  .max(SCHEMA_LIMITS.naturalKeyMaxLength)
  .regex(NATURAL_KEY_REGEX)
  .refine(
    (value) => !NATURAL_KEY_FORBIDDEN_SEQUENCES.some((sequence) => value.includes(sequence)),
    'natural keys must not contain traversal or URL authority sequences',
  );

export type NaturalKey = z.infer<typeof NaturalKeySchema>;

/** Bounded free text that is safe to persist and to quote in a report. */
export const SafeMessageSchema = z
  .string()
  .max(SCHEMA_LIMITS.safeMessageMaxLength)
  .regex(/^[\x20-\x7E]*$/);

export type SafeMessage = z.infer<typeof SafeMessageSchema>;

/** Operator-authored justification text with a larger but still bounded size. */
export const JustificationSchema = z
  .string()
  .min(1)
  .max(SCHEMA_LIMITS.justificationMaxLength)
  .regex(/^[\x20-\x7E]*$/);

export type Justification = z.infer<typeof JustificationSchema>;

/** Digest of a payload that was stored or redacted before persistence. */
export const Sha256DigestSchema = z.string().regex(SHA256_REGEX);

export type Sha256Digest = z.infer<typeof Sha256DigestSchema>;

/** Upstream resource identifier: adapter-owned, opaque, and URL-free. */
export const UpstreamResourceIdSchema = z
  .string()
  .min(1)
  .max(SCHEMA_LIMITS.evidenceReferenceMaxLength)
  .regex(NATURAL_KEY_REGEX)
  .refine(
    (value) => !NATURAL_KEY_FORBIDDEN_SEQUENCES.some((sequence) => value.includes(sequence)),
    'upstream resource identifiers must not contain traversal sequences',
  );

export type UpstreamResourceId = z.infer<typeof UpstreamResourceIdSchema>;

/** HTTP status codes carry no body, so only the code number is representable. */
export const UpstreamStatusCodeSchema = z.number().int().min(100).max(599);

export type UpstreamStatusCode = z.infer<typeof UpstreamStatusCodeSchema>;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

/**
 * Days between 1970-01-01 and the given civil date, using the civil-from-days
 * algorithm so the calculation stays pure and locale independent.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(shiftedYear / 400);
  const yearOfEra = shiftedYear - era * 400;
  const monthOfYear = (month + 9) % 12;
  const dayOfYear = Math.floor((153 * monthOfYear + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** Nanosecond ordering key for an RFC 3339 UTC timestamp. */
export type TimestampOrderingKey = bigint;

/**
 * Parses a UTC RFC 3339 timestamp into a monotonic ordering key, or returns
 * null when the value is malformed or not a real calendar instant.
 */
export function parseTimestampOrderingKey(value: string): TimestampOrderingKey | null {
  const match = TIMESTAMP_REGEX.exec(value);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7];

  if (year < 1970) {
    return null;
  }
  if (month < 1 || month > 12) {
    return null;
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const wholeSeconds =
    BigInt(daysFromCivil(year, month, day)) * NANOS_PER_DAY +
    BigInt(hour) * 3600n * NANOS_PER_SECOND +
    BigInt(minute) * 60n * NANOS_PER_SECOND +
    BigInt(second) * NANOS_PER_SECOND;

  if (fraction === undefined) {
    return wholeSeconds;
  }
  const nanos = BigInt(`${fraction}${'0'.repeat(9 - fraction.length)}`);
  return wholeSeconds + nanos;
}

/** UTC RFC 3339 timestamps are the only accepted representation. */
export const UtcTimestampSchema = z
  .string()
  .regex(TIMESTAMP_REGEX)
  .refine(
    (value) => parseTimestampOrderingKey(value) !== null,
    'timestamps must be real UTC RFC 3339 calendar instants',
  );

export type UtcTimestamp = z.infer<typeof UtcTimestampSchema>;

/** True when `value` is a valid UTC RFC 3339 timestamp. */
export function isUtcTimestamp(value: unknown): value is UtcTimestamp {
  return typeof value === 'string' && parseTimestampOrderingKey(value) !== null;
}

/** True when `candidate` is the same instant as, or later than, `previous`. */
export function isTimestampNotBefore(candidate: string, previous: string): boolean {
  const candidateKey = parseTimestampOrderingKey(candidate);
  const previousKey = parseTimestampOrderingKey(previous);
  if (candidateKey === null || previousKey === null) {
    return false;
  }
  return candidateKey >= previousKey;
}
