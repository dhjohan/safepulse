/**
 * `safepulse-gh`: write-ahead agent shim for `gh pr create` (ADR 0010).
 *
 * Pipeline:
 *   config -> parseGhCreateArgv (exit 3) -> validateRealGhPath (exit 1)
 *   -> classifyMutationRequest (exit 3) -> pre-dispatch anchor capture when a read
 *   token is configured (exit 1 on failure, nothing prepared or sent)
 *   -> fingerprintRequest with omit policy (exit 1)
 *   -> local parseDaemonIpcRequest (exit 1) -> resolve 'agent' endpoint -> load agent credential
 *   -> connect -> prepareIntent -> recordDispatchStart -> execReal
 *   -> commitDispatchedIntent (exit 0) or markUnknownOutcome (exit 2).
 *
 * Never retries a mutation. Never calls markFailedSafe after recordDispatchStart.
 * Never persists raw argv, PR title/body, credentials, or gh stdout/stderr.
 * Never falls back to operator authority.
 * Never falls back to GH_TOKEN or GITHUB_TOKEN for the read token.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DAEMON_IPC_PROTOCOL_VERSION,
  parseDaemonIpcRequest,
  type DaemonIpcResponse,
} from '@safepulse/daemon';
import {
  connectDaemonIpcClient,
  loadDaemonIpcCredentialFile,
  resolveDaemonIpcEndpoint,
} from '@safepulse/daemon/node-ipc';
import { classifyMutationRequest, fingerprintRequest } from '@safepulse/fingerprint';
import { createNodeDigestProvider } from '@safepulse/fingerprint/node';
import { captureGithubPrPreDispatchAnchor, defaultHttpGet } from '@safepulse/reconciler/node';
import { parseGithubPrNaturalKey } from '@safepulse/reconciler';
import { REDACTION_POLICY_VERSION, type IntentPayload, type IntentRecord } from '@safepulse/schema';

import { errorEnvelopeLine, unknownOutcomeEnvelopeLine, type EnvelopeError } from './envelope.js';
import {
  loadGhShimConfigFromEnv,
  monotonicIso,
  parseGhCreateArgv,
  sanitizeChildEnv,
} from './gh-argv.js';

const EXPECTED_GH_PR_CREATE_RULE = 'cli.gh.external-mutating.pr.create';
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const SHIM_BIN_PATH = fileURLToPath(new URL('../bin/safepulse-gh.mjs', import.meta.url));
const PRE_DISPATCH_REQUEST_ID = 'shim-0';

export interface GhExecResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GhExecOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type GhExecReal = (
  realGhPath: string,
  argv: readonly string[],
  options: GhExecOptions,
) => Promise<GhExecResult>;

export type CaptureAnchorResult =
  | { readonly ok: true; readonly anchorRef: string }
  | { readonly ok: false; readonly reason: string };

export type CaptureAnchorFn = (naturalKey: string, token: string) => Promise<CaptureAnchorResult>;

export interface GhShimIo {
  writeStdout(chunk: string): void;
  writeStderr(line: string): void;
  writeRawStderr(chunk: string): void;
}

export interface RunGhShimDeps {
  readonly platform?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nowMs?: () => number;
  readonly makeUuid?: () => string;
  readonly execReal?: GhExecReal;
  readonly selfBinPath?: string;
  readonly captureAnchor?: CaptureAnchorFn;
}

const defaultIo: GhShimIo = {
  writeStdout: (chunk) => {
    process.stdout.write(chunk);
  },
  writeStderr: (line) => {
    process.stderr.write(`${line}\n`);
  },
  writeRawStderr: (chunk) => {
    process.stderr.write(chunk);
  },
};

function defaultExecReal(
  realGhPath: string,
  argv: readonly string[],
  options: GhExecOptions,
): Promise<GhExecResult> {
  return new Promise<GhExecResult>((resolve) => {
    execFile(
      realGhPath,
      [...argv],
      {
        shell: false,
        env: { ...options.env },
        timeout: options.timeoutMs,
        maxBuffer: MAX_EXEC_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({
            exitCode: 0,
            signal: null,
            timedOut: false,
            spawnError: false,
            stdout,
            stderr,
          });
          return;
        }
        const timedOut = error.killed === true;
        const signal = error.signal ?? null;
        const exitCode = typeof error.code === 'number' ? error.code : null;
        const spawnError = typeof error.code === 'string' && signal === null && !timedOut;
        resolve({ exitCode, signal, timedOut, spawnError, stdout, stderr });
      },
    );
  });
}

async function defaultCaptureAnchor(
  naturalKey: string,
  token: string,
): Promise<CaptureAnchorResult> {
  const parsedKey = parseGithubPrNaturalKey(naturalKey);
  if (parsedKey === null) {
    return { ok: false, reason: 'invalid-natural-key' };
  }
  return captureGithubPrPreDispatchAnchor(parsedKey, { httpGet: defaultHttpGet, token });
}

function usageError(field: string, message: string): EnvelopeError {
  return {
    code: 'E_CLI_USAGE',
    message,
    details: { field },
    agentActions: ['operator-action'],
  };
}

function refusedError(reason: string, message: string): EnvelopeError {
  return {
    code: 'E_SHIM_REFUSED',
    message,
    details: { reason },
    agentActions: [],
  };
}

function unknownError(details: Readonly<Record<string, string>>): EnvelopeError {
  return {
    code: 'E_DAEMON_OUTCOME_UNKNOWN',
    message:
      'the operation outcome is unknown; establish the actual state with a read before retrying',
    details,
    agentActions: [],
  };
}

function extractRecordVersion(value: unknown): number | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const version = (value as Record<string, unknown>)['recordVersion'];
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
    ? version
    : null;
}

async function validateRealGhPath(
  realGhPath: string,
  selfBinPath: string,
  platform: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: EnvelopeError }> {
  const pathIsAbsolute = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
  if (!pathIsAbsolute(realGhPath)) {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH must be an absolute path'),
    };
  }
  let info;
  try {
    info = await stat(realGhPath);
  } catch {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH could not be accessed'),
    };
  }
  if (!info.isFile()) {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH must point to a regular file'),
    };
  }
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(realGhPath);
  } catch {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH could not be resolved'),
    };
  }
  // Check self-reference before mode bits so pointing at bin/safepulse-gh.mjs
  // always surfaces the explicit recursion refusal regardless of file mode.
  let resolvedSelf: string;
  try {
    resolvedSelf = await realpath(selfBinPath);
  } catch {
    return {
      ok: false,
      error: usageError('realGhPath', 'the shim entrypoint could not be verified'),
    };
  }
  const isSame =
    platform === 'win32'
      ? resolvedTarget.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedTarget === resolvedSelf;
  if (isSame) {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH must not point to the safepulse-gh shim'),
    };
  }
  if (platform !== 'win32' && (info.mode & 0o111) === 0) {
    return {
      ok: false,
      error: usageError('realGhPath', 'SAFEPULSE_REAL_GH is not executable'),
    };
  }
  return { ok: true };
}

type CallOutcome =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'failure'; readonly error: EnvelopeError }
  | { readonly kind: 'unknown'; readonly error: EnvelopeError };

function classifyResponse(
  response:
    | { readonly ok: true; readonly value: DaemonIpcResponse }
    | { readonly ok: false; readonly error: EnvelopeError },
): CallOutcome {
  if (!response.ok) {
    return response.error.code === 'E_DAEMON_OUTCOME_UNKNOWN'
      ? { kind: 'unknown', error: response.error }
      : { kind: 'failure', error: response.error };
  }
  const envelope = response.value;
  if ('outcome' in envelope) {
    return { kind: 'unknown', error: envelope.error };
  }
  if (envelope.result.ok) {
    return { kind: 'ok', value: envelope.result.value };
  }
  return { kind: 'failure', error: envelope.result.error };
}

export async function runGhShim(
  argv: readonly string[],
  io: GhShimIo = defaultIo,
  deps: RunGhShimDeps = {},
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const makeUuid = deps.makeUuid ?? randomUUID;
  const execReal = deps.execReal ?? defaultExecReal;
  const selfBinPath = deps.selfBinPath ?? SHIM_BIN_PATH;
  const captureAnchor = deps.captureAnchor ?? defaultCaptureAnchor;

  // 1. Config check (exit 1).
  const loadedConfig = loadGhShimConfigFromEnv(env, { platform });
  if (!loadedConfig.ok) {
    io.writeStderr(
      errorEnvelopeLine(
        PRE_DISPATCH_REQUEST_ID,
        usageError(loadedConfig.field, loadedConfig.message),
      ),
    );
    return 1;
  }
  const config = loadedConfig.config;

  // 2. Strict gh pr create parse (exit 3, nothing sent).
  const parsedArgv = parseGhCreateArgv(argv);
  if (!parsedArgv.ok) {
    io.writeStderr(
      errorEnvelopeLine(
        PRE_DISPATCH_REQUEST_ID,
        refusedError(parsedArgv.reason, parsedArgv.message),
      ),
    );
    return 3;
  }

  // 3. Real binary path & self-exec guard (exit 1, nothing sent).
  const binaryCheck = await validateRealGhPath(config.realGhPath, selfBinPath, platform);
  if (!binaryCheck.ok) {
    io.writeStderr(errorEnvelopeLine(PRE_DISPATCH_REQUEST_ID, binaryCheck.error));
    return 1;
  }

  // 4. Classification gate (exit 3 unless exact external-mutating rule matches).
  const classified = classifyMutationRequest('cli', { executable: 'gh', argv });
  if (!classified.ok) {
    io.writeStderr(
      errorEnvelopeLine(
        PRE_DISPATCH_REQUEST_ID,
        refusedError('classification-failed', 'command could not be classified; nothing was sent'),
      ),
    );
    return 3;
  }
  if (
    classified.value.mutationClass !== 'external-mutating' ||
    classified.value.ruleId !== EXPECTED_GH_PR_CREATE_RULE
  ) {
    io.writeStderr(
      errorEnvelopeLine(
        PRE_DISPATCH_REQUEST_ID,
        refusedError('unmodelled-classification', 'command is not modelled; nothing was sent'),
      ),
    );
    return 3;
  }

  // 4b. Pre-dispatch read-only anchor capture (only when a read token is configured).
  // A failed capture aborts before anything is prepared or sent; the envelope is
  // fully static so the read token and upstream text can never leak into output.
  let anchorRef: string | null = null;
  if (config.githubReadToken !== undefined) {
    let anchorResult: CaptureAnchorResult;
    try {
      anchorResult = await captureAnchor(parsedArgv.value.naturalKey, config.githubReadToken);
    } catch {
      anchorResult = { ok: false, reason: 'http-error' };
    }
    if (!anchorResult.ok) {
      io.writeStderr(
        errorEnvelopeLine(PRE_DISPATCH_REQUEST_ID, {
          code: 'E_SHIM_ANCHOR',
          message: 'pre-dispatch anchor capture failed; nothing was sent',
          details: { phase: 'anchor' },
          agentActions: ['operator-action'],
        }),
      );
      return 1;
    }
    anchorRef = anchorResult.anchorRef;
  }

  // 5. Fingerprint & redact before any IPC or persistence. Explicit 'omit'
  // policy avoids requiring a machine-salt file in 5A.4 while guaranteeing
  // zero secret leakage.
  const fingerprinted = await fingerprintRequest(
    {
      surface: 'cli',
      payload: { executable: 'gh', argv },
      adapter: 'github',
      operation: 'create-pull-request',
    },
    {
      digestProvider: createNodeDigestProvider(),
      secretEqualityPolicy: 'omit',
    },
  );
  if (!fingerprinted.ok) {
    io.writeStderr(
      errorEnvelopeLine(PRE_DISPATCH_REQUEST_ID, {
        code: fingerprinted.error.code,
        message: fingerprinted.error.message,
        details: { phase: 'fingerprint' },
        agentActions: ['operator-action'],
      }),
    );
    return 1;
  }

  const intentUuid = makeUuid();
  const targetUuid = makeUuid();
  const dispatchUuid = makeUuid();
  const intentId = `intent-gh-${intentUuid}`;
  const targetId = `target-gh-${targetUuid}`;
  const dispatchRequestId = `shim-dispatch-${dispatchUuid}`;
  const createdAt = monotonicIso(nowMs());

  const payload: IntentPayload =
    fingerprinted.value.payloadStorage === 'redacted'
      ? {
          storage: 'redacted',
          sha256: fingerprinted.value.payloadSha256,
          redactionPolicyVersion: REDACTION_POLICY_VERSION,
        }
      : {
          storage: 'none',
          sha256: fingerprinted.value.payloadSha256,
        };

  // Canonical fresh-prepare shape required by sqlite-store.ts. anchorRef is
  // captured pre-dispatch when a read token is configured; otherwise null
  // (reconciliation disabled, preserving backward compatibility).
  const candidate: IntentRecord = {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: {
      identityId: config.agentId,
      identityKind: 'agent',
      displayName: null,
    },
    payload,
    targets: [
      {
        targetId,
        naturalKey: parsedArgv.value.naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: fingerprinted.value.payloadSha256,
        anchorRef,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt,
    updatedAt: createdAt,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };

  // 6. Validate prepareIntent locally before connecting.
  const prepareId = 'shim-1';
  const prepareReq = parseDaemonIpcRequest(
    {
      v: DAEMON_IPC_PROTOCOL_VERSION,
      id: prepareId,
      operation: 'prepareIntent',
      args: { candidate },
    },
    'agent',
  );
  if (!prepareReq.ok) {
    io.writeStderr(errorEnvelopeLine(prepareId, prepareReq.error));
    return 1;
  }

  // 7. Resolve agent endpoint, load agent credential, connect.
  const endpoint = resolveDaemonIpcEndpoint({
    instance: config.instance,
    role: 'agent',
    ...(config.runtimeDir === undefined ? {} : { runtimeDir: config.runtimeDir }),
    platform,
  });
  if (!endpoint.ok) {
    io.writeStderr(errorEnvelopeLine(prepareId, endpoint.error));
    return 1;
  }

  const credential = await loadDaemonIpcCredentialFile(config.agentCredentialPath, { platform });
  if (!credential.ok) {
    io.writeStderr(errorEnvelopeLine(prepareId, credential.error));
    return 1;
  }

  const clientResult = await connectDaemonIpcClient({
    path: endpoint.value.path,
    credential: credential.value,
    ...(config.responseTimeoutMs === undefined
      ? {}
      : { responseTimeoutMs: config.responseTimeoutMs }),
  });
  if (!clientResult.ok) {
    io.writeStderr(errorEnvelopeLine(prepareId, clientResult.error));
    return 1;
  }
  const client = clientResult.value;

  try {
    // 8. Durable prepareIntent.
    const prepareOutcome = classifyResponse(await client.call(prepareReq.value));
    if (prepareOutcome.kind === 'unknown') {
      io.writeStderr(unknownOutcomeEnvelopeLine(prepareId, prepareOutcome.error));
      return 2;
    }
    if (prepareOutcome.kind === 'failure') {
      io.writeStderr(errorEnvelopeLine(prepareId, prepareOutcome.error));
      return 1;
    }
    const preparedVersion = extractRecordVersion(prepareOutcome.value);
    if (preparedVersion === null) {
      io.writeStderr(unknownOutcomeEnvelopeLine(prepareId, unknownError({ phase: 'prepare' })));
      return 2;
    }

    // 9. Durable recordDispatchStart (nothing executed until this commits).
    const dispatchId = 'shim-2';
    const dispatchedAt = monotonicIso(nowMs(), createdAt);
    const dispatchReq = parseDaemonIpcRequest(
      {
        v: DAEMON_IPC_PROTOCOL_VERSION,
        id: dispatchId,
        operation: 'recordDispatchStart',
        args: {
          intentId,
          expectedRecordVersion: preparedVersion,
          dispatchedAt,
          requestId: dispatchRequestId,
        },
      },
      'agent',
    );
    if (!dispatchReq.ok) {
      io.writeStderr(errorEnvelopeLine(dispatchId, dispatchReq.error));
      return 1;
    }

    const dispatchOutcome = classifyResponse(await client.call(dispatchReq.value));
    if (dispatchOutcome.kind === 'unknown') {
      io.writeStderr(unknownOutcomeEnvelopeLine(dispatchId, dispatchOutcome.error));
      return 2;
    }
    if (dispatchOutcome.kind === 'failure') {
      io.writeStderr(errorEnvelopeLine(dispatchId, dispatchOutcome.error));
      return 1;
    }
    const dispatchedVersion = extractRecordVersion(dispatchOutcome.value);
    if (dispatchedVersion === null) {
      io.writeStderr(unknownOutcomeEnvelopeLine(dispatchId, unknownError({ phase: 'dispatch' })));
      return 2;
    }

    // 10. Invoke the real gh binary exactly once with sanitized env.
    let execOutcome: GhExecResult;
    try {
      execOutcome = await execReal(config.realGhPath, argv, {
        env: sanitizeChildEnv(env),
        timeoutMs: config.execTimeoutMs,
      });
    } catch {
      execOutcome = {
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: true,
        stdout: '',
        stderr: '',
      };
    }

    // 11. Settle durably (never markFailedSafe after recordDispatchStart).
    const settleId = 'shim-3';
    const settledAt = monotonicIso(nowMs(), dispatchedAt);

    if (
      execOutcome.exitCode === 0 &&
      execOutcome.signal === null &&
      !execOutcome.timedOut &&
      !execOutcome.spawnError
    ) {
      const commitReq = parseDaemonIpcRequest(
        {
          v: DAEMON_IPC_PROTOCOL_VERSION,
          id: settleId,
          operation: 'commitDispatchedIntent',
          args: {
            intentId,
            expectedRecordVersion: dispatchedVersion,
            occurredAt: settledAt,
          },
        },
        'agent',
      );
      if (!commitReq.ok) {
        io.writeStderr(
          unknownOutcomeEnvelopeLine(
            settleId,
            unknownError({ phase: 'settlement', settlement: 'unconfirmed' }),
          ),
        );
        return 2;
      }
      const commitOutcome = classifyResponse(await client.call(commitReq.value));
      if (commitOutcome.kind === 'ok') {
        if (execOutcome.stdout.length > 0) {
          io.writeStdout(execOutcome.stdout);
        }
        if (execOutcome.stderr.length > 0) {
          io.writeRawStderr(execOutcome.stderr);
        }
        return 0;
      }
      io.writeStderr(
        unknownOutcomeEnvelopeLine(
          settleId,
          unknownError({
            phase: 'settlement',
            settlement: 'unconfirmed',
            daemonCode: commitOutcome.error.code,
          }),
        ),
      );
      return 2;
    }

    const cause =
      execOutcome.signal !== null || execOutcome.timedOut
        ? 'CANCELLED_IN_FLIGHT'
        : 'COMMAND_FAILED_NONZERO';

    const unknownDetails: Record<string, string> = {
      phase: 'exec',
      cause,
      ...(execOutcome.exitCode === null ? {} : { exitCode: String(execOutcome.exitCode) }),
      ...(execOutcome.signal === null ? {} : { signal: execOutcome.signal }),
      ...(execOutcome.timedOut ? { timedOut: 'true' } : {}),
      ...(execOutcome.spawnError ? { spawnError: 'true' } : {}),
    };

    const markUnknownReq = parseDaemonIpcRequest(
      {
        v: DAEMON_IPC_PROTOCOL_VERSION,
        id: settleId,
        operation: 'markUnknownOutcome',
        args: {
          intentId,
          expectedRecordVersion: dispatchedVersion,
          occurredAt: settledAt,
          cause,
        },
      },
      'agent',
    );
    if (!markUnknownReq.ok) {
      unknownDetails['settlement'] = 'unconfirmed';
      io.writeStderr(unknownOutcomeEnvelopeLine(settleId, unknownError(unknownDetails)));
      return 2;
    }
    const markOutcome = classifyResponse(await client.call(markUnknownReq.value));
    unknownDetails['settlement'] = markOutcome.kind === 'ok' ? 'confirmed' : 'unconfirmed';
    if (markOutcome.kind !== 'ok') {
      unknownDetails['daemonCode'] = markOutcome.error.code;
    }
    io.writeStderr(unknownOutcomeEnvelopeLine(settleId, unknownError(unknownDetails)));
    return 2;
  } finally {
    await client.close();
  }
}
