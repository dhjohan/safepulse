import { chmod, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import type { DaemonResult } from './errors.js';
import {
  daemonIpcCredentialsEqual,
  decodeDaemonIpcCredentialText,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
  loadDaemonIpcCredentialFile,
  loadDaemonIpcCredentialFiles,
  writeDaemonIpcCredentialFile,
} from './node-ipc-credentials.js';

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'safepulse-credential-'));
  directories.push(directory);
  return directory;
}

function unwrap<T>(result: DaemonResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function mustEncode(bytes: Uint8Array): string {
  const text = encodeDaemonIpcCredential(bytes);
  if (text === null) {
    throw new Error('expected credential encoding to succeed');
  }
  return text;
}

function errorCode<T>(result: DaemonResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

describe('IPC credential encoding', () => {
  test('generated credentials are 32 bytes with 43-char canonical text', () => {
    const credential = generateDaemonIpcCredential();
    expect(credential).toHaveLength(32);
    const text = encodeDaemonIpcCredential(credential);
    expect(text).not.toBeNull();
    expect(text).toHaveLength(43);
    const decoded = decodeDaemonIpcCredentialText(mustEncode(credential));
    expect(decoded?.equals(credential)).toBe(true);
  });

  test('deterministic bytes round-trip and reject non-canonical text', () => {
    const bytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
    const text = encodeDaemonIpcCredential(bytes);
    expect(text).not.toBeNull();
    expect(decodeDaemonIpcCredentialText(mustEncode(bytes))?.equals(bytes)).toBe(true);
    expect(decodeDaemonIpcCredentialText('B'.repeat(43))).toBeNull();
    expect(decodeDaemonIpcCredentialText(`${mustEncode(bytes)}=`)).toBeNull();
    expect(decodeDaemonIpcCredentialText('short')).toBeNull();
    expect(encodeDaemonIpcCredential(Buffer.alloc(31))).toBeNull();
    expect(encodeDaemonIpcCredential(Buffer.alloc(33))).toBeNull();
  });

  test('comparison accepts only the exact canonical credential', () => {
    const expected = generateDaemonIpcCredential();
    const text = mustEncode(expected);
    expect(daemonIpcCredentialsEqual(expected, text)).toBe(true);
    expect(daemonIpcCredentialsEqual(expected, encodeDaemonIpcCredential(Buffer.alloc(32)))).toBe(
      false,
    );
    expect(daemonIpcCredentialsEqual(expected, 'not-a-credential')).toBe(false);
    expect(daemonIpcCredentialsEqual(expected, 42)).toBe(false);
    expect(daemonIpcCredentialsEqual(expected, null)).toBe(false);
    expect(daemonIpcCredentialsEqual(Buffer.alloc(31), text)).toBe(false);
  });
});

describe('IPC credential files', () => {
  test('write then load round-trips, exclusively', async () => {
    const directory = await tempDirectory();
    const path = join(directory, 'agent.credential');
    const credential = generateDaemonIpcCredential();
    const written = await writeDaemonIpcCredentialFile(path, credential);
    expect(written.ok).toBe(true);
    expect(unwrap(await loadDaemonIpcCredentialFile(path)).equals(credential)).toBe(true);
    expect(errorCode(await writeDaemonIpcCredentialFile(path, credential))).toBe('E_DAEMON_CONFIG');
    if (process.platform !== 'win32') {
      const info = await stat(path);
      expect(info.mode & 0o077).toBe(0);
    }
  });

  test('missing and malformed credential files fail as config errors without content', async () => {
    const directory = await tempDirectory();
    expect(errorCode(await loadDaemonIpcCredentialFile(join(directory, 'absent')))).toBe(
      'E_DAEMON_CONFIG',
    );
    const malformed = join(directory, 'malformed.credential');
    await writeFile(malformed, 'super-secret-value\n', 'utf8');
    const result = await loadDaemonIpcCredentialFile(malformed);
    expect(errorCode(result)).toBe('E_DAEMON_CONFIG');
    if (!result.ok) {
      expect(JSON.stringify(result.error)).not.toContain('super-secret-value');
    }
  });

  test.skipIf(process.platform === 'win32')(
    'a group/other-readable credential file is refused on POSIX',
    async () => {
      const directory = await tempDirectory();
      const path = join(directory, 'loose.credential');
      unwrap(await writeDaemonIpcCredentialFile(path, generateDaemonIpcCredential()));
      await chmod(path, 0o644);
      expect(errorCode(await loadDaemonIpcCredentialFile(path))).toBe('E_DAEMON_CONFIG');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a symlink to a valid credential file is refused',
    async () => {
      const directory = await tempDirectory();
      const target = join(directory, 'target.credential');
      unwrap(await writeDaemonIpcCredentialFile(target, generateDaemonIpcCredential()));
      const link = join(directory, 'link.credential');
      await symlink(target, link);
      // lstat reports the link itself, which is not a regular file; stat would
      // follow it and accept a credential reached through an unexpected path.
      expect(errorCode(await loadDaemonIpcCredentialFile(link))).toBe('E_DAEMON_CONFIG');
    },
  );

  test('loading both role files omits the operator only when unprovisioned', async () => {
    const directory = await tempDirectory();
    const agentPath = join(directory, 'agent.credential');
    const operatorPath = join(directory, 'operator.credential');
    unwrap(await writeDaemonIpcCredentialFile(agentPath, generateDaemonIpcCredential()));

    const agentOnly = unwrap(await loadDaemonIpcCredentialFiles({ agentPath }));
    expect(agentOnly.operator).toBeUndefined();

    // A provisioned-but-broken operator file fails the whole load closed.
    await writeFile(operatorPath, 'broken\n', 'utf8');
    expect(errorCode(await loadDaemonIpcCredentialFiles({ agentPath, operatorPath }))).toBe(
      'E_DAEMON_CONFIG',
    );
  });
});
