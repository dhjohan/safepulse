import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import type { DaemonResult } from './errors.js';
import {
  daemonIpcEndpointIdentity,
  ensureDaemonIpcRuntimeDirectory,
  probeDaemonIpcEndpointDetailed,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
} from './node-ipc-endpoints.js';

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
    // The repository root itself is inside the repository and is refused too.
    expect(
      errorCode(
        resolveDaemonIpcEndpoint({
          instance: 'local-1',
          role: 'agent',
          platform: 'linux',
          runtimeDir: '/home/user/project',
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

// These fixtures create POSIX-platform endpoint files under the system temp
// directory. Windows host temp paths routinely exceed the 100-byte POSIX
// socket-path budget, and named pipes have no filesystem entry to remove, so
// the identity-checked cleanup semantics are exercised on POSIX only.
describe.skipIf(process.platform === 'win32')('stale endpoint identity', () => {
  async function posixEndpointIn(directory: string, instance: string) {
    const runtimeDir = join(directory, 'run');
    await mkdir(runtimeDir, { recursive: true });
    // A cwd that is neither the runtime directory's ancestor nor equal to
    // it, so the in-tree rejection does not interfere with these cases.
    return unwrap(
      resolveDaemonIpcEndpoint({
        instance,
        role: 'agent',
        platform: 'linux',
        runtimeDir,
        cwd: join(directory, 'repo'),
      }),
    );
  }

  test('a non-socket file is inconclusive and an absent path has no identity', async () => {
    const directory = await tempDirectory();
    const endpoint = await posixEndpointIn(directory, 'probe-id-absent');
    const absent = await probeDaemonIpcEndpointDetailed(endpoint);
    expect(absent.status).toBe('absent');
    expect(absent.identity).toBeNull();

    await writeFile(endpoint.path, 'plain\n', 'utf8');
    const plain = await probeDaemonIpcEndpointDetailed(endpoint);
    expect(plain.status).toBe('inconclusive');
    expect(plain.identity).toBeNull();
  });

  test('identity-checked removal keeps a replaced file and deletes a match', async () => {
    const directory = await tempDirectory();
    const endpoint = await posixEndpointIn(directory, 'probe-id-match');
    await writeFile(endpoint.path, 'first\n', 'utf8');
    const captured = await daemonIpcEndpointIdentity(endpoint);
    expect(captured).not.toBeNull();

    // A replacement appears between identity capture and removal. It is
    // created while the original still exists, so the two provably have
    // distinct inodes; an unlink-then-create sequence could reuse the inode
    // and make the replacement identity-match by accident.
    const replacementPath = join(directory, 'replacement');
    await writeFile(replacementPath, 'second\n', 'utf8');
    await rename(endpoint.path, join(directory, 'original-stashed'));
    await rename(replacementPath, endpoint.path);

    // The mismatch must leave the replacement exactly as found.
    expect(errorCode(await removeDaemonIpcEndpointFile(endpoint, captured))).toBe('OK');
    expect(await readFile(endpoint.path, 'utf8')).toBe('second\n');

    // The identity of the current file licenses removal.
    const current = await daemonIpcEndpointIdentity(endpoint);
    expect(errorCode(await removeDaemonIpcEndpointFile(endpoint, current))).toBe('OK');
    expect(existsSync(endpoint.path)).toBe(false);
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
