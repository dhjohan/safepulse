/**
 * Bounded daemon error codes and envelopes.
 *
 * `E_LEDGER_*` codes are re-exported from wherever they arise and are **never translated**
 * into a daemon code. A fence refusal is a different fault from "you are not ready", and
 * remapping one to the other sends an operator to the wrong remediation for their problem.
 */

import type { LedgerError } from '@safepulse/ledger';

export const DAEMON_ERROR_CODES = [
  /** The coordinator is not in a state that admits this operation. */
  'E_DAEMON_NOT_READY',
  /** An attempt is already in flight; a second would be a second owner. */
  'E_DAEMON_ALREADY_RUNNING',
  /** Settlement named a dispatch that is not currently outstanding. */
  'E_DAEMON_SETTLEMENT_NOT_OUTSTANDING',
  /** Quiescence or shutdown could not drain within its timeout. */
  'E_DAEMON_DISPATCHES_OUTSTANDING',
  /** A drain was cancelled before it settled; nothing was settled on the caller's behalf. */
  'E_DAEMON_DRAIN_ABANDONED',
  /** Configuration was rejected before anything was opened. */
  'E_DAEMON_CONFIG',
  /** An internal invariant was violated. Never a success. */
  'E_DAEMON_INVARIANT',
  /** The IPC credential was rejected. */
  'E_DAEMON_UNAUTHORIZED',
  /** An IPC message was malformed or violated the protocol. */
  'E_DAEMON_PROTOCOL',
  /** The operation is unknown or unavailable on this listener. */
  'E_DAEMON_OPERATION_NOT_FOUND',
  /** The daemon could not accept more work of this kind right now. */
  'E_DAEMON_OVERLOADED',
  /** The operation may have happened; its outcome is unknown. */
  'E_DAEMON_OUTCOME_UNKNOWN',
] as const;

export type DaemonErrorCode = (typeof DAEMON_ERROR_CODES)[number];

/** Anything a caller can act on without leaking internals. */
export type AgentAction = 'await-retry' | 'await-human-resolution' | 'operator-action' | 'none';

export interface DaemonError {
  readonly code: DaemonErrorCode;
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
  readonly agentActions: readonly AgentAction[];
}

export type DaemonResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: DaemonError };

export function daemonFailure(
  code: DaemonErrorCode,
  message: string,
  details: Readonly<Record<string, string>> = {},
  agentActions: readonly AgentAction[] = [],
): DaemonResult<never> {
  return { ok: false, error: { code, message, details, agentActions } };
}

export function daemonOk<T>(value: T): DaemonResult<T> {
  return { ok: true, value };
}

/**
 * The result the node facade returns.
 *
 * Refusals raised by the coordinator are `DaemonError`. A ledger operation that the
 * admission model allowed can still fail at the store, and its `E_LEDGER_*` code travels
 * through unchanged — an ownership refusal is never remapped into a daemon code. Callers
 * narrow on `code`; the `E_LEDGER_*` prefix identifies the ledger as the source.
 */
export type CoordinatorError = DaemonError | LedgerError;
export type CoordinatorResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CoordinatorError };
