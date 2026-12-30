/**
 * End-to-end `safepulse` operator CLI: one invocation against a real `ledgerd`
 * host (real ledger, real IPC listeners, real credential files).
 *
 * Covers the whole path: argv parse → endpoint resolution → operator
 * credential load → connect → request/response → stdout/stderr/exit code.
 * Output is captured through the injectable `CliIo` seam, never the process.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodeHost, type NodeHost } from '@safepulse/daemon/node-host';
import {
  generateDaemonIpcCredential,
  writeDaemonIpcCredentialFile,
} from '@safepulse/daemon/node-ipc';
import { runCli, CLI_REQUEST_ID, type CliIo } from '@safepulse/cli';

interface CliFixture {
  readonly directory: string;
  readonly runtimeDir: string;
  readonly operatorPath: string;
  readonly instance: string;
  readonly host: NodeHost;
}

const fixtures: CliFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    try {
      await fixture.host.close();
    } catch {
      // Teardown is best-effort: a daemon that already stops must not wedge the fixture.
    }
    rmSync(fixture.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startHost(): Promise<CliFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-cli-'));
  const runtimeDir = directory;
  const operatorPath = join(directory, 'operator');
  const operatorCredential = generateDaemonIpcCredential();
  const writeResult = await writeDaemonIpcCredentialFile(operatorPath, operatorCredential);
  if (!writeResult.ok) {
    throw new Error(`fixture could not write the operator credential: ${writeResult.error.code}`);
  }
  const instance = 'test-cli';
  const created = await createNodeHost({
    databasePath: join(directory, 'ledger.db'),
    runtimeDir,
    instance,
    operatorCredentialPath: operatorPath,
  });
  if (!created.ok) {
    throw new Error(`fixture could not create the host: ${created.error.code}`);
  }
  const started = await created.value.start();
  if (!started.ok) {
    throw new Error(`fixture could not start the host: ${started.error.code}`);
  }
  const fixture: CliFixture = {
    directory,
    runtimeDir,
    operatorPath,
    instance,
    host: created.value,
  };
  fixtures.push(fixture);
  return fixture;
}

interface CapturedIo {
  readonly stdout: string[];
  readonly stderr: string[];
}

function captureIo(
  fixture: CliFixture,
  args: readonly string[],
): Promise<{
  exitCode: number;
  captured: CapturedIo;
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    writeStdout: (line) => stdout.push(line),
    writeStderr: (line) => stderr.push(line),
  };
  return runCli(
    [
      ...args,
      '--operator-credential',
      fixture.operatorPath,
      '--runtime-dir',
      fixture.runtimeDir,
      '--instance',
      fixture.instance,
    ],
    io,
  ).then((exitCode) => ({ exitCode, captured: { stdout, stderr } }));
}

function parseEnvelope(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected the stdout envelope to be an object');
  }
  return parsed as Record<string, unknown>;
}

function singleLine(lines: readonly string[]): string {
  const line = lines[0];
  if (lines.length !== 1 || line === undefined) {
    throw new Error(`expected exactly one line, got ${String(lines.length)}`);
  }
  return line;
}

describe('safepulse operator CLI', () => {
  test('status prints the envelope and exits 0', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['status']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    expect(captured.stdout).toHaveLength(1);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    expect(envelope['id']).toBe(CLI_REQUEST_ID);
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    const value = result['value'] as Record<string, unknown>;
    expect(value['lifecycle']).toBe('READY');
  });

  test('describe prints the envelope and exits 0', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['describe']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    expect((envelope['result'] as Record<string, unknown>)['ok']).toBe(true);
  });

  test('integrity inspect prints the envelope and exits 0', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['integrity', 'inspect']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    expect((envelope['result'] as Record<string, unknown>)['ok']).toBe(true);
  });

  test('claims list of an unknown intent prints an empty list and exits 0', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['claims', 'list', 'intent-cli-nope']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    expect(result['value']).toEqual([]);
  });

  test('intent get of an unknown intent is a domain failure with exit 1', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['intent', 'get', 'intent-cli-nope']);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toHaveLength(1);
    const envelope = parseEnvelope(singleLine(captured.stderr));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(false);
    const error = result['error'] as Record<string, unknown>;
    expect(error['code']).toBe('E_LEDGER_NOT_FOUND');
  });

  test('resume while READY is a domain refusal with exit 1', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['resume']);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stderr));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(false);
    const error = result['error'] as Record<string, unknown>;
    expect(error['code']).toBe('E_DAEMON_NOT_READY');
  });

  test('quiesce parks the daemon in QUIESCING with exit 0', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['quiesce']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    const value = result['value'] as Record<string, unknown>;
    expect(value['lifecycle']).toBe('QUIESCING');
  });

  test('a usage failure prints a JSON envelope to stderr and exits 1', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['resume', '--wat', 'x']);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toHaveLength(1);
    const envelope = parseEnvelope(singleLine(captured.stderr));
    expect(envelope['id']).toBe(CLI_REQUEST_ID);
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(false);
    const error = result['error'] as Record<string, unknown>;
    expect(error['code']).toBe('E_CLI_USAGE');
  });

  test('a rejected flag never reaches the daemon', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['status', '--role', 'agent']);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stderr));
    const error = (envelope['result'] as Record<string, unknown>)['error'] as Record<
      string,
      unknown
    >;
    expect(error['code']).toBe('E_CLI_USAGE');
    expect(error['message']).toBe('unsupported flag: --role');
  });

  test('a missing operator credential flag is a usage failure', async () => {
    const fixture = await startHost();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      writeStdout: (line) => stdout.push(line),
      writeStderr: (line) => stderr.push(line),
    };
    const exitCode = await runCli(
      ['status', '--runtime-dir', fixture.runtimeDir, '--instance', fixture.instance],
      io,
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    const envelope = parseEnvelope(singleLine(stderr));
    const error = (envelope['result'] as Record<string, unknown>)['error'] as Record<
      string,
      unknown
    >;
    expect(error['code']).toBe('E_CLI_USAGE');
    expect(error['message']).toBe('missing required flag: --operator-credential');
  });

  test('a credential file that does not exist is a config failure', async () => {
    const fixture = await startHost();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      writeStdout: (line) => stdout.push(line),
      writeStderr: (line) => stderr.push(line),
    };
    const exitCode = await runCli(
      [
        'status',
        '--operator-credential',
        join(fixture.directory, 'nope'),
        '--runtime-dir',
        fixture.runtimeDir,
        '--instance',
        fixture.instance,
      ],
      io,
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    const envelope = parseEnvelope(singleLine(stderr));
    const error = (envelope['result'] as Record<string, unknown>)['error'] as Record<
      string,
      unknown
    >;
    expect(error['code']).toBe('E_DAEMON_CONFIG');
  });
});
