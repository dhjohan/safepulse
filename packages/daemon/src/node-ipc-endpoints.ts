/**
 * Local endpoint resolution and conservative cleanup for
 * `@safepulse/daemon/node-ipc`.
 *
 * Windows uses role-suffixed named pipes; POSIX uses role-suffixed Unix
 * sockets in an owner-only runtime directory outside the repository. There is
 * no TCP path anywhere in this module. Endpoint probing is deliberately
 * conservative: only a conclusive dead-listener result (`ECONNREFUSED` on a
 * POSIX socket) may be treated as stale, and only a socket file whose
 * identity still matches the one this process bound may be removed.
 */

import { lstat, mkdir, stat, unlink } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import {
  daemonIpcEndpointBaseName,
  isDaemonIpcInstanceName,
  type DaemonIpcRole,
} from './protocol.js';

/**
 * Conservative ceiling for a POSIX socket path. The kernel `sun_path` limit
 * is about 104–108 bytes depending on platform; staying well under it keeps
 * bind errors from becoming the discovery mechanism.
 */
export const DAEMON_IPC_POSIX_SOCKET_PATH_MAX_BYTES = 100;

export type DaemonIpcPlatformKind = 'win32' | 'posix';

export interface DaemonIpcEndpoint {
  readonly platform: DaemonIpcPlatformKind;
  readonly role: DaemonIpcRole;
  /** Instance selector; carries no authority. */
  readonly instance: string;
  /** `\\.\pipe\...` on Windows; absolute socket path on POSIX. */
  readonly path: string;
}

export interface DaemonIpcEndpointOptions {
  readonly instance: string;
  readonly role: DaemonIpcRole;
  /** Host platform override (`win32`, `linux`, `darwin`, ...). */
  readonly platform?: string;
  /** Owner-only runtime directory; required on POSIX, ignored on Windows. */
  readonly runtimeDir?: string;
  /** Current-working-directory override for tests. */
  readonly cwd?: string;
}

function endpointConfigFailure(field: string): DaemonResult<never> {
  return daemonFailure(
    'E_DAEMON_CONFIG',
    'the IPC endpoint configuration was rejected',
    { field },
    ['operator-action'],
  );
}

function platformKind(platform: string | undefined): DaemonIpcPlatformKind {
  return (platform ?? process.platform) === 'win32' ? 'win32' : 'posix';
}

/**
 * Resolves one role endpoint. POSIX resolution refuses relative runtime
 * directories, runtime directories inside the working tree, and socket paths
 * too long for `sun_path` — all before anything is bound.
 */
export function resolveDaemonIpcEndpoint(
  options: DaemonIpcEndpointOptions,
): DaemonResult<DaemonIpcEndpoint> {
  if (!isDaemonIpcInstanceName(options.instance)) {
    return endpointConfigFailure('instance');
  }
  const baseName = daemonIpcEndpointBaseName(options.instance, options.role);
  if (baseName === null) {
    return endpointConfigFailure('instance');
  }
  const kind = platformKind(options.platform);
  if (kind === 'win32') {
    return daemonOk({
      platform: kind,
      role: options.role,
      instance: options.instance,
      path: `\\\\.\\pipe\\${baseName}`,
    });
  }
  if (options.runtimeDir === undefined || options.runtimeDir === '') {
    return endpointConfigFailure('runtimeDir');
  }
  if (!isAbsolute(options.runtimeDir)) {
    return endpointConfigFailure('runtimeDir');
  }
  const runtimeDir = resolve(options.runtimeDir);
  const cwd = resolve(options.cwd ?? process.cwd());
  const insideCwd = relative(cwd, runtimeDir);
  // The runtime directory must sit outside the repository: the root itself
  // ('' relative to cwd) is inside it, as is anything below it. Only a path
  // that climbs above cwd is accepted.
  if (
    insideCwd === '' ||
    (insideCwd !== '..' && !insideCwd.startsWith(`..\\`) && !insideCwd.startsWith('../'))
  ) {
    return endpointConfigFailure('runtimeDir');
  }
  const path = join(runtimeDir, `${baseName}.sock`);
  if (Buffer.byteLength(path, 'utf8') > DAEMON_IPC_POSIX_SOCKET_PATH_MAX_BYTES) {
    return endpointConfigFailure('runtimeDir');
  }
  return daemonOk({ platform: kind, role: options.role, instance: options.instance, path });
}

/**
 * Ensures the POSIX runtime directory exists as a real, owner-only directory.
 * A symlinked or group/other-accessible directory is refused rather than
 * followed: the directory is part of the credential boundary.
 */
export async function ensureDaemonIpcRuntimeDirectory(
  runtimeDir: string,
  options: { readonly platform?: string } = {},
): Promise<DaemonResult<string>> {
  if (platformKind(options.platform) === 'win32') {
    return endpointConfigFailure('runtimeDir');
  }
  if (!isAbsolute(runtimeDir)) {
    return endpointConfigFailure('runtimeDir');
  }
  const resolved = resolve(runtimeDir);
  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0) {
      return endpointConfigFailure('runtimeDir');
    }
    return daemonOk(resolved);
  } catch (error) {
    if ((error as { readonly code?: unknown }).code !== 'ENOENT') {
      return endpointConfigFailure('runtimeDir');
    }
  }
  try {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0) {
      return endpointConfigFailure('runtimeDir');
    }
    return daemonOk(resolved);
  } catch {
    return endpointConfigFailure('runtimeDir');
  }
}

