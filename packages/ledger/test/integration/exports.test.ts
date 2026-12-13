/**
 * Built-artifact integration tests for the ledger contract.
 *
 * These run against `@safepulse/ledger` resolved from its `dist` output, so they
 * prove the published shape of the package: the ESM entrypoint loads, the
 * contract surface is exported, and the built root carries no Node built-in.
 *
 * The built root is checked directly, because a purity guard on `src` cannot
 * catch a Node import introduced by the build pipeline.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

import * as ledger from '@safepulse/ledger';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the built package exposes the ledger contract surface', () => {
  for (const name of [
    'LEDGER_SCHEMA_VERSION',
    'DISPATCH_PROTOCOL_VERSION',
    'AGENT_LEDGER_OPERATIONS',
    'OPERATOR_LEDGER_OPERATIONS',
    'NATURAL_KEY_CLAIM_DISPOSITIONS',
    'LEDGER_LIMITS',
    'LEDGER_STORAGE_ERROR_CODES',
    'DISPATCH_PROTOCOL_STEPS',
    'createLedgerError',
    'fromSchemaError',
    'isLedgerErrorCode',
    'isLedgerStorageErrorCode',
    'isRecordVersion',
    'isNaturalKeyClaimDisposition',
    'claimDispositionFor',
    'requiresRecovery',
    'mayInvokeExternalMutation',
    'ok',
    'failure',
    'unwrap',
    'unwrapError',
  ]) {
    expect(ledger, `missing export ${name}`).toHaveProperty(name);
  }
});

test('the built package reports schema version 4 and dispatch protocol 1', () => {
  expect(ledger.LEDGER_SCHEMA_VERSION).toBe(4);
  expect(ledger.DISPATCH_PROTOCOL_VERSION).toBe(1);
});

test('the built root imports no Node built-in', () => {
  const built = readFileSync(join(packageRoot, 'dist', 'index.js'), 'utf8');
  expect(built).not.toMatch(/from\s+['"]node:/);
  expect(built).not.toMatch(/\brequire\(/);
});

test('a ledger error is bounded through the built package', () => {
  const error = ledger.createLedgerError({
    code: 'E_LEDGER_BUSY',
    message: 'database is busy\n'.repeat(40),
  });
  expect(error.code).toBe('E_LEDGER_BUSY');
  expect(error.message.length).toBeLessThanOrEqual(ledger.LEDGER_LIMITS.maxErrorMessageLength);
  expect(error.message).toMatch(/^[\x20-\x7E]*$/);
});

test('recovery obligation is available from the built package', () => {
  expect(ledger.requiresRecovery('INTENT_PREPARED')).toBe(true);
  expect(ledger.requiresRecovery('DISPATCHED')).toBe(true);
  expect(ledger.requiresRecovery('COMMITTED')).toBe(false);
  expect(ledger.requiresRecovery('UNKNOWN_OUTCOME')).toBe(false);
});

test('the contract does not yet open a database', () => {
  // Version 1 of this package is the contract only. A store factory would mean
  // an operational write path shipped without its recovery and race tests.
  expect(ledger).not.toHaveProperty('openLedgerStore');
  expect(ledger).not.toHaveProperty('createLedgerStore');
});
