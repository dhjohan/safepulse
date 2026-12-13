/**
 * The outstanding-dispatch set.
 *
 * The properties pinned here are the ones that make the set safe to depend on: it cannot
 * drift below the work actually in flight, a settle of something unknown reports that
 * instead of pretending, and a snapshot taken during a settlement is consistent.
 */

import { describe, expect, test } from 'vitest';

import { createOutstandingSet } from './outstanding.js';

function record(
  set: ReturnType<typeof createOutstandingSet>,
  intentId: string,
  requestId: string,
): void {
  const result = set.record({ intentId, requestId, startedAtMs: 1_000_000 });
  if (!result.ok) {
    throw new Error(`expected record to succeed, received ${result.reason}`);
  }
}

describe('outstanding set', () => {
  test('recording the same requestId twice is a conflict, not a duplicate', () => {
    const set = createOutstandingSet();
    record(set, 'intent-0001', 'req-0001');

    const second = set.record({
      intentId: 'intent-0001',
      requestId: 'req-0001',
      startedAtMs: 2_000_000,
    });

    expect(second.ok).toBe(false);
    expect(second.ok ? null : second.reason).toBe('DuplicateRequest');
    expect(set.count()).toBe(1);
  });

  test('the same requestId under a different intent is a different dispatch', () => {
    const set = createOutstandingSet();
    record(set, 'intent-0001', 'req-0001');
    record(set, 'intent-0002', 'req-0001');

    expect(set.count()).toBe(2);
  });

  test('settling an unknown entry removes nothing and reports it', () => {
    const set = createOutstandingSet();
    record(set, 'intent-0001', 'req-0001');

    expect(set.settle('intent-0002', 'req-0002')).toBe(false);
    expect(set.count()).toBe(1);
  });

  test('settling removes exactly the one entry', () => {
    const set = createOutstandingSet();
    record(set, 'intent-0001', 'req-0001');
    record(set, 'intent-0001', 'req-0002');

    expect(set.settle('intent-0001', 'req-0001')).toBe(true);
    expect(set.count()).toBe(1);
    expect(set.isOutstanding('intent-0001', 'req-0001')).toBe(false);
    expect(set.isOutstanding('intent-0001', 'req-0002')).toBe(true);
  });

  test('there is no way to clear the set, so it cannot under-report', () => {
    // Structural rather than behavioural: the surface has no bulk mutation. If one is added
    // this test is the place to argue about it.
    const set = createOutstandingSet();
    expect(Object.hasOwn(set, 'clear')).toBe(false);
    expect(Object.hasOwn(set, 'removeAll')).toBe(false);
  });

  test('a snapshot is ordered and independent of later mutation', () => {
    const set = createOutstandingSet();
    record(set, 'intent-0003', 'req-0001');
    record(set, 'intent-0001', 'req-0002');
    record(set, 'intent-0001', 'req-0001');

    const snapshot = set.snapshot();
    expect(snapshot.map((entry) => [entry.intentId, entry.requestId])).toEqual([
      ['intent-0001', 'req-0001'],
      ['intent-0001', 'req-0002'],
      ['intent-0003', 'req-0001'],
    ]);

    // Mutating afterwards must not change what a reader already holds.
    record(set, 'intent-0002', 'req-0009');
    expect(snapshot).toHaveLength(3);
    expect(set.snapshot()).toHaveLength(4);
  });

  test('isEmpty reflects a drain, not a count', () => {
    const set = createOutstandingSet();
    expect(set.isEmpty()).toBe(true);
    record(set, 'intent-0001', 'req-0001');
    expect(set.isEmpty()).toBe(false);
    set.settle('intent-0001', 'req-0001');
    expect(set.isEmpty()).toBe(true);
  });
});
