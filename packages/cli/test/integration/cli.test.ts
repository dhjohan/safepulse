/**
 * End-to-end `safepulse` operator CLI: one invocation against a real `ledgerd`
 * host (real ledger, real IPC listeners, real credential files).
 *
 * Covers the whole path: argv parse → endpoint resolution → operator
 * credential load → connect → request/response → stdout/stderr/exit code.
 * Output is captured through the injectable `CliIo` seam, never the process.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const TS = '2026-02-01T10:00:00Z';

function errorOf(line: string): Record<string, unknown> {
  const envelope = parseEnvelope(line);
  const result = envelope['result'] as Record<string, unknown> | undefined;
  if (result !== undefined) {
    return result['error'] as Record<string, unknown>;
  }
  // Outcome-UNKNOWN frames carry the error at the top level.
  return envelope['error'] as Record<string, unknown>;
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

  test('shutdown over IPC exits 2 with an UNKNOWN envelope', async () => {
    const fixture = await startHost();
    // The daemon tears the listener down before the response frame can be
    // delivered, so the client observes a disconnect after its request was
    // sent. That is the conservative outcome contract, not a hang.
    const { exitCode, captured } = await captureIo(fixture, ['shutdown']);

    expect(exitCode).toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toHaveLength(1);
    const envelope = parseEnvelope(singleLine(captured.stderr));
    expect(envelope['outcome']).toBe('UNKNOWN');
    const error = errorOf(singleLine(captured.stderr));
    expect(error['code']).toBe('E_DAEMON_OUTCOME_UNKNOWN');
  });

  test('a wrong operator credential is refused with exit 1', async () => {
    const fixture = await startHost();
    const wrongPath = join(fixture.directory, 'wrong');
    const wrongWrite = await writeDaemonIpcCredentialFile(wrongPath, generateDaemonIpcCredential());
    if (!wrongWrite.ok) {
      throw new Error(`fixture could not write the wrong credential: ${wrongWrite.error.code}`);
    }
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
        wrongPath,
        '--runtime-dir',
        fixture.runtimeDir,
        '--instance',
        fixture.instance,
      ],
      io,
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toHaveLength(1);
    const error = errorOf(singleLine(stderr));
    expect(error['code']).toBe('E_DAEMON_UNAUTHORIZED');
  });

  test('recovery run while READY is refused with exit 1', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, [
      'recovery',
      'run',
      '--recovered-at',
      TS,
    ]);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    const error = errorOf(singleLine(captured.stderr));
    expect(error['code']).toBe('E_DAEMON_NOT_READY');
  });

  test('recovery run after a drained quiesce is admitted and returns a report', async () => {
    const fixture = await startHost();
    const quiesced = await captureIo(fixture, ['quiesce']);
    expect(quiesced.exitCode).toBe(0);

    const { exitCode, captured } = await captureIo(fixture, [
      'recovery',
      'run',
      '--recovered-at',
      TS,
    ]);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    const value = result['value'] as Record<string, unknown>;
    expect(value['recoveredIntentIds']).toEqual([]);
  });

  test('retention run while READY is admitted and returns a report', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, [
      'retention',
      'run',
      '--retained-at',
      TS,
      '--max-failed-safe-age-days',
      '0',
      '--batch-size',
      '1',
    ]);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    const value = result['value'] as Record<string, unknown>;
    expect(value['compactedIntentIds']).toEqual([]);
  });

  test('reacquire while HEALTHY is refused with exit 1', async () => {
    const fixture = await startHost();
    const { exitCode, captured } = await captureIo(fixture, ['reacquire']);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    const error = errorOf(singleLine(captured.stderr));
    expect(error['code']).toBe('E_DAEMON_NOT_READY');
  });

  test('resume after quiesce returns the daemon to READY', async () => {
    const fixture = await startHost();
    const quiesced = await captureIo(fixture, ['quiesce']);
    expect(quiesced.exitCode).toBe(0);

    const { exitCode, captured } = await captureIo(fixture, ['resume']);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    const envelope = parseEnvelope(singleLine(captured.stdout));
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
    const value = result['value'] as Record<string, unknown>;
    expect(value['lifecycle']).toBe('READY');
  });

  test('the bin wrapper runs the CLI as a subprocess and exits 0', async () => {
    const fixture = await startHost();
    const bin = fileURLToPath(new URL('../../bin/safepulse.mjs', import.meta.url));
    const outcome = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        execFile(
          process.execPath,
          [
            bin,
            'status',
            '--operator-credential',
            fixture.operatorPath,
            '--runtime-dir',
            fixture.runtimeDir,
            '--instance',
            fixture.instance,
          ],
          { shell: false, timeout: 30_000 },
          (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') {
              reject(new Error(`bin wrapper could not start: ${error.message}`));
              return;
            }
            resolve({
              exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
              stdout,
              stderr,
            });
          },
        );
      },
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe('');
    const envelope = parseEnvelope(outcome.stdout.trim());
    expect(envelope['id']).toBe(CLI_REQUEST_ID);
    const result = envelope['result'] as Record<string, unknown>;
    expect(result['ok']).toBe(true);
  });
});
