/**
 * Role credentials for `@safepulse/daemon/node-ipc`.
 *
 * Each listener has its own 32-byte credential, stored outside the repository
 * in a protected runtime file as canonical unpadded base64url text. The pure
 * protocol module owns the wire shape; this module owns generation, file
 * loading, and constant-time comparison. Credential material is never copied
 * into an error detail, log line, envelope, or ledger record.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import { DAEMON_IPC_CREDENTIAL_BYTES, DAEMON_IPC_CREDENTIAL_TEXT_LENGTH } from './protocol.js';

function credentialConfigFailure(field: string): DaemonResult<never> {
  return daemonFailure(
    'E_DAEMON_CONFIG',
    'the IPC credential configuration was rejected',
    { field },
    ['operator-action'],
  );
}

/** Generates one fresh 32-byte credential. */
export function generateDaemonIpcCredential(
  source: (size: number) => Uint8Array = (size) => randomBytes(size),
): Buffer {
  return Buffer.from(source(DAEMON_IPC_CREDENTIAL_BYTES));
}

/** Canonical unpadded base64url text for exactly 32 credential bytes. */
export function encodeDaemonIpcCredential(bytes: Uint8Array): string | null {
  if (bytes.length !== DAEMON_IPC_CREDENTIAL_BYTES) {
    return null;
  }
  return Buffer.from(bytes).toString('base64url');
}

/**
 * Decodes canonical credential text. Re-encoding the decoded bytes must
 * reproduce the input exactly, which rejects padding and non-canonical final
 * characters without a second hand-written alphabet check.
 */
export function decodeDaemonIpcCredentialText(text: string): Buffer | null {
  if (text.length !== DAEMON_IPC_CREDENTIAL_TEXT_LENGTH) {
    return null;
  }
  const decoded = Buffer.from(text, 'base64url');
  if (decoded.length !== DAEMON_IPC_CREDENTIAL_BYTES) {
    return null;
  }
  return decoded.toString('base64url') === text ? decoded : null;
}

/**
 * Constant-time credential check for a presented handshake value. Anything
 * that is not canonical 32-byte credential text is simply not the credential.
 */
export function daemonIpcCredentialsEqual(expected: Uint8Array, presented: unknown): boolean {
  if (expected.length !== DAEMON_IPC_CREDENTIAL_BYTES || typeof presented !== 'string') {
    return false;
  }
  const decoded = decodeDaemonIpcCredentialText(presented);
  if (decoded === null) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(expected), decoded);
  } catch {
    return false;
  }
}

export interface DaemonIpcCredentialFileOptions {
  /** `process.platform` override for tests; defaults to the host platform. */
  readonly platform?: string;
}

/**
 * Loads one credential file. The file contains the credential text with at
 * most one trailing LF or CRLF. On POSIX the file must not grant any access
 * to group or other users. On Windows the file ACL is the deployer's
 * responsibility; the directory guidance in `daemon-v1.md` applies.
 */
export async function loadDaemonIpcCredentialFile(
  path: string,
  options: DaemonIpcCredentialFileOptions = {},
): Promise<DaemonResult<Buffer>> {
  const platform = options.platform ?? process.platform;
  let mode: number;
  try {
    const info = await lstat(path);
    if (!info.isFile()) {
      return credentialConfigFailure('credentialFile');
    }
    mode = info.mode;
  } catch {
    return credentialConfigFailure('credentialFile');
  }
  if (platform !== 'win32' && (mode & 0o077) !== 0) {
    return credentialConfigFailure('credentialMode');
  }
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return credentialConfigFailure('credentialFile');
  }
  const trimmed = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  const decoded = decodeDaemonIpcCredentialText(trimmed);
  return decoded === null ? credentialConfigFailure('credential') : daemonOk(decoded);
}

/**
 * Writes a new credential file exclusively (mode `0600` where POSIX modes
 * apply). An existing file is never overwritten: rotation is a coordinated
 * restart in protocol v1, not an in-place edit under a running daemon.
 */
export async function writeDaemonIpcCredentialFile(
  path: string,
  credential: Uint8Array,
): Promise<DaemonResult<void>> {
  const text = encodeDaemonIpcCredential(credential);
  if (text === null) {
    return credentialConfigFailure('credential');
  }
  try {
    await writeFile(path, `${text}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return daemonOk(undefined);
  } catch {
    return credentialConfigFailure('credentialFile');
  }
}

/** Credentials loaded for the two role listeners. */
export interface DaemonIpcCredentials {
  readonly agent: Buffer;
  /** Absent means no operator listener is created. Never an open listener. */
  readonly operator?: Buffer;
}

export interface DaemonIpcCredentialFiles {
  readonly agentPath: string;
  readonly operatorPath?: string;
}

/**
 * Loads role credential files before any coordinator or database exists, so a
 * provisioning mistake fails configuration instead of leaving a half-open
 * daemon. Supplying an operator path that cannot be loaded fails the whole
 * load; silently dropping the operator surface would hide the mistake.
 */
export async function loadDaemonIpcCredentialFiles(
  files: DaemonIpcCredentialFiles,
  options: DaemonIpcCredentialFileOptions = {},
): Promise<DaemonResult<DaemonIpcCredentials>> {
  const agent = await loadDaemonIpcCredentialFile(files.agentPath, options);
  if (!agent.ok) {
    return agent;
  }
  if (files.operatorPath === undefined) {
    return daemonOk({ agent: agent.value });
  }
  const operator = await loadDaemonIpcCredentialFile(files.operatorPath, options);
  if (!operator.ok) {
    return operator;
  }
  return daemonOk({ agent: agent.value, operator: operator.value });
}
