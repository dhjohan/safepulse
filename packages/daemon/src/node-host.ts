/**
 * The ledgerd host (the `./node-host` export).
 *
 * The host is a thin host process in `@safepulse/daemon`: it wraps
 * `createCoordinator` (which opens the ledger, runs recovery, and binds the
 * IPC listeners as model effects) and the `node-ipc` credential/endpoint
 * helpers (credential files are loaded or provisioned here, before any
 * coordinator or database exists).
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { DaemonStatus } from './index.js';
import { daemonFailure, daemonOk, type CoordinatorResult, type DaemonResult } from './errors.js';
import { ensureDaemonIpcRuntimeDirectory } from './node-ipc-endpoints.js';
import { createCoordinator, type DaemonIpcOptions } from './node-store.js';
import {
  generateDaemonIpcCredential,
  loadDaemonIpcCredentialFile,
  writeDaemonIpcCredentialFile,
  type DaemonIpcCredentials,
} from './node-ipc-credentials.js';

/** Options for the host; mirrors the CLI flags. */
export interface NodeHostOptions {
  readonly databasePath: string;
  readonly instance?: string;
  readonly runtimeDir?: string;
  readonly agentCredentialPath?: string;
  readonly operatorCredentialPath?: string;
}

/**
 * The host-only lifecycle facade. The agent/operator facades stay reachable
 * only over IPC; the host owns start/status/close.
 */
export interface NodeHost {
  readonly start: () => Promise<CoordinatorResult<DaemonStatus>>;
  readonly status: () => DaemonStatus;
  readonly close: () => Promise<CoordinatorResult<DaemonStatus>>;
}

export type NodeHostResult = DaemonResult<NodeHost>;

const DEFAULT_HOST_INSTANCE = 'ledgerd';

/** argv flags accepted by the host CLI. */
const NODE_HOST_FLAGS = [
  '--database',
  '--instance',
  '--runtime-dir',
  '--agent-credential',
  '--operator-credential',
] as const;

type NodeHostArgvParseResult =
  | { readonly ok: true; readonly options: NodeHostOptions }
  | { readonly ok: false; readonly error: string };

/** Parses host CLI argv. `--database` is required; other flags are optional. */
export function parseNodeHostArgv(argv: readonly string[]): NodeHostArgvParseResult {
  let databasePath: string | undefined;
  let instance: string | undefined;
  let runtimeDir: string | undefined;
  let agentCredentialPath: string | undefined;
  let operatorCredentialPath: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (!flag?.startsWith('--')) {
      return { ok: false, error: `unexpected argument: ${String(flag)}` };
    }
    if (!(NODE_HOST_FLAGS as readonly string[]).includes(flag)) {
      return { ok: false, error: `unknown flag: ${flag}` };
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, error: `flag ${flag} requires a value` };
    }
    switch (flag) {
      case '--database':
        databasePath = value;
        break;
      case '--instance':
        instance = value;
        break;
      case '--runtime-dir':
        runtimeDir = value;
        break;
      case '--agent-credential':
        agentCredentialPath = value;
        break;
      case '--operator-credential':
        operatorCredentialPath = value;
        break;
    }
    index++;
  }

  if (databasePath === undefined) {
    return { ok: false, error: '--database is required' };
  }
  return {
    ok: true,
    options: {
      databasePath,
      ...(instance === undefined ? {} : { instance }),
      ...(runtimeDir === undefined ? {} : { runtimeDir }),
      ...(agentCredentialPath === undefined ? {} : { agentCredentialPath }),
      ...(operatorCredentialPath === undefined ? {} : { operatorCredentialPath }),
    },
  };
}

/**
 * Ensures the directory that will receive a provisioned agent credential
 * exists before the write. The transport creates the owner-only POSIX runtime
 * directory only at bind time, which is after this provisioning step; an
 * explicitly requested credential path is the deployer's responsibility and
 * is never auto-created.
 */
