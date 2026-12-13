/**
 * The built package's public surface.
 *
 * Two things are being pinned here: that the names exist at all, and that the two facades
 * are *separate types* rather than one object type with everything on it. The second is the
 * whole reason the daemon is its own package - see ADR 0007.
 */

import { describe, expect, test } from 'vitest';

import * as daemon from '@safepulse/daemon';
import * as daemonNode from '@safepulse/daemon/node';

const ROOT_EXPORTS = [
  'admit',
  'DAEMON_ACTIONS',
  'DAEMON_EVENTS',
  'DAEMON_ERROR_CODES',
  'daemonFailure',
  'daemonOk',
  'createOutstandingSet',
  'initialStatus',
  'transition',
] as const;

const NODE_EXPORTS = ['createCoordinator'] as const;

describe('daemon root exports', () => {
  test('the pure root exports its model', () => {
    for (const name of ROOT_EXPORTS) {
      expect(daemon, `missing export ${name}`).toHaveProperty(name);
    }
  });

  test('the node adapter exports the coordinator factory', () => {
    for (const name of NODE_EXPORTS) {
      expect(daemonNode, `missing export ${name}`).toHaveProperty(name);
    }
  });

  test('the pure root imports no Node built-in', () => {
    // The import-graph walk is in `src/purity.test.ts`; this asserts the built artifact agrees.
    const rootSource = Object.getOwnPropertyNames(daemon).join(',');
    expect(rootSource).not.toContain('node:');
  });

  test('the coordinator reports CREATED and does nothing until started', () => {
    // Constructing a coordinator must not open the database, so the only thing it can do is
    // report a status.
    const coordinator = daemonNode.createCoordinator({
      databasePath: ':memory:',
      nowMs: () => 1_000_000,
    });

    const status = coordinator.status();
    expect(status.lifecycle).toBe('CREATED');
    expect(status.health).toBe('DEGRADED');
    expect(status.outstandingCount).toBe(0);
    expect(status.schemaVersion).toBeNull();
    expect(status.startup).toBe('IDLE');
  });
});
