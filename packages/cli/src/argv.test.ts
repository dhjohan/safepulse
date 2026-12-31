/**
 * `parseCliArgv`: the pure command/flag boundary of the operator CLI.
 *
 * Every branch is checked here so that a rejected flag can never reach the
 * daemon: the parse layer is the only place a user's argv becomes a request.
 */

import { describe, expect, test } from 'vitest';

import {
  DEFAULT_INSTANCE,
  MAX_RETENTION_BATCH_SIZE,
  parseCliArgv,
  type CliCommandOptions,
} from './argv.js';

const TS = '2026-02-01T10:00:00Z';
const VALID_INTENT_ID = 'intent-cli-0001';
const PARENT = { platform: 'linux' } as const;
const WINDOWS = { platform: 'win32' } as const;

function parse(argv: readonly string[], parent: { platform: string } = PARENT) {
  return parseCliArgv(argv, parent);
}

function parseOk(argv: readonly string[], parent: { platform: string } = PARENT) {
  const result = parse(argv, parent);
  if (!result.ok) {
    throw new Error(`expected success, received: ${result.error}`);
  }
  return result.options;
}

function parseError(argv: readonly string[], parent: { platform: string } = PARENT): string {
  const result = parse(argv, parent);
  if (result.ok) {
    throw new Error('expected a parse failure');
  }
  return result.error;
}

/** Narrows the discriminated command union to its optional timeout field. */
function timeoutOf(command: CliCommandOptions): number | undefined {
  return command.kind === 'quiesce' || command.kind === 'shutdown' ? command.timeoutMs : undefined;
}

