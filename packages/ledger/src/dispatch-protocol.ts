/**
 * The write-ahead dispatch protocol, as data.
 *
 * The ordering is the safety property, so it is encoded rather than only
 * described in prose:
 *
 *   1. `prepareIntent` commits `INTENT_PREPARED` durably.
 *   2. `recordDispatchStart` commits `DISPATCHED` durably.
 *   3. Only now may the caller invoke the external mutation.
 *   4. A definite response commits a terminal transition; anything ambiguous
 *      commits `UNKNOWN_OUTCOME`.
 *
 * A crash between steps is never a rollback. The intent exists durably, so the
 * conservative recovery answer is always "this may have landed".
 */

import type { IntentState } from '@safepulse/schema';

/** Ordered steps of the dispatch protocol. */
export const DISPATCH_PROTOCOL_STEPS = [
  'PREPARE_INTENT_COMMITTED',
  'DISPATCH_START_COMMITTED',
  'EXTERNAL_MUTATION_INVOKED',
  'TERMINAL_TRANSITION_COMMITTED',
] as const;

export type DispatchProtocolStep = (typeof DISPATCH_PROTOCOL_STEPS)[number];

/**
 * States that may still become an external mutation.
 *
 * A record in one of these states is unfinished: recovery must promote it to
 * `UNKNOWN_OUTCOME`, never to an unsent state and never to a settled one.
 */
export const UNFINISHED_DISPATCH_STATES = ['INTENT_PREPARED', 'DISPATCHED'] as const;

export type UnfinishedDispatchState = (typeof UNFINISHED_DISPATCH_STATES)[number];

/** True when a record in this state requires crash recovery. */
export function requiresRecovery(state: IntentState): state is UnfinishedDispatchState {
  return state === 'INTENT_PREPARED' || state === 'DISPATCHED';
}

/**
 * True when the protocol forbids invoking the external mutation yet.
 *
 * The mutation may only be invoked after the dispatch-start commit, so any
 * earlier step means the caller has not finished its durable write.
 */
export function mayInvokeExternalMutation(step: DispatchProtocolStep): boolean {
  return step === 'DISPATCH_START_COMMITTED' || step === 'EXTERNAL_MUTATION_INVOKED';
}
