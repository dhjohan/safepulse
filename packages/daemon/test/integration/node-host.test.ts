/**
 * The `./node-host` export: argv parsing, credential provisioning/loading,
 * and the host facade wiring to `createCoordinator`.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as daemonNodeHost from '@safepulse/daemon/node-host';
import {
  generateDaemonIpcCredential,
  loadDaemonIpcCredentialFile,
  writeDaemonIpcCredentialFile,
} from '@safepulse/daemon/node-ipc';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function directory(): string {
  const created = mkdtempSync(join(tmpdir(), 'safepulse-node-host-'));
  directories.push(created);
  return created;
}

describe('parseNodeHostArgv', () => {
  test('accepts the known flags and requires --database', () => {
    expect(daemonNodeHost.parseNodeHostArgv(['--database', 'ledger.db'])).toEqual({
      ok: true,
      options: { databasePath: 'ledger.db' },
    });
    expect(
      daemonNodeHost.parseNodeHostArgv(['--database', 'ledger.db', '--instance', 'ledgerd']),
    ).toEqual({
      ok: true,
      options: { databasePath: 'ledger.db', instance: 'ledgerd' },
    });
  });

  test('rejects a missing --database, an unknown flag, and a flag without a value', () => {
    expect(daemonNodeHost.parseNodeHostArgv(['--instance', 'ledgerd']).ok).toBe(false);
    expect(daemonNodeHost.parseNodeHostArgv(['--database'])).toEqual({
      ok: false,
      error: 'flag --database requires a value',
    });
    expect(daemonNodeHost.parseNodeHostArgv(['--database', 'ledger.db', '--wat', 'x']).ok).toBe(
      false,
    );
  });
});

describe('createNodeHost', () => {
  test('fails when no agent credential path can be resolved', async () => {
    const result = await daemonNodeHost.createNodeHost({ databasePath: 'ledger.db' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('unreachable');
    }
    expect(result.error.code).toBe('E_DAEMON_CONFIG');
  });

  test('provisions the agent credential file under runtimeDir', async () => {
    const dir = directory();
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: dir,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const agentPath = join(dir, 'agent');
    expect(existsSync(agentPath)).toBe(true);
    const loaded = await loadDaemonIpcCredentialFile(agentPath);
    expect(loaded.ok).toBe(true);
  });

  test('provisions the agent credential when the runtimeDir does not exist yet', async () => {
    const parent = directory();
    const runtimeDir = join(parent, 'fresh');
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(parent, 'ledger.db'),
      runtimeDir,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const agentPath = join(runtimeDir, 'agent');
    expect(existsSync(agentPath)).toBe(true);
    const loaded = await loadDaemonIpcCredentialFile(agentPath);
    expect(loaded.ok).toBe(true);
  });

  test('an existing invalid agent file is refused with its original load detail', async () => {
    const dir = directory();
    const agentPath = join(dir, 'agent');
    writeFileSync(agentPath, 'not-a-credential\n');
    chmodSync(agentPath, 0o600);
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: dir,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('unreachable');
    }
    expect(result.error.code).toBe('E_DAEMON_CONFIG');
    expect(result.error.details['field']).toBe('credential');
  });

  test.skipIf(process.platform === 'win32')(
    'an agent file accessible to group or others is refused on POSIX',
    async () => {
      const dir = directory();
      const agentPath = join(dir, 'agent');
      writeFileSync(agentPath, 'not-a-credential\n');
      chmodSync(agentPath, 0o644);
      const result = await daemonNodeHost.createNodeHost({
        databasePath: join(dir, 'ledger.db'),
        runtimeDir: dir,
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        throw new Error('unreachable');
      }
      expect(result.error.code).toBe('E_DAEMON_CONFIG');
      expect(result.error.details['field']).toBe('credentialMode');
    },
  );

  test('a runtimeDir that cannot be a directory fails configuration', async () => {
    const dir = directory();
    const filePath = join(dir, 'not-a-dir');
    writeFileSync(filePath, 'placeholder');
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: filePath,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('unreachable');
    }
    expect(result.error.code).toBe('E_DAEMON_CONFIG');
  });

  test('fails when the operator credential path does not exist', async () => {
    const dir = directory();
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: dir,
      operatorCredentialPath: join(dir, 'operator'),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('unreachable');
    }
    expect(result.error.code).toBe('E_DAEMON_CONFIG');
  });

  test('loads a provisioned operator credential file', async () => {
    const dir = directory();
    const operatorPath = join(dir, 'operator');
    const credential = generateDaemonIpcCredential();
    const written = await writeDaemonIpcCredentialFile(operatorPath, credential);
    expect(written.ok).toBe(true);
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: dir,
      operatorCredentialPath: operatorPath,
    });
    expect(result.ok).toBe(true);
  });

  test('starts and closes the host facade', async () => {
    const dir = directory();
    const result = await daemonNodeHost.createNodeHost({
      databasePath: join(dir, 'ledger.db'),
      runtimeDir: dir,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const startResult = await result.value.start();
    expect(startResult.ok).toBe(true);
    if (!startResult.ok) {
      return;
    }
    const status = result.value.status();
    expect(status.lifecycle).toBe('READY');
    const closeResult = await result.value.close();
    expect(closeResult.ok).toBe(true);
  });
});

describe('startNodeHost', () => {
  test('returns exit code 1 for a parse error', async () => {
    expect(await daemonNodeHost.startNodeHost(['--wat'])).toBe(1);
  });

  test('returns exit code 1 when --database is missing', async () => {
    expect(await daemonNodeHost.startNodeHost([])).toBe(1);
  });

  test('returns exit code 1 when no agent credential path can be resolved', async () => {
    expect(await daemonNodeHost.startNodeHost(['--database', 'ledger.db'])).toBe(1);
  });
});
