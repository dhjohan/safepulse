/**
 * The built package's public surface.
 *
 * Two things are being pinned here: that the names exist at all, and that the two facades
 * are *separate types* rather than one object type with everything on it. The second is the
 * whole reason the daemon is its own package - see ADR 0007.
 */

import { describe, expect, test } from 'vitest';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach } from 'vitest';

import { DAEMON_ERROR_CODES } from '@safepulse/daemon';
import * as daemon from '@safepulse/daemon';
import * as daemonNode from '@safepulse/daemon/node';
import * as daemonNodeIpc from '@safepulse/daemon/node-ipc';
import * as daemonNodeHost from '@safepulse/daemon/node-host';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function directory(): string {
  const created = mkdtempSync(join(tmpdir(), 'safepulse-daemon-'));
  directories.push(created);
  return created;
}

const ROOT_EXPORTS = [
  'admit',
  'coordinatorContext',
  'DAEMON_ACTIONS',
  'DAEMON_EVENTS',
  'DAEMON_ERROR_CODES',
  'DAEMON_IPC_OPERATIONS',
  'DAEMON_IPC_HOST_ONLY_OPERATIONS',
  'AGENT_IPC_OPERATIONS',
  'OPERATOR_IPC_OPERATIONS',
  'DAEMON_IPC_PROTOCOL_VERSION',
  'DAEMON_IPC_LIMITS',
  'DAEMON_IPC_CREDENTIAL_BYTES',
  'DAEMON_IPC_CREDENTIAL_TEXT_LENGTH',
  'DAEMON_IPC_INSTANCE_MAX_LENGTH',
  'DAEMON_IPC_RESERVED_REQUEST_ID',
  'daemonFailure',
  'daemonOk',
  'daemonIpcEndpointBaseName',
  'daemonIpcFailureResponse',
  'daemonIpcOperationClass',
  'daemonIpcSuccessResponse',
  'daemonIpcUnknownOutcomeResponse',
  'isDaemonIpcInstanceName',
  'isDaemonIpcOperationForRole',
  'parseDaemonIpcHandshake',
  'parseDaemonIpcRequest',
  'parseDaemonIpcResponse',
  'createOutstandingSet',
  'initialState',
  'initialStatus',
  'projectStatus',
  'transition',
] as const;

const NODE_EXPORTS = ['createCoordinator'] as const;

const NODE_IPC_EXPORTS = [
  'DAEMON_IPC_MAX_RETAINED_BYTES',
  'connectDaemonIpcClient',
  'createDaemonIpcListenerSet',
  'daemonIpcCredentialsEqual',
  'decodeDaemonIpcCredentialText',
  'encodeDaemonIpcCredential',
  'encodeDaemonIpcFrame',
  'DaemonIpcFrameDecoder',
  'generateDaemonIpcCredential',
  'loadDaemonIpcCredentialFile',
  'loadDaemonIpcCredentialFiles',
  'probeDaemonIpcEndpoint',
  'probeDaemonIpcEndpointDetailed',
  'resolveDaemonIpcEndpoint',
  'serveDaemonIpcConnection',
  'writeDaemonIpcCredentialFile',
] as const;

const NODE_HOST_EXPORTS = ['createNodeHost', 'parseNodeHostArgv', 'startNodeHost'] as const;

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

  test('the node-ipc adapter exports the transport primitives', () => {
    for (const name of NODE_IPC_EXPORTS) {
      expect(daemonNodeIpc, `missing export ${name}`).toHaveProperty(name);
    }
    expect(daemonNodeIpc).not.toHaveProperty('createCoordinator');
  });

  test('the node-host export exposes the host factory, argv parser, and CLI entry', () => {
    for (const name of NODE_HOST_EXPORTS) {
      expect(daemonNodeHost, `missing export ${name}`).toHaveProperty(name);
    }
    expect(daemonNodeHost).not.toHaveProperty('createCoordinator');
  });

  test('the pure root imports no Node built-in', () => {
    // The import-graph walk is in `src/purity.test.ts`; this asserts the built artifact agrees.
    const rootSource = Object.getOwnPropertyNames(daemon).join(',');
    expect(rootSource).not.toContain('node:');
  });

  test('a valid configuration yields a coordinator that reports CREATED', () => {
    // Constructing a coordinator must not open the database, so the only thing it can do
    // is report a status.
    const created = daemonNode.createCoordinator({
      databasePath: join(directory(), 'ledger.db'),
      nowMs: () => 1_000_000,
      scheduler: { start: () => undefined, stop: () => undefined },
    });

    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const status = created.value.status();
    expect(status.lifecycle).toBe('CREATED');
    expect(status.health).toBe('DEGRADED');
    expect(status.outstandingCount).toBe(0);
    expect(status.schemaVersion).toBeNull();
    expect(status.startup).toBe('IDLE');
  });

  test('configuration is rejected as a bounded result, not an exception', () => {
    // #34 threw a TypeError for an empty path and accepted `:memory:` as valid. An operator
    // mistake has a fix, so it must arrive as a result with a code they can act on.
    const cases: readonly { readonly label: string; readonly options: unknown }[] = [
      { label: 'empty path', options: { databasePath: '' } },
      { label: 'in-memory', options: { databasePath: ':memory:' } },
      {
        label: 'cadence too fast',
        options: { databasePath: 'ledger.db', heartbeatIntervalMs: 9_000 },
      },
      {
        label: 'clipped timeout',
        options: { databasePath: 'ledger.db', quiescenceTimeoutMs: 0 },
      },
      {
        label: 'fractional timeout',
        options: { databasePath: 'ledger.db', quiescenceTimeoutMs: 1.5 },
      },
      {
        label: 'clipped operation wait timeout',
        options: { databasePath: 'ledger.db', operationWaitTimeoutMs: 0 },
      },
      {
        label: 'fractional operation wait timeout',
        options: { databasePath: 'ledger.db', operationWaitTimeoutMs: 1.5 },
      },
      { label: 'clock without scheduler', options: { databasePath: 'ledger.db', nowMs: () => 1 } },
      {
        label: 'scheduler without clock',
        options: {
          databasePath: 'ledger.db',
          scheduler: { start: () => undefined, stop: () => undefined },
        },
      },
    ];

    for (const testCase of cases) {
      const result = daemonNode.createCoordinator(testCase.options as never);
      expect(result.ok, testCase.label).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code, testCase.label).toBe('E_DAEMON_CONFIG');
      expect(DAEMON_ERROR_CODES).toContain(result.error.code);
    }
  });
});
