import { chmod, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import type { DaemonResult } from './errors.js';
import { ensureDaemonIpcRuntimeDirectory, resolveDaemonIpcEndpoint } from './node-ipc-endpoints.js';

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'safepulse-endpoint-'));
  directories.push(directory);
  return directory;
}

function unwrap<T>(result: DaemonResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function errorCode<T>(result: DaemonResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

describe('IPC endpoint resolution', () => {
  test('Windows endpoints are role-suffixed named pipes', () => {
    const agent = unwrap(
      resolveDaemonIpcEndpoint({ instance: 'local-1', role: 'agent', platform: 'win32' }),
    );
    expect(agent.path).toBe('\\\\.\\pipe\\safepulse-local-1-agent');
    const operator = unwrap(
      resolveDaemonIpcEndpoint({ instance: 'local-1', role: 'operator', platform: 'win32' }),
    );
    expect(operator.path).toBe('\\\\.\\pipe\\safepulse-local-1-operator');
  });

  test('POSIX endpoints live under the runtime directory', () => {
    const endpoint = unwrap(
      resolveDaemonIpcEndpoint({
        instance: 'local-1',
        role: 'agent',
        platform: 'linux',
        runtimeDir: '/run/user/1000/safepulse',
        cwd: '/home/user/project',
      }),
    );
    expect(endpoint.path.endsWith('safepulse-local-1-agent.sock')).toBe(true);
    expect(endpoint.platform).toBe('posix');
  });

  test('invalid instances, relative dirs, in-tree dirs, and long paths are refused', () => {
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({ instance: 'bad/name', role: 'agent', platform: 'linux' }),
      ),
    ).toBe('E_DAEMON_CONFIG');
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({
          instance: 'local-1',
          role: 'agent',
          platform: 'linux',
          runtimeDir: 'relative/run',
          cwd: '/home/user/project',
        }),
      ),
    ).toBe('E_DAEMON_CONFIG');
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({
          instance: 'local-1',
          role: 'agent',
          platform: 'linux',
          runtimeDir: '/home/user/project/run',
          cwd: '/home/user/project',
        }),
      ),
    ).toBe('E_DAEMON_CONFIG');
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({
          instance: 'local-1',
          role: 'agent',
          platform: 'linux',
          runtimeDir: `/${'x'.repeat(120)}`,
          cwd: '/home/user/project',
        }),
      ),
    ).toBe('E_DAEMON_CONFIG');
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({ instance: 'local-1', role: 'agent', platform: 'linux' }),
      ),
    ).toBe('E_DAEMON_CONFIG');
  });
});

describe.skipIf(process.platform === 'win32')('POSIX runtime directory', () => {
  test('creates an owner-only directory and accepts it afterwards', async () => {
    const parent = await tempDirectory();
    const runtimeDir = join(parent, 'run');
    const created = unwrap(await ensureDaemonIpcRuntimeDirectory(runtimeDir));
    expect(created).toBe(runtimeDir);
    expect(unwrap(await ensureDaemonIpcRuntimeDirectory(runtimeDir))).toBe(runtimeDir);
  });

  test('refuses group/other-accessible and symlinked directories', async () => {
    const parent = await tempDirectory();
    const loose = join(parent, 'loose');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(loose, { mode: 0o755 });
    await chmod(loose, 0o755);
    expect(errorCode(await ensureDaemonIpcRuntimeDirectory(loose))).toBe('E_DAEMON_CONFIG');

    const target = join(parent, 'target');
    await mkdir(target, { mode: 0o700 });
    const link = join(parent, 'link');
    await symlink(target, link);
    expect(errorCode(await ensureDaemonIpcRuntimeDirectory(link))).toBe('E_DAEMON_CONFIG');
  });
});
