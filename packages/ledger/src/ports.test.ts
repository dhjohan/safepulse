/**
 * Port boundary conformance.
 *
 * The agent and operator ports must stay separate and must not drift from the
 * published operation lists. The type-level checks below fail at compile time
 * if a declared operation stops being a real port method, which is what keeps
 * a future authenticated daemon boundary enforceable rather than aspirational.
 */

import { describe, expect, test } from 'vitest';

import {
  AGENT_LEDGER_OPERATIONS,
  OPERATOR_LEDGER_OPERATIONS,
  type AgentLedgerOperation,
  type OperatorLedgerOperation,
} from './constants.js';
import type { AgentLedgerPort, OperatorLedgerPort } from './ports.js';

/**
 * Fails to compile if an operation is declared but not implemented.
 *
 * The tuple wrapper stops the conditional from distributing over the union:
 * without it, one valid member would satisfy the whole check.
 */
type AgentOperationsArePortMethods = [AgentLedgerOperation] extends [keyof AgentLedgerPort]
  ? true
  : never;

/** Fails to compile if an operator operation is declared but not implemented. */
type OperatorOperationsArePortMethods = [OperatorLedgerOperation] extends [keyof OperatorLedgerPort]
  ? true
  : never;

const agentOperationsArePortMethods: AgentOperationsArePortMethods = true;
const operatorOperationsArePortMethods: OperatorOperationsArePortMethods = true;

/**
 * The reverse direction: every real port method must also be declared. The
 * one-way checks alone let a method exist on a port while missing from the
 * published operation list, which is exactly how `listClaims` drifted.
 */
type AgentPortMethodsAreOperations = [keyof AgentLedgerPort] extends [AgentLedgerOperation]
  ? true
  : never;

type OperatorPortMethodsAreOperations = [keyof OperatorLedgerPort] extends [OperatorLedgerOperation]
  ? true
  : never;

const agentPortMethodsAreOperations: AgentPortMethodsAreOperations = true;
const operatorPortMethodsAreOperations: OperatorPortMethodsAreOperations = true;

describe('agent and operator separation', () => {
  test('every declared agent operation is a real agent port method', () => {
    expect(agentOperationsArePortMethods).toBe(true);
  });

  test('every declared operator operation is a real operator port method', () => {
    expect(operatorOperationsArePortMethods).toBe(true);
  });

  test('every real port method is a declared operation', () => {
    expect(agentPortMethodsAreOperations).toBe(true);
    expect(operatorPortMethodsAreOperations).toBe(true);
  });

  test('the declared operation lists name exactly the port methods', () => {
    expect([...AGENT_LEDGER_OPERATIONS].sort()).toEqual(
      [
        'applyTargetEvidence',
        'commitDispatchedIntent',
        'evaluateIntentCollision',
        'getIntent',
        'listClaims',
        'markFailedSafe',
        'markUnknownOutcome',
        'prepareIntent',
        'recordDispatchStart',
        'reconcileAbsent',
        'reconcileCommit',
        'recordInconclusiveProbe',
      ].sort(),
    );
    expect([...OPERATOR_LEDGER_OPERATIONS].sort()).toEqual(
      [
        'createSupersedingIntent',
        'inspectIntegrity',
        'registerRetryAuthorization',
        'requestHumanResolution',
        'resolveHuman',
        'runRecovery',
        'runRetention',
      ].sort(),
    );
  });

  test('the two operation sets are disjoint', () => {
    const agent = new Set<string>(AGENT_LEDGER_OPERATIONS);
    for (const operation of OPERATOR_LEDGER_OPERATIONS) {
      expect(agent.has(operation), `${operation} must not be available to agents`).toBe(false);
    }
  });

  test('no operation is duplicated within a set', () => {
    expect(new Set(AGENT_LEDGER_OPERATIONS).size).toBe(AGENT_LEDGER_OPERATIONS.length);
    expect(new Set(OPERATOR_LEDGER_OPERATIONS).size).toBe(OPERATOR_LEDGER_OPERATIONS.length);
  });

  test('privileged actions are operator-only', () => {
    const agent = new Set<string>(AGENT_LEDGER_OPERATIONS);
    for (const privileged of [
      'resolveHuman',
      'registerRetryAuthorization',
      'createSupersedingIntent',
      'runRecovery',
      'runRetention',
      'inspectIntegrity',
    ]) {
      expect(agent.has(privileged), `${privileged} must not be an agent operation`).toBe(false);
    }
  });
});
