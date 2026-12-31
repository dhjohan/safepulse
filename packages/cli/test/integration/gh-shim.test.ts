/**
 * End-to-end `safepulse-gh` agent shim: real `ledgerd` host, real IPC
 * listeners, real credential files, real SQLite ledger, with only the real
 * `gh` child process injected through the `GhExecReal` seam.
 *
 * Output is captured through injectable IO seams, never the process.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createNodeHost, type NodeHost } from '@safepulse/daemon/node-host';
import {
  generateDaemonIpcCredential,
  writeDaemonIpcCredentialFile,
} from '@safepulse/daemon/node-ipc';
import {
  runCli,
  runGhShim,
  type CliIo,
  type CaptureAnchorFn,
  type GhExecOptions,
  type GhExecReal,
  type GhExecResult,
  type GhShimIo,
} from '@safepulse/cli';

const SHIM_BIN = fileURLToPath(new URL('../../bin/safepulse-gh.mjs', import.meta.url));
const FIXED_NOW_MS = Date.parse('2026-02-01T10:00:00Z');

const VALID_ARGV = [
  'pr',
  'create',
  '--repo',
  'acme/widgets',
  '--base',
  'main',
  '--head',
  'feat/one',
  '--title',
  'Add shim',
  '--body',
  'First body',
] as const;

const SUCCESS_EXEC: GhExecResult = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  spawnError: false,
  stdout: 'https://github.com/acme/widgets/pull/1\n',
  stderr: 'warning: PR created\n',
};

interface ShimFixture {
  readonly directory: string;
  readonly runtimeDir: string;
  readonly operatorPath: string;
  readonly instance: string;
  readonly env: Record<string, string>;
  readonly host: NodeHost;
}

const fixtures: ShimFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    try {
      await fixture.host.close();
    } catch {
      // Teardown is best-effort: a daemon that already stopped must not wedge the fixture.
    }
    rmSync(fixture.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

let uuidCounter = 0;

beforeEach(() => {
  uuidCounter = 0;
});

function makeUuid(): string {
  uuidCounter += 1;
  return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
}

function firstIntentId(): string {
  return 'intent-gh-00000000-0000-4000-8000-000000000001';
}

async function startHost(): Promise<ShimFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-gh-shim-'));
  const runtimeDir = directory;
  const agentPath = join(directory, 'agent');
  const operatorPath = join(directory, 'operator');
  const writeAgent = await writeDaemonIpcCredentialFile(agentPath, generateDaemonIpcCredential());
  if (!writeAgent.ok) {
    throw new Error(`fixture could not write the agent credential: ${writeAgent.error.code}`);
  }
  const writeOperator = await writeDaemonIpcCredentialFile(
    operatorPath,
    generateDaemonIpcCredential(),
  );
  if (!writeOperator.ok) {
    throw new Error(`fixture could not write the operator credential: ${writeOperator.error.code}`);
  }
  const instance = 'test-gh-shim';
  const created = await createNodeHost({
    databasePath: join(directory, 'ledger.db'),
    runtimeDir,
    instance,
    agentCredentialPath: agentPath,
    operatorCredentialPath: operatorPath,
  });
  if (!created.ok) {
    throw new Error(`fixture could not create the host: ${created.error.code}`);
  }
  const started = await created.value.start();
  if (!started.ok) {
    throw new Error(`fixture could not start the host: ${started.error.code}`);
  }
  const fixture: ShimFixture = {
    directory,
    runtimeDir,
    operatorPath,
    instance,
    // process.execPath is a real absolute regular executable file, so the
    // production validateRealGhPath checks run with zero bypass hooks.
    env: {
      SAFEPULSE_AGENT_CREDENTIAL: agentPath,
      SAFEPULSE_REAL_GH: process.execPath,
      SAFEPULSE_RUNTIME_DIR: runtimeDir,
      SAFEPULSE_INSTANCE: instance,
      GH_TOKEN: 'test-gh-token',
    },
    host: created.value,
  };
  fixtures.push(fixture);
  return fixture;
}

interface ExecCall {
  readonly realGhPath: string;
  readonly argv: readonly string[];
  readonly options: GhExecOptions;
}

function recordingExec(result: GhExecResult): {
  readonly calls: ExecCall[];
  readonly execReal: GhExecReal;
} {
  const calls: ExecCall[] = [];
  return {
    calls,
    execReal: (realGhPath, argv, options) => {
      calls.push({ realGhPath, argv: [...argv], options });
      return Promise.resolve(result);
    },
  };
}

interface CapturedShim {
  readonly stdout: string[];
  readonly stderr: string[];
  readonly rawStderr: string[];
}

function runShim(
  argv: readonly string[],
  fixture: ShimFixture,
  execReal: GhExecReal,
  env: Readonly<Record<string, string | undefined>> = fixture.env,
  captureAnchor?: CaptureAnchorFn,
): Promise<{ readonly exitCode: number; readonly captured: CapturedShim }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const rawStderr: string[] = [];
  const io: GhShimIo = {
    writeStdout: (chunk) => stdout.push(chunk),
    writeStderr: (line) => stderr.push(line),
    writeRawStderr: (chunk) => rawStderr.push(chunk),
  };
  return runGhShim(argv, io, {
    platform: process.platform,
    env,
    nowMs: () => FIXED_NOW_MS,
    makeUuid,
    execReal,
    ...(captureAnchor === undefined ? {} : { captureAnchor }),
  }).then((exitCode) => ({ exitCode, captured: { stdout, stderr, rawStderr } }));
}

function runOperator(
  fixture: ShimFixture,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string[]; readonly stderr: string[] }> {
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
  ).then((exitCode) => ({ exitCode, stdout, stderr }));
}

function parseEnvelope(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected an envelope object');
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

function errorOf(line: string): Record<string, unknown> {
  const envelope = parseEnvelope(line);
  const result = envelope['result'] as Record<string, unknown> | undefined;
  if (result !== undefined) {
    return result['error'] as Record<string, unknown>;
  }
  return envelope['error'] as Record<string, unknown>;
}

function detailsOf(line: string): Record<string, unknown> {
  return errorOf(line)['details'] as Record<string, unknown>;
}

async function getIntent(
  fixture: ShimFixture,
  intentId: string,
): Promise<{
  readonly record: Record<string, unknown>;
  readonly recordVersion: number;
}> {
  const outcome = await runOperator(fixture, ['intent', 'get', intentId]);
  if (outcome.exitCode !== 0) {
    throw new Error(`intent get failed with exit ${String(outcome.exitCode)}`);
  }
  const envelope = parseEnvelope(singleLine(outcome.stdout));
  const result = envelope['result'] as Record<string, unknown>;
  const value = result['value'] as Record<string, unknown>;
  return {
    record: value['record'] as Record<string, unknown>,
    recordVersion: value['recordVersion'] as number,
  };
}

describe('safepulse-gh shim', () => {
  test('happy path commits the intent and forwards gh stdout/stderr verbatim', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal);

    expect(exitCode).toBe(0);
    expect(captured.stderr).toEqual([]);
    expect(captured.stdout.join('')).toBe(SUCCESS_EXEC.stdout);
    expect(captured.rawStderr.join('')).toBe(SUCCESS_EXEC.stderr);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual([...VALID_ARGV]);

    const { record, recordVersion } = await getIntent(fixture, firstIntentId());
    expect(recordVersion).toBe(3);
    expect(record['state']).toBe('COMMITTED');
    expect(record['dispatch']).not.toBeNull();
    const targets = record['targets'] as readonly Record<string, unknown>[];
    expect(targets[0]?.['anchorRef']).toBeNull();
    expect(targets[0]?.['naturalKey']).toBe('github:acme/widgets:pr:main:feat/one');
    const payload = record['payload'] as Record<string, unknown>;
    expect(payload['storage']).toBe('none');
  });

  test('redacts secrets without altering the argv handed to gh', async () => {
    const fixture = await startHost();
    // Constructed at runtime so gitleaks never sees a literal token.
    const fakeToken = ['ghp', 'a'.repeat(36)].join('_');
    const title = 'Secret-bearing PR title';
    const body = `token: ${fakeToken}`;
    const argv = [
      'pr',
      'create',
      '--repo',
      'acme/widgets',
      '--base',
      'main',
      '--head',
      'feat/secret',
      '--title',
      title,
      '--body',
      body,
    ];
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const { exitCode } = await runShim(argv, fixture, execReal);

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(argv);

    const { record } = await getIntent(fixture, firstIntentId());
    const payload = record['payload'] as Record<string, unknown>;
    expect(payload['storage']).toBe('redacted');
    expect(payload['redactionPolicyVersion']).toBe(1);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(fakeToken);
    expect(serialized).not.toContain('ghp_');
    expect(serialized).not.toContain(title);
    expect(serialized).not.toContain(body);
  });

  test('a reworded duplicate invocation is blocked with E_ALREADY_COMMITTED', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const first = [
      'pr',
      'create',
      '--repo',
      'Acme/Widgets',
      '--base',
      'main',
      '--head',
      'feat/dup',
      '--title',
      'First',
      '--body',
      'First body',
    ];
    expect((await runShim(first, fixture, execReal)).exitCode).toBe(0);
    expect(calls).toHaveLength(1);

    const second = [
      'pr',
      'create',
      '--repo',
      'acme/widgets',
      '--base',
      'main',
      '--head',
      'feat/dup',
      '--title',
      'Different',
      '--body',
      'Different body',
    ];
    const { exitCode, captured } = await runShim(second, fixture, execReal);
    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(errorOf(singleLine(captured.stderr))['code']).toBe('E_ALREADY_COMMITTED');
    expect(calls).toHaveLength(1);
  });

  test('nonzero gh exit settles UNKNOWN_OUTCOME, exits 2, and blocks retry', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec({
      exitCode: 1,
      signal: null,
      timedOut: false,
      spawnError: false,
      stdout: '',
      stderr: 'secret-stderr-must-not-leak',
    });
    const argv = [
      'pr',
      'create',
      '--repo',
      'acme/widgets',
      '--base',
      'main',
      '--head',
      'feat/fail',
      '--title',
      'T',
      '--body',
      'B',
    ];
    const { exitCode, captured } = await runShim(argv, fixture, execReal);

    expect(exitCode).toBe(2);
    expect(captured.stdout).toEqual([]);
    const line = singleLine(captured.stderr);
    expect(parseEnvelope(line)['outcome']).toBe('UNKNOWN');
    expect(detailsOf(line)['settlement']).toBe('confirmed');
    expect(detailsOf(line)['cause']).toBe('COMMAND_FAILED_NONZERO');
    expect(line).not.toContain('secret-stderr-must-not-leak');

    const { record } = await getIntent(fixture, firstIntentId());
    expect(record['state']).toBe('UNKNOWN_OUTCOME');
    const stateReason = record['stateReason'] as Record<string, unknown>;
    expect(stateReason['code']).toBe('COMMAND_FAILED_NONZERO');

    const retry = await runShim(argv, fixture, execReal);
    expect(retry.exitCode).toBe(1);
    expect(errorOf(singleLine(retry.captured.stderr))['code']).toBe(
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );
    expect(calls).toHaveLength(1);
  });

  test('signal and timeout settle CANCELLED_IN_FLIGHT and exit 2', async () => {
    const fixture = await startHost();
    const { execReal } = recordingExec({
      exitCode: null,
      signal: 'SIGTERM',
      timedOut: true,
      spawnError: false,
      stdout: '',
      stderr: '',
    });
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal);

    expect(exitCode).toBe(2);
    expect(captured.stdout).toEqual([]);
    const line = singleLine(captured.stderr);
    expect(parseEnvelope(line)['outcome']).toBe('UNKNOWN');
    expect(detailsOf(line)['cause']).toBe('CANCELLED_IN_FLIGHT');
    const { record } = await getIntent(fixture, firstIntentId());
    expect(record['state']).toBe('UNKNOWN_OUTCOME');
    const stateReason = record['stateReason'] as Record<string, unknown>;
    expect(stateReason['code']).toBe('CANCELLED_IN_FLIGHT');
  });

  test('a thrown execReal after dispatch settles UNKNOWN_OUTCOME (never markFailedSafe)', async () => {
    const fixture = await startHost();
    const execReal: GhExecReal = () => Promise.reject(new Error('synthetic spawn failure'));
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal);

    expect(exitCode).toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(parseEnvelope(singleLine(captured.stderr))['outcome']).toBe('UNKNOWN');
    const { record } = await getIntent(fixture, firstIntentId());
    expect(record['state']).toBe('UNKNOWN_OUTCOME');
  });

  test('exit 0 with an unconfirmed settlement exits 2 and never reports success', async () => {
    const fixture = await startHost();
    const execReal: GhExecReal = async () => {
      await fixture.host.close();
      return SUCCESS_EXEC;
    };
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal);

    expect(exitCode).toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(captured.rawStderr).toEqual([]);
    const line = singleLine(captured.stderr);
    expect(parseEnvelope(line)['outcome']).toBe('UNKNOWN');
    expect(detailsOf(line)['settlement']).toBe('unconfirmed');
  });

  test('a quiesced daemon refuses prepareIntent with E_DAEMON_NOT_READY', async () => {
    const fixture = await startHost();
    const quiesced = await runOperator(fixture, ['quiesce']);
    expect(quiesced.exitCode).toBe(0);

    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal);
    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(errorOf(singleLine(captured.stderr))['code']).toBe('E_DAEMON_NOT_READY');
    expect(calls).toHaveLength(0);
  });

  test('an operator credential on the agent listener fails with E_DAEMON_UNAUTHORIZED', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const env = { ...fixture.env, SAFEPULSE_AGENT_CREDENTIAL: fixture.operatorPath };
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal, env);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(errorOf(singleLine(captured.stderr))['code']).toBe('E_DAEMON_UNAUTHORIZED');
    expect(calls).toHaveLength(0);
  });

  test('SAFEPULSE_REAL_GH pointing at the shim is refused with E_CLI_USAGE', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const env = { ...fixture.env, SAFEPULSE_REAL_GH: SHIM_BIN };
    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal, env);

    expect(exitCode).toBe(1);
    expect(captured.stdout).toEqual([]);
    const error = errorOf(singleLine(captured.stderr));
    expect(error['code']).toBe('E_CLI_USAGE');
    expect(error['message']).toBe('SAFEPULSE_REAL_GH must not point to the safepulse-gh shim');
    expect(calls).toHaveLength(0);
  });

  test('unmodelled commands are refused with exit 3 and write no intents', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    for (const argv of [
      ['pr', 'merge', '1'],
      ['pr', 'list'],
      ['pr', 'create', '--help'],
      ['pr', 'create', '--dry-run'],
      ['pr', 'create', '--web'],
      ['pr', 'create', '--base', 'main', '--head', 'feat/one', '--title', 'T', '--body', 'B'],
    ] as const) {
      const { exitCode, captured } = await runShim(argv, fixture, execReal);
      expect(exitCode).toBe(3);
      expect(captured.stdout).toEqual([]);
      expect(errorOf(singleLine(captured.stderr))['code']).toBe('E_SHIM_REFUSED');
    }
    expect(calls).toHaveLength(0);

    const lookup = await runOperator(fixture, ['intent', 'get', firstIntentId()]);
    expect(lookup.exitCode).toBe(1);
    expect(errorOf(singleLine(lookup.stderr))['code']).toBe('E_LEDGER_NOT_FOUND');
  });

  test('SAFEPULSE_* variables are stripped from the child env while GH_TOKEN survives', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const env = { ...fixture.env, SAFEPULSE_AGENT_ID: 'agent-gh-test', GH_TOKEN: 'keep-me' };
    const { exitCode } = await runShim(VALID_ARGV, fixture, execReal, env);

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    const childEnv = calls[0]?.options.env ?? {};
    for (const key of Object.keys(childEnv)) {
      expect(key.toUpperCase().startsWith('SAFEPULSE_')).toBe(false);
    }
    expect(childEnv['GH_TOKEN']).toBe('keep-me');
  });

  test('a configured read token captures a pre-dispatch anchor that is persisted on the intent', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const token = ['anchor', 'read', 'token', 'value'].join('-');
    const env = { ...fixture.env, SAFEPULSE_GITHUB_READ_TOKEN: token };
    let captureCalls = 0;
    const captureAnchor: CaptureAnchorFn = (naturalKey, readToken) => {
      captureCalls += 1;
      expect(naturalKey).toBe('github:acme/widgets:pr:main:feat/one');
      expect(readToken).toBe(token);
      return Promise.resolve({ ok: true, anchorRef: 'ghpr1:m10:t1767225600' });
    };

    const { exitCode } = await runShim(VALID_ARGV, fixture, execReal, env, captureAnchor);

    expect(exitCode).toBe(0);
    expect(captureCalls).toBe(1);
    expect(calls).toHaveLength(1);
    const childEnv = calls[0]?.options.env ?? {};
    expect(childEnv['SAFEPULSE_GITHUB_READ_TOKEN']).toBeUndefined();
    expect(JSON.stringify(calls[0]?.options.env)).not.toContain(token);

    const { record } = await getIntent(fixture, firstIntentId());
    const targets = record['targets'] as readonly Record<string, unknown>[];
    expect(targets[0]?.['anchorRef']).toBe('ghpr1:m10:t1767225600');
  });

  test('a failed anchor capture refuses before any intent is prepared or gh is invoked', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const token = ['anchor', 'read', 'token', 'value'].join('-');
    const env = { ...fixture.env, SAFEPULSE_GITHUB_READ_TOKEN: token };
    let captureCalls = 0;
    const captureAnchor: CaptureAnchorFn = () => {
      captureCalls += 1;
      return Promise.resolve({ ok: false, reason: 'http-timeout' });
    };

    const { exitCode, captured } = await runShim(VALID_ARGV, fixture, execReal, env, captureAnchor);

    expect(exitCode).toBe(1);
    expect(captureCalls).toBe(1);
    expect(calls).toHaveLength(0);
    expect(captured.stdout).toEqual([]);
    expect(captured.rawStderr).toEqual([]);
    expect(errorOf(singleLine(captured.stderr))['code']).toBe('E_SHIM_ANCHOR');

    const lookup = await runOperator(fixture, ['intent', 'get', firstIntentId()]);
    expect(lookup.exitCode).toBe(1);
    expect(errorOf(singleLine(lookup.stderr))['code']).toBe('E_LEDGER_NOT_FOUND');
  });

  test('anchor failure envelopes never contain the read token, even for hostile captureAnchor results', async () => {
    const fixture = await startHost();
    const { execReal, calls } = recordingExec(SUCCESS_EXEC);
    const token = ['ghp', 'a'.repeat(36)].join('_');
    const env = { ...fixture.env, SAFEPULSE_GITHUB_READ_TOKEN: token };

    const throwing: CaptureAnchorFn = () => {
      throw new Error(`token was ${token}`);
    };
    const throwingOutcome = await runShim(VALID_ARGV, fixture, execReal, env, throwing);
    expect(throwingOutcome.exitCode).toBe(1);
    expect(JSON.stringify(throwingOutcome.captured)).not.toContain(token);
    expect(errorOf(singleLine(throwingOutcome.captured.stderr))['code']).toBe('E_SHIM_ANCHOR');

    const leaking: CaptureAnchorFn = () => Promise.resolve({ ok: false, reason: token });
    const leakingOutcome = await runShim(VALID_ARGV, fixture, execReal, env, leaking);
    expect(leakingOutcome.exitCode).toBe(1);
    expect(JSON.stringify(leakingOutcome.captured)).not.toContain(token);
    expect(errorOf(singleLine(leakingOutcome.captured.stderr))['code']).toBe('E_SHIM_ANCHOR');

    expect(calls).toHaveLength(0);
  });
});

function binEnv(
  fixture: ShimFixture,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.toUpperCase().startsWith('SAFEPULSE_')) {
      continue;
    }
    cleaned[key] = value;
  }
  return { ...cleaned, ...fixture.env, ...overrides };
}

function runBin(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [SHIM_BIN, ...args],
      { shell: false, env: { ...env }, timeout: 30_000 },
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
  });
}

describe('bin/safepulse-gh.mjs subprocess', () => {
  test('pr merge 1 exits 3 with E_SHIM_REFUSED', async () => {
    const fixture = await startHost();
    const outcome = await runBin(['pr', 'merge', '1'], binEnv(fixture));
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stdout).toBe('');
    expect(errorOf(outcome.stderr.trim())['code']).toBe('E_SHIM_REFUSED');
  });

  test('missing SAFEPULSE_AGENT_CREDENTIAL exits 1 with E_CLI_USAGE', async () => {
    const fixture = await startHost();
    const env = binEnv(fixture);
    delete env['SAFEPULSE_AGENT_CREDENTIAL'];
    const outcome = await runBin(['pr', 'create', '--help'], env);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toBe('');
    expect(errorOf(outcome.stderr.trim())['code']).toBe('E_CLI_USAGE');
  });
});

describe.skipIf(process.platform === 'win32')('bin/safepulse-gh.mjs POSIX happy path', () => {
  test('executes a fake gh script and records COMMITTED', async () => {
    const fixture = await startHost();
    const fakeGhPath = join(fixture.directory, 'fake-gh.mjs');
    const prUrl = 'https://github.com/acme/widgets/pull/7';
    writeFileSync(
      fakeGhPath,
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${prUrl}\n`)});\n`,
      { mode: 0o755 },
    );
    const outcome = await runBin(
      [
        'pr',
        'create',
        '--repo',
        'acme/widgets',
        '--base',
        'main',
        '--head',
        'feat/bin',
        '--title',
        'Bin PR',
        '--body',
        'Bin body',
      ],
      binEnv(fixture, { SAFEPULSE_REAL_GH: fakeGhPath }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(`${prUrl}\n`);

    const db = new DatabaseSync(join(fixture.directory, 'ledger.db'), { readOnly: true });
    try {
      const row = db.prepare('SELECT state FROM intents').get() as { state: string } | undefined;
      expect(row?.state).toBe('COMMITTED');
    } finally {
      db.close();
    }
  });
});
