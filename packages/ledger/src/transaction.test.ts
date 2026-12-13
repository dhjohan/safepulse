/**
 * Commit-boundary behaviour.
 *
 * This is the one place where a durability bug is both most expensive and least
 * observable: a commit that fails after the body succeeded must never be reported
 * as durable. It cannot be exercised through the public API, so the transaction
 * control is tested directly with a substituted executor.
 *
 * The fake executor lives in this test file, not in the adapter: the adapter is
 * under a lint rule that forbids `throw`, precisely so production code cannot
 * signal failure by throwing.
 */

import { describe, expect, test } from 'vitest';

import { createLedgerError } from './errors.js';
import type { LedgerResult } from './errors.js';
import { runInImmediateTransaction, type TransactionExecutor } from './node/transaction.js';

const ok = <T>(value: T): LedgerResult<T> => ({ ok: true, value });
const failure = <T>(error: ReturnType<typeof createLedgerError>): LedgerResult<T> => ({
  ok: false,
  error,
});

const mapError = (): ReturnType<typeof createLedgerError> =>
  createLedgerError({
    code: 'E_LEDGER_IO',
    message: 'the ledger could not complete a storage operation',
  });

interface Recorded {
  readonly executed: string[];
}

/** Records every statement and can be told which one to fail. */
function executor(options?: {
  readonly failOn?: string;
  readonly leaveTransactionOpen?: boolean;
}): TransactionExecutor & { readonly recorded: Recorded } {
  const executed: string[] = [];
  return {
    recorded: { executed },
    exec(sql: string): void {
      if (options?.failOn !== undefined && sql.startsWith(options.failOn)) {
        throw Object.assign(new Error('injected failure'), { code: 'SQLITE_IOERR' });
      }
      executed.push(sql);
    },
  };
}

describe('immediate transaction control', () => {
  test('a successful body commits and returns its value', () => {
    const db = executor();
    const result = runInImmediateTransaction(db, () => ok('stored'), mapError);

    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toBe('stored');
    expect(db.recorded.executed).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });

  test('a domain failure rolls back and keeps the caller error', () => {
    const db = executor();
    const domainError = createLedgerError({
      code: 'E_ALREADY_COMMITTED',
      message: 'candidate intent collides with an existing target outcome',
    });
    const result = runInImmediateTransaction(db, () => failure(domainError), mapError);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_ALREADY_COMMITTED');
    }
    expect(db.recorded.executed).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  test('a failed commit never reports success', () => {
    const db = executor({ failOn: 'COMMIT' });
    const result = runInImmediateTransaction(db, () => ok('stored'), mapError);

    // The body succeeded, so a naive implementation would return success here.
    // The write may or may not have reached the journal, so the only
    // conservative answer is a bounded failure.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }
    expect(db.recorded.executed).toContain('BEGIN IMMEDIATE');
    expect(db.recorded.executed).toContain('ROLLBACK');
  });

  test('an after-commit hook runs only after a successful COMMIT', () => {
    const db = executor();
    const order: string[] = [];

    const result = runInImmediateTransaction(
      db,
      () => {
        order.push('body');
        return ok('stored');
      },
      mapError,
      {
        beforeCommit: () => {
          order.push('beforeCommit');
          return null;
        },
        afterCommit: () => {
          order.push('afterCommit');
        },
      },
    );

    expect(result.ok).toBe(true);
    // The ordering is the contract: the hook observes a durable write, so it must not run
    // before COMMIT has been issued.
    expect(order).toEqual(['body', 'beforeCommit', 'afterCommit']);
    expect(db.recorded.executed).toContain('COMMIT');
  });

  test('an after-commit hook never runs when the transaction rolls back', () => {
    const cases: readonly {
      readonly label: string;
      readonly db: TransactionExecutor;
      readonly run: () => LedgerResult<string>;
    }[] = [
      {
        label: 'domain failure',
        db: executor(),
        run: () => failure<string>(mapError()),
      },
      {
        label: 'failed commit',
        db: executor({ failOn: 'COMMIT' }),
        run: () => ok('stored'),
      },
      {
        label: 'fence rejection',
        db: executor(),
        run: () => ok('stored'),
      },
    ];

    for (const testCase of cases) {
      let published = 0;
      const result = runInImmediateTransaction(testCase.db, testCase.run, mapError, {
        beforeCommit: () => (testCase.label === 'fence rejection' ? mapError() : null),
        afterCommit: () => {
          published += 1;
        },
      });

      // Publishing a write the database rolled back is how process-local bookkeeping drifts
      // from the row: a renewal applied here would outlive the statement that produced it.
      expect(result.ok, testCase.label).toBe(false);
      expect(published, testCase.label).toBe(0);
    }
  });

  test('a failed begin maps to a bounded error and runs no body', () => {
    const db = executor({ failOn: 'BEGIN IMMEDIATE' });
    let ran = false;
    const result = runInImmediateTransaction(
      db,
      () => {
        ran = true;
        return ok('stored');
      },
      mapError,
    );

    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }
  });

  test('a body that throws rolls back instead of leaking the exception', () => {
    const db = executor();
    const result = runInImmediateTransaction(
      db,
      () => {
        throw Object.assign(new Error('engine exploded'), { code: 'SQLITE_IOERR' });
      },
      mapError,
    );

    expect(result.ok).toBe(false);
    expect(db.recorded.executed).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  test('a rollback failure does not replace the primary failure', () => {
    const executed: string[] = [];
    const db: TransactionExecutor = {
      exec(sql: string): void {
        executed.push(sql);
        if (sql.startsWith('ROLLBACK')) {
          throw Object.assign(new Error('already aborted'), { code: 'SQLITE_ERROR' });
        }
        if (sql.startsWith('COMMIT')) {
          throw Object.assign(new Error('commit failed'), { code: 'SQLITE_IOERR' });
        }
      },
    };

    const result = runInImmediateTransaction(db, () => ok('stored'), mapError);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // The commit failure is what the caller needs; the rollback failure is noise.
      expect(result.error.code).toBe('E_LEDGER_IO');
      expect(result.error.message).toBe('the ledger could not complete a storage operation');
    }
  });

  test('no engine text reaches the bounded envelope', () => {
    const db = executor({ failOn: 'COMMIT' });
    const result = runInImmediateTransaction(db, () => ok('stored'), mapError);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      const serialized = JSON.stringify(result.error);
      expect(serialized).not.toContain('injected failure');
      expect(serialized).not.toContain('SQLITE_IOERR');
      expect(serialized).not.toContain('COMMIT');
    }
  });
});