async function ensureAgentCredentialDirectory(
  options: NodeHostOptions,
): Promise<DaemonResult<void>> {
  if (options.agentCredentialPath !== undefined || options.runtimeDir === undefined) {
    return daemonOk(undefined);
  }
  if (process.platform === 'win32') {
    try {
      await mkdir(options.runtimeDir, { recursive: true });
      return daemonOk(undefined);
    } catch {
      return daemonFailure(
        'E_DAEMON_CONFIG',
        'the runtime directory could not be created',
        { field: 'runtimeDir' },
        ['operator-action'],
      );
    }
  }
  const ensured = await ensureDaemonIpcRuntimeDirectory(options.runtimeDir);
  if (!ensured.ok) {
    return ensured;
  }
  return daemonOk(undefined);
}

/**
 * Creates a host: it resolves the role credentials (loading the agent file
 * if present and provisioning a fresh one otherwise; an explicitly requested
 * operator file must load), then wraps `createCoordinator` with the IPC
 * options. Failures are bounded results, never exceptions.
 */
export async function createNodeHost(options: NodeHostOptions): Promise<NodeHostResult> {
  const agentPath =
    options.agentCredentialPath ??
    (options.runtimeDir === undefined ? undefined : join(options.runtimeDir, 'agent'));
  if (agentPath === undefined) {
    return daemonFailure(
      'E_DAEMON_CONFIG',
      'an agent credential path is required (--agent-credential or --runtime-dir)',
      { field: 'agentCredentialPath' },
      ['operator-action'],
    );
  }

  let agent: Buffer;
  const loadedAgent = await loadDaemonIpcCredentialFile(agentPath);
  if (loadedAgent.ok) {
    agent = loadedAgent.value;
  } else if (existsSync(agentPath)) {
    // An existing but invalid file is never overwritten (`writeDaemonIpcCredentialFile`
    // uses 'wx'), so surface the original load refusal: the real fault is the
    // file's content or POSIX mode, not a failed write.
    return loadedAgent;
  } else {
    // Provision a fresh agent credential file, creating the runtime directory
    // first when this is the derived default location.
    const ensured = await ensureAgentCredentialDirectory(options);
    if (!ensured.ok) {
      return ensured;
    }
    const credential = generateDaemonIpcCredential();
    const written = await writeDaemonIpcCredentialFile(agentPath, credential);
    if (!written.ok) {
      return written;
    }
    agent = credential;
  }

  let operator: Buffer | undefined;
  if (options.operatorCredentialPath !== undefined) {
    const loadedOperator = await loadDaemonIpcCredentialFile(options.operatorCredentialPath);
    if (!loadedOperator.ok) {
      return loadedOperator;
    }
    operator = loadedOperator.value;
  }

  const credentials: DaemonIpcCredentials =
    operator === undefined ? { agent } : { agent, operator };

  const ipcOptions: DaemonIpcOptions = {
    instance: options.instance ?? DEFAULT_HOST_INSTANCE,
    credentials,
    ...(options.runtimeDir === undefined ? {} : { runtimeDir: options.runtimeDir }),
  };

  const created = createCoordinator({
    databasePath: options.databasePath,
    ipc: ipcOptions,
  });
  if (!created.ok) {
    return created;
  }
  return daemonOk({
    start: () => created.value.start(),
    status: () => created.value.status(),
    close: () => created.value.close(),
  });
}

/**
 * CLI entry: parse argv, create the host, start it, and keep running until
 * SIGINT/SIGTERM, then close. Returns the process exit code.
 */
export async function startNodeHost(argv: readonly string[]): Promise<number> {
  const parsed = parseNodeHostArgv(argv);
  if (!parsed.ok) {
    return 1;
  }
  const created = await createNodeHost(parsed.options);
  if (!created.ok) {
    return 1;
  }
  const startResult = await created.value.start();
  if (!startResult.ok) {
    await created.value.close();
    return 1;
  }
  await new Promise<void>((resolve) => {
    const finish = () => {
      void created.value.close().then(() => {
        resolve();
      });
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });
  return 0;
}
