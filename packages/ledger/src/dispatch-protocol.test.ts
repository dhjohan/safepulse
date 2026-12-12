/**
 * Dispatch protocol conformance.
 *
 * The ordering is the safety property, so it is asserted rather than trusted.
 * These tests lock the step order and the recovery obligation that follows from
 * an unfinished record.
 */

import { describe, expect, test } from 'vitest';

import { INTENT_STATES } from '@safepulse/schema';

import {
  DISPATCH_PROTOCOL_STEPS,
  mayInvokeExternalMutation,
  requiresRecovery,
  UNFINISHED_DISPATCH_STATES,
} from './dispatch-protocol.js';

describe('dispatch ordering', () => {
  test('prepare commits before dispatch start, which precedes invocation', () => {
    expect([...DISPATCH_PROTOCOL_STEPS]).toEqual([
      'PREPARE_INTENT_COMMITTED',
      'DISPATCH_START_COMMITTED',
      'EXTERNAL_MUTATION_INVOKED',
      'TERMINAL_TRANSITION_COMMITTED',
    ]);
  });

  test('the external mutation may not be invoked before dispatch is committed', () => {
    expect(mayInvokeExternalMutation('PREPARE_INTENT_COMMITTED')).toBe(false);
    expect(mayInvokeExternalMutation('DISPATCH_START_COMMITTED')).toBe(true);
  });

  test('invocation is not a durability step of its own', () => {
    // The protocol is about what is committed, not what was attempted.
    expect([...DISPATCH_PROTOCOL_STEPS].includes('EXTERNAL_MUTATION_INVOKED')).toBe(true);
    expect(mayInvokeExternalMutation('TERMINAL_TRANSITION_COMMITTED')).toBe(false);
  });
});

describe('recovery obligation', () => {
  test('only prepared and dispatched records require recovery', () => {
    const requiring = INTENT_STATES.filter((state) => requiresRecovery(state));
    expect(requiring).toEqual(['INTENT_PREPARED', 'DISPATCHED']);
  });

  test('no terminal state is ever recovered into a new outcome', () => {
    for (const state of [
      'FAILED_SAFE',
      'COMMITTED',
      'RECONCILED_COMMIT',
      'RECONCILED_ABSENT',
      'ABORTED',
    ] as const) {
      expect(requiresRecovery(state), `${state} must not be recovered`).toBe(false);
    }
  });

  test('unknown and human-resolution are not recovered again', () => {
    // They are already conservative; re-running recovery must not change them.
    expect(requiresRecovery('UNKNOWN_OUTCOME')).toBe(false);
    expect(requiresRecovery('NEEDS_HUMAN_RESOLUTION')).toBe(false);
  });

  test('the unfinished set matches the recovery predicate', () => {
    for (const state of UNFINISHED_DISPATCH_STATES) {
      expect(requiresRecovery(state)).toBe(true);
    }
  });
});
