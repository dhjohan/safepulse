/**
 * `safepulse` operator CLI: argv parsing to a bounded JSON envelope.
 *
 * One invocation, one connection, one request, one outcome. Successes go to
 * stdout and failures to stderr, one single-line JSON envelope each; exit codes
 * follow ADR 0010:
 *
 *   0 - confirmed success
 *   1 - usage / config / refusal / domain failure
 *   2 - outcome unknown (timeout/disconnect after the request was sent, or an
 *       UNKNOWN outcome frame)
 *
 * No banner, no ads, no credential material: error envelopes carry the
 * daemon's own bounded `{ code, message, details, agentActions }` shape, which
 * never carries file paths, credential bytes, or raw flags. Messages are
 * re-bounded here to printable ASCII of at most 200 characters regardless of
 * their source, so a raw argv value can never be echoed verbatim.
 *
 * `E_CLI_USAGE` is a CLI-local code: it is not part of `DAEMON_ERROR_CODES`,
 * `LEDGER_STORAGE_ERROR_CODES`, or `SCHEMA_ERROR_CODES`. A consumer that parses
 * CLI stderr must not assume it can decode every envelope with
 * `parseDaemonIpcResponse`; usage/config failures carry `E_CLI_USAGE` instead.
 *
 * Lifecycle note: a clean `shutdown` tears the IPC listener down before the
 * response frame is written, so `safepulse shutdown` over IPC exits 2 with an
 * `UNKNOWN` outcome envelope rather than 0. That is the conservative outcome
 * contract (ADR 0005 / ADR 0010), not a hang or a lost mutation.
 */

import {
  connectDaemonIpcClient,
  loadDaemonIpcCredentialFile,
  resolveDaemonIpcEndpoint,
} from '@safepulse/daemon/node-ipc';
import {
  DAEMON_IPC_PROTOCOL_VERSION,
  parseDaemonIpcRequest,
  type OperatorIpcOperation,
} from '@safepulse/daemon';

import { parseCliArgv, type CliCommandKind, type CliCommandOptions } from './argv.js';
import { errorEnvelopeLine, unknownOutcomeEnvelopeLine } from './envelope.js';

/** The one correlation id a one-shot invocation carries. */
export const CLI_REQUEST_ID = 'cli-1';

const OPERATION_FOR: Readonly<Record<CliCommandKind, OperatorIpcOperation>> = {
  status: 'status',
  describe: 'describe',
  'integrity-inspect': 'inspectIntegrity',
  'intent-get': 'getIntent',
  'claims-list': 'listClaims',
  'recovery-run': 'runRecovery',
  'retention-run': 'runRetention',
  quiesce: 'quiesce',
  resume: 'resume',
  reacquire: 'reacquire',
  shutdown: 'shutdown',
};

export interface CliIo {
  writeStdout(line: string): void;
  writeStderr(line: string): void;
}

export interface RunCliOptions {
  /** Platform override; defaults to the host. Mirrors the parse/resolve seams. */
  platform?: string;
}

function argsFor(command: CliCommandOptions): Record<string, unknown> {
  switch (command.kind) {
    case 'status':
    case 'describe':
    case 'integrity-inspect':
    case 'resume':
    case 'reacquire':
      return {};
    case 'intent-get':
    case 'claims-list':
      return { intentId: command.intentId };
    case 'recovery-run':
      return { recoveredAt: command.recoveredAt };
    case 'retention-run':
      return {
        retainedAt: command.retainedAt,
        maxFailedSafeAgeDays: command.maxFailedSafeAgeDays,
        batchSize: command.batchSize,
      };
    case 'quiesce':
    case 'shutdown':
      return command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs };
  }
}

const defaultIo: CliIo = {
  writeStdout: (line) => {
    process.stdout.write(`${line}\n`);
  },
  writeStderr: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

/**
 * Runs one `safepulse` invocation and returns its exit code (0 | 1 | 2).
 *
 * Output is single-line JSON: the success envelope on stdout, the failure or
 * UNKNOWN-outcome envelope on stderr. Callers never see a banner.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIo = defaultIo,
  options: RunCliOptions = {},
): Promise<number> {
  const platform = options.platform ?? process.platform;

  const parsed = parseCliArgv(argv, { platform });
  if (!parsed.ok) {
    io.writeStderr(
      errorEnvelopeLine(CLI_REQUEST_ID, {
        code: 'E_CLI_USAGE',
        message: parsed.error,
        details: { field: 'usage' },
        agentActions: ['operator-action'],
      }),
    );
    return 1;
  }
  const { command, connection } = parsed.options;

  // Build and validate the IPC request before opening an authenticated
  // connection. If argv.ts ever drifted from protocol.ts, this fails closed
  // locally with a bounded envelope instead of connecting and authenticating
  // first.
  const request = {
    v: DAEMON_IPC_PROTOCOL_VERSION,
    id: CLI_REQUEST_ID,
    operation: OPERATION_FOR[command.kind],
    args: argsFor(command),
  };
  const validated = parseDaemonIpcRequest(request, 'operator');
  if (!validated.ok) {
    io.writeStderr(errorEnvelopeLine(CLI_REQUEST_ID, validated.error));
    return 1;
  }

  const endpoint = resolveDaemonIpcEndpoint({
    instance: connection.instance,
    role: 'operator',
    ...(connection.runtimeDir === undefined ? {} : { runtimeDir: connection.runtimeDir }),
    platform,
  });
  if (!endpoint.ok) {
    io.writeStderr(errorEnvelopeLine(CLI_REQUEST_ID, endpoint.error));
    return 1;
  }

  const credential = await loadDaemonIpcCredentialFile(connection.operatorCredential, { platform });
  if (!credential.ok) {
    io.writeStderr(errorEnvelopeLine(CLI_REQUEST_ID, credential.error));
    return 1;
  }

  const clientResult = await connectDaemonIpcClient({
    path: endpoint.value.path,
    credential: credential.value,
    ...(connection.responseTimeoutMs === undefined
      ? {}
      : { responseTimeoutMs: connection.responseTimeoutMs }),
  });
  if (!clientResult.ok) {
    io.writeStderr(errorEnvelopeLine(CLI_REQUEST_ID, clientResult.error));
    return 1;
  }
  const client = clientResult.value;

  try {
    const response = await client.call(validated.value);
    if (!response.ok) {
      if (response.error.code === 'E_DAEMON_OUTCOME_UNKNOWN') {
        io.writeStderr(unknownOutcomeEnvelopeLine(CLI_REQUEST_ID, response.error));
        return 2;
      }
      io.writeStderr(errorEnvelopeLine(CLI_REQUEST_ID, response.error));
      return 1;
    }

    const envelope = response.value;
    if ('outcome' in envelope) {
      io.writeStderr(JSON.stringify(envelope));
      return 2;
    }
    if (envelope.result.ok) {
      io.writeStdout(JSON.stringify(envelope));
      return 0;
    }
    io.writeStderr(JSON.stringify(envelope));
    return 1;
  } finally {
    await client.close();
  }
}