describe('parseCliArgv', () => {
  test('accepts status with connection flags and defaults the instance', () => {
    const options = parseOk(['status', '--operator-credential', 'c.txt'], WINDOWS);
    expect(options.command.kind).toBe('status');
    expect(options.connection.instance).toBe(DEFAULT_INSTANCE);
    expect(options.connection.operatorCredential).toBe('c.txt');
    expect(options.connection.runtimeDir).toBeUndefined();
    expect(options.connection.responseTimeoutMs).toBeUndefined();
  });

  test('accepts the read-only command forms', () => {
    expect(parseOk(['describe', '--operator-credential', 'c.txt'], WINDOWS).command.kind).toBe(
      'describe',
    );
    expect(
      parseOk(['integrity', 'inspect', '--operator-credential', 'c.txt'], WINDOWS).command.kind,
    ).toBe('integrity-inspect');
    expect(
      parseOk(['intent', 'get', VALID_INTENT_ID, '--operator-credential', 'c.txt'], WINDOWS)
        .command,
    ).toMatchObject({ kind: 'intent-get', intentId: VALID_INTENT_ID });
    expect(
      parseOk(['claims', 'list', VALID_INTENT_ID, '--operator-credential', 'c.txt'], WINDOWS)
        .command,
    ).toMatchObject({ kind: 'claims-list', intentId: VALID_INTENT_ID });
  });

  test('accepts the lifecycle commands with and without a timeout', () => {
    expect(
      timeoutOf(parseOk(['quiesce', '--operator-credential', 'c.txt'], WINDOWS).command),
    ).toBeUndefined();
    expect(
      timeoutOf(
        parseOk(['quiesce', '--timeout-ms', '100', '--operator-credential', 'c.txt'], WINDOWS)
          .command,
      ),
    ).toBe(100);
    expect(parseOk(['resume', '--operator-credential', 'c.txt'], WINDOWS).command.kind).toBe(
      'resume',
    );
    expect(parseOk(['reacquire', '--operator-credential', 'c.txt'], WINDOWS).command.kind).toBe(
      'reacquire',
    );
    expect(
      timeoutOf(
        parseOk(['shutdown', '--timeout-ms', '5', '--operator-credential', 'c.txt'], WINDOWS)
          .command,
      ),
    ).toBe(5);
  });

  test('accepts recovery run with a validated timestamp', () => {
    const options = parseOk(
      ['recovery', 'run', '--recovered-at', TS, '--operator-credential', 'c.txt'],
      WINDOWS,
    );
    expect(options.command).toMatchObject({ kind: 'recovery-run', recoveredAt: TS });
  });

  test('accepts retention run with all required flags and boundary values', () => {
    const options = parseOk(
      [
        'retention',
        'run',
        '--retained-at',
        TS,
        '--max-failed-safe-age-days',
        '0',
        '--batch-size',
        String(MAX_RETENTION_BATCH_SIZE),
        '--operator-credential',
        'c.txt',
      ],
      WINDOWS,
    );
    expect(options.command).toMatchObject({
      kind: 'retention-run',
      retainedAt: TS,
      maxFailedSafeAgeDays: 0,
      batchSize: MAX_RETENTION_BATCH_SIZE,
    });
  });

  test('rejects an unknown command and an extra positional', () => {
    expect(parseError(['wat', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unknown command: wat',
    );
    expect(parseError(['status', 'extra', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unexpected argument: extra',
    );
    expect(parseError(['integrity', 'check', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unknown command: integrity check',
    );
    expect(parseError(['intent', 'skip', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unknown command: intent skip',
    );
  });

  test('rejects an empty invocation', () => {
    expect(parseError([], WINDOWS)).toBe('no command given');
  });

  test('rejects rejected flags unconditionally', () => {
    expect(
      parseError(['status', '--role', 'agent', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('unsupported flag: --role');
    expect(
      parseError(['status', '--endpoint', 'x', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('unsupported flag: --endpoint');
  });

  test('rejects unknown flags and flags without a value', () => {
    expect(parseError(['status', '--wat', 'x', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unknown flag: --wat',
    );
    expect(parseError(['status', '--instance', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'flag --instance requires a value',
    );
    expect(parseError(['status', '--operator-credential'], WINDOWS)).toBe(
      'flag --operator-credential requires a value',
    );
  });

  test('rejects duplicate flags', () => {
    expect(
      parseError(
        ['status', '--instance', 'one', '--instance', 'two', '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('duplicate flag: --instance');
  });

  test('requires --operator-credential and validates the intentId', () => {
    expect(parseError(['status'], WINDOWS)).toBe('missing required flag: --operator-credential');
    expect(parseError(['intent', 'get', 'short', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'invalid intentId: expected an identifier of 8-64 characters',
    );
    expect(
      parseError(
        ['claims', 'list', `intent-toolong-${'a'.repeat(60)}`, '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('invalid intentId: expected an identifier of 8-64 characters');
  });

  test('requires the runtime dir on POSIX and ignores it on Windows', () => {
    expect(parseError(['status', '--operator-credential', 'c.txt'], PARENT)).toBe(
      'missing required flag: --runtime-dir (required on POSIX)',
    );
    const options = parseOk(
      [
        'status',
        '--instance',
        'default-host',
        '--operator-credential',
        'c.txt',
        '--runtime-dir',
        '/run/safepulse',
      ],
      PARENT,
    );
    expect(options.connection.runtimeDir).toBe('/run/safepulse');
    expect(options.connection.instance).toBe('default-host');

    // On Windows --runtime-dir is accepted (the parser keeps it) even though the
    // endpoint resolver ignores it, and its absence is not an error.
    const withRuntimeDir = parseOk(
      ['status', '--operator-credential', 'c.txt', '--runtime-dir', 'C:\\runtime'],
      WINDOWS,
    );
    expect(withRuntimeDir.connection.runtimeDir).toBe('C:\\runtime');
    const withoutRuntimeDir = parseOk(['status', '--operator-credential', 'c.txt'], WINDOWS);
    expect(withoutRuntimeDir.connection.runtimeDir).toBeUndefined();
  });

  test('rejects command-specific flags on the wrong commands', () => {
    expect(
      parseError(['status', '--timeout-ms', '100', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('unsupported flag for command: --timeout-ms');
    expect(
      parseError(['quiesce', '--batch-size', '5', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('unsupported flag for command: --batch-size');
    expect(
      parseError(
        ['intent', 'get', VALID_INTENT_ID, '--recovered-at', TS, '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('unsupported flag for command: --recovered-at');
  });

  test('rejects recovery and retention flags on wrong commands and missing required flags', () => {
    expect(parseError(['recovery', 'run', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'missing required flag: --recovered-at',
    );
    expect(
      parseError(
        ['retention', 'run', '--retained-at', TS, '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('missing required flag: --max-failed-safe-age-days');
    expect(
      parseError(
        [
          'retention',
          'run',
          '--retained-at',
          TS,
          '--max-failed-safe-age-days',
          '100',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('missing required flag: --batch-size');
  });

  test('validates timestamps and rejects invalid ones', () => {
    expect(
      parseError(
        [
          'recovery',
          'run',
          '--recovered-at',
          '2026-02-01T10:00:00+00:00',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('invalid --recovered-at: expected a UTC RFC 3339 timestamp (e.g. 2026-02-01T10:00:00Z)');
    expect(
      parseError(
        [
          'retention',
          'run',
          '--retained-at',
          '2023-02-29T10:00:00Z',
          '--max-failed-safe-age-days',
          '0',
          '--batch-size',
          '1',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('invalid --retained-at: expected a UTC RFC 3339 timestamp (e.g. 2026-02-01T10:00:00Z)');
  });

  test('validates integers: positive timeout, non-negative days, bounded batch size', () => {
    expect(
      parseError(['quiesce', '--timeout-ms', '0', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('invalid --timeout-ms: expected a positive integer');
    expect(
      parseError(['quiesce', '--timeout-ms', '1.5', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('invalid --timeout-ms: expected a positive integer');
    expect(
      parseError(
        [
          'retention',
          'run',
          '--retained-at',
          TS,
          '--max-failed-safe-age-days',
          '-1',
          '--batch-size',
          '1',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('invalid --max-failed-safe-age-days: expected an integer >= 0');
    expect(
      parseError(
        [
          'retention',
          'run',
          '--retained-at',
          TS,
          '--max-failed-safe-age-days',
          '0',
          '--batch-size',
          '0',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('invalid --batch-size: expected an integer between 1 and 500');
    expect(
      parseError(
        [
          'retention',
          'run',
          '--retained-at',
          TS,
          '--max-failed-safe-age-days',
          '0',
          '--batch-size',
          '501',
          '--operator-credential',
          'c.txt',
        ],
        WINDOWS,
      ),
    ).toBe('invalid --batch-size: expected an integer between 1 and 500');
  });

  test('validates --response-timeout-ms', () => {
    expect(
      parseError(
        ['status', '--response-timeout-ms', '0', '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('invalid --response-timeout-ms: expected a positive integer');
    const options = parseOk(
      ['status', '--response-timeout-ms', '5000', '--operator-credential', 'c.txt'],
      WINDOWS,
    );
    expect(options.connection.responseTimeoutMs).toBe(5000);
  });

  test('never echoes raw argv values verbatim in error messages', () => {
    // A secret embedded in a flag token is stripped down to the flag name.
    expect(
      parseError(
        ['status', '--credential=hunter2secret', '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('unknown flag: --credential');
    // A secret passed as a value cannot reach the message.
    expect(
      parseError(
        ['quiesce', '--timeout-ms', 'topsecret', '--operator-credential', 'c.txt'],
        WINDOWS,
      ),
    ).toBe('invalid --timeout-ms: expected a positive integer');
    // An oversized positional argument is truncated, never echoed whole.
    expect(parseError(['status', 'x'.repeat(500), '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      `unexpected argument: ${'x'.repeat(32)}`,
    );
    // Control characters in a positional are not echoed.
    expect(parseError(['status', 'evil\nnow', '--operator-credential', 'c.txt'], WINDOWS)).toBe(
      'unexpected argument: evil',
    );
  });

  test('rejects an empty --instance and an empty credential value', () => {
    expect(
      parseError(['status', '--instance', '', '--operator-credential', 'c.txt'], WINDOWS),
    ).toBe('invalid --instance: expected a non-empty value');
    expect(parseError(['status', '--operator-credential', ''], WINDOWS)).toBe(
      'missing required flag: --operator-credential',
    );
  });
});