export type DaemonIpcEndpointStatus = 'absent' | 'live' | 'stale' | 'inconclusive';

export interface DaemonIpcProbeOptions {
  /** How long a connect probe may wait before it is inconclusive. */
  readonly connectTimeoutMs?: number;
  /** Connect seam for tests; defaults to `node:net` connection. */
  readonly connect?: (path: string) => Socket;
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function probeConnect(
  path: string,
  timeoutMs: number,
  connect: (path: string) => Socket,
): Promise<DaemonIpcEndpointStatus> {
  return new Promise<DaemonIpcEndpointStatus>((resolveProbe) => {
    let settled = false;
    const socket = connect(path);
    const finish = (status: DaemonIpcEndpointStatus): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(status);
    };
    const timer = setTimeout(() => {
      finish('inconclusive');
    }, timeoutMs);
    socket.once('connect', () => {
      finish('live');
    });
    socket.once('error', (error: Error) => {
      const code = errorCodeOf(error);
      if (code === 'ECONNREFUSED') {
        finish('stale');
      } else if (code === 'ENOENT') {
        finish('absent');
      } else {
        finish('inconclusive');
      }
    });
  });
}

/**
 * Probe result: the classification plus the device/inode identity of the
 * socket file observed at probe time. The identity is captured *before* the
 * probe connect, so a caller that removes on `stale` can license removal
 * only against this exact file: anything that replaced the path between the
 * observation and the removal fails the identity check and survives.
 */
export interface DaemonIpcEndpointProbe {
  readonly status: DaemonIpcEndpointStatus;
  /** Null for Windows pipes and whenever no socket file was observed. */
  readonly identity: DaemonIpcEndpointIdentity | null;
}

/**
 * Classifies an endpoint without disturbing it, reporting the observed file
 * identity alongside the status. A successful probe connection is destroyed
 * immediately. `stale` is returned only for the conclusive `ECONNREFUSED`
 * case, which is the single result that licenses removing a pre-existing
 * POSIX socket file.
 */
export async function probeDaemonIpcEndpointDetailed(
  endpoint: DaemonIpcEndpoint,
  options: DaemonIpcProbeOptions = {},
): Promise<DaemonIpcEndpointProbe> {
  const timeoutMs = options.connectTimeoutMs ?? 250;
  const connect = options.connect ?? ((path: string): Socket => createConnection(path));
  if (endpoint.platform === 'win32') {
    const status = await probeConnect(endpoint.path, timeoutMs, connect);
    // A missing pipe and a refused pipe are both simply "nothing bound";
    // there is no socket file whose removal a stale result could license.
    return { status: status === 'stale' ? 'absent' : status, identity: null };
  }
  // Every early exit below returns before this point, so reaching the probe
  // connect means the identity of the observed socket file is assigned.
  let identity: DaemonIpcEndpointIdentity | null;
  try {
    const info = await lstat(endpoint.path, { bigint: true });
    if (!info.isSocket()) {
      return { status: 'inconclusive', identity: null };
    }
    identity = { dev: info.dev, ino: info.ino };
  } catch (error) {
    const status = errorCodeOf(error) === 'ENOENT' ? 'absent' : 'inconclusive';
    return { status, identity: null };
  }
  const status = await probeConnect(endpoint.path, timeoutMs, connect);
  return { status, identity };
}

/** Classifies an endpoint; see {@link probeDaemonIpcEndpointDetailed} for the identity. */
export async function probeDaemonIpcEndpoint(
  endpoint: DaemonIpcEndpoint,
  options: DaemonIpcProbeOptions = {},
): Promise<DaemonIpcEndpointStatus> {
  return (await probeDaemonIpcEndpointDetailed(endpoint, options)).status;
}

/** Device/inode identity of a bound POSIX socket file. */
export interface DaemonIpcEndpointIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Captures the identity of a bound endpoint file, or null when unavailable. */
export async function daemonIpcEndpointIdentity(
  endpoint: DaemonIpcEndpoint,
): Promise<DaemonIpcEndpointIdentity | null> {
  if (endpoint.platform !== 'posix') {
    return null;
  }
  try {
    const info = await stat(endpoint.path, { bigint: true });
    return { dev: info.dev, ino: info.ino };
  } catch {
    return null;
  }
}

/**
 * Removes a POSIX socket file, but only when its current identity still
 * matches the identity this process bound. A replaced file is left exactly
 * as found. Windows pipes have no filesystem entry to remove.
 */
export async function removeDaemonIpcEndpointFile(
  endpoint: DaemonIpcEndpoint,
  identity: DaemonIpcEndpointIdentity | null,
): Promise<DaemonResult<void>> {
  if (endpoint.platform !== 'posix') {
    return daemonOk(undefined);
  }
  if (identity !== null) {
    const current = await daemonIpcEndpointIdentity(endpoint);
    if (current === null) {
      return daemonOk(undefined);
    }
    if (current.dev !== identity.dev || current.ino !== identity.ino) {
      return daemonOk(undefined);
    }
  }
  try {
    await unlink(endpoint.path);
    return daemonOk(undefined);
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT'
      ? daemonOk(undefined)
      : endpointConfigFailure('endpointCleanup');
  }
}
