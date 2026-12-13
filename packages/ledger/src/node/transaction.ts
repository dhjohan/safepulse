/**
 * Transaction control for the SQLite ledger.
 *
 * Extracted from the storage core for one reason: the commit boundary is the
 * point where a durability bug is most expensive and least visible, and it cannot
 * be exercised through the public API. Isolating it lets a test substitute an
 * executor whose `COMMIT` fails and assert that no success is ever reported.
 *
 * The rules enforced here:
 *
 * - a failed statement rolls the whole transaction back;
 * - a failed commit never returns success;
 * - a rollback failure never replaces the primary failure;
 * - no engine exception text escapes; the caller's mapper produces the envelope.
 *
 * Node-only module. Reachable from `@safepulse/ledger/node` only.
 */

import type { LedgerError, LedgerResult } from '../errors.js';

/** The minimum engine surface transaction control needs. */
export interface TransactionExecutor {
  /** Runs a statement. `BEGIN IMMEDIATE`, `COMMIT`, and `ROLLBACK` go here. */
  exec(sql: string): unknown;
}

/** Maps an engine exception to a bounded envelope without copying its text. */
export type EngineErrorMapper = (error: unknown) => LedgerError;

/**
 * Runs `work` inside `BEGIN IMMEDIATE`, committing only on a successful result.
 *
 * `work` returns a `LedgerResult` rather than throwing, so a domain failure is a
 * rollback with the caller's own error preserved, not a caught exception.
 */
export interface TransactionOptions {
  /**
   * Runs after the body succeeded and before `COMMIT`, inside the write lock.
   *
   * This is where ownership is re-checked: `BEGIN IMMEDIATE` guarantees no successor
   * can change the lease between this hook and the commit, so a writer that lost its
   * lease cannot land a write after being fenced out.
   */
  readonly beforeCommit?: () => LedgerError | null;

  /**
   * Runs only after a successful `COMMIT`.
   *
   * The pre-commit hook decides whether the transaction may land; this one observes that it
   * did. Anything that must not happen on rollback belongs here - process-local bookkeeping
   * about a renewal, for instance, which must not advance if the statement that renewed it
   * was rolled back with the rest of the transaction.
   */
  readonly afterCommit?: () => void;
}

export function runInImmediateTransaction<T>(
  executor: TransactionExecutor,
  work: () => LedgerResult<T>,
  mapError: EngineErrorMapper,
  options?: TransactionOptions,
): LedgerResult<T> {
  try {
    executor.exec('BEGIN IMMEDIATE');
  } catch (error) {
    return { ok: false, error: mapError(error) };
  }

  let result: LedgerResult<T>;
  try {
    result = work();
  } catch (error) {
    rollbackQuietly(executor);
    return { ok: false, error: mapError(error) };
  }

  if (!result.ok) {
    rollbackQuietly(executor);
    return result;
  }

  if (options?.beforeCommit !== undefined) {
    let fence: LedgerError | null;
    try {
      fence = options.beforeCommit();
    } catch (error) {
      rollbackQuietly(executor);
      return { ok: false, error: mapError(error) };
    }
    if (fence !== null) {
      rollbackQuietly(executor);
      return { ok: false, error: fence };
    }
  }

  try {
    executor.exec('COMMIT');
  } catch (error) {
    // A commit that fails is not a success, even though `work` returned one: the
    // write may or may not have reached the journal. Reporting the bounded error
    // is the only conservative answer.
    rollbackQuietly(executor);
    return { ok: false, error: mapError(error) };
  }

  // Only now is the write durable, so only now is it safe to record it locally.
  options?.afterCommit?.();
  return result;
}

/**
 * Rolls back after a failure.
 *
 * A rollback can legitimately fail when the engine already aborted the
 * transaction, so the secondary failure is discarded: the primary failure is the
 * one the caller needs to see.
 */
function rollbackQuietly(executor: TransactionExecutor): void {
  try {
    executor.exec('ROLLBACK');
  } catch {
    // Intentionally ignored: the original failure is the reported one.
  }
}
