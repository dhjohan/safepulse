/**
 * Shared bounded JSON envelope serializers for `@safepulse/cli`.
 *
 * Pure module: no Node built-ins, no clock, no randomness, no I/O. Every
 * error message and detail entry is re-bounded to printable ASCII matching
 * the schema/ledger/daemon convention so raw argv, credentials, or upstream
 * text can never be echoed verbatim.
 */

import { DAEMON_IPC_PROTOCOL_VERSION } from '@safepulse/daemon';

export interface EnvelopeError {
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
  readonly agentActions: readonly string[];
}

const MAX_MESSAGE_LENGTH = 200;
const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_KEY_LENGTH = 64;
const MAX_DETAIL_VALUE_LENGTH = 120;
const PRINTABLE_ASCII_ONLY = /[^\x20-\x7E]/g;
const DETAIL_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

export function boundMessage(message: string): string {
  return message.replace(PRINTABLE_ASCII_ONLY, '?').slice(0, MAX_MESSAGE_LENGTH);
}

function boundDetail(key: string, value: string): readonly [string, string] {
  const boundedKey = boundMessage(key).slice(0, MAX_DETAIL_KEY_LENGTH);
  const safeKey = DETAIL_KEY_PATTERN.test(boundedKey) ? boundedKey : 'detail';
  return [safeKey, boundMessage(value).slice(0, MAX_DETAIL_VALUE_LENGTH)];
}

export function boundDetails(
  details: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const bounded: Record<string, string> = {};
  for (const [key, value] of Object.entries(details).slice(0, MAX_DETAIL_ENTRIES)) {
    const [safeKey, safeValue] = boundDetail(key, value);
    bounded[safeKey] = safeValue;
  }
  return bounded;
}

export function errorEnvelopeLine(id: string, error: EnvelopeError): string {
  return JSON.stringify({
    v: DAEMON_IPC_PROTOCOL_VERSION,
    id,
    result: {
      ok: false,
      error: {
        code: error.code,
        message: boundMessage(error.message),
        details: boundDetails(error.details),
        agentActions: error.agentActions,
      },
    },
  });
}

export function unknownOutcomeEnvelopeLine(id: string, error: EnvelopeError): string {
  return JSON.stringify({
    v: DAEMON_IPC_PROTOCOL_VERSION,
    id,
    outcome: 'UNKNOWN',
    error: {
      code: error.code,
      message: boundMessage(error.message),
      details: boundDetails(error.details),
      agentActions: error.agentActions,
    },
  });
}
