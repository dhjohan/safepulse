/**
 * Subprocess harness for the daemon crash-window suite.
 *
 * Adapted from the ledger recovery harness (`packages/ledger/test/recovery/
 * support/process-harness.ts`) with the same two rules:
 *
 * 1. **A missing acknowledgement never means "not committed".** A child can commit
 *    and die before the parent reads a single byte. Only the ledger can answer what
 *    happened, so announcement events are observations about stdout, never facts
 *    about the database.
 * 2. **Processes are really killed.** A child that fails to die is a test failure,
 *    never a silently skipped case.
 *
 * No shell is used: `execFile` with an argument array only.
 */

import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDirectory = fileURLToPath(new URL('./../workers/', import.meta.url));

/**
 * Budget for a child process.
 *
 * Generous on purpose: CI runners start several Node processes that each load a
 * native module and open the same database, and a tight budget turns load into a
 * spurious failure. A hung child still fails the test rather than passing.
 */
const CHILD_TIMEOUT_MS = 120_000;

/** Absolute path to a worker script. */
export function workerPath(name: string): string {
  return join(workerDirectory, name);
}

/** One parsed announcement from a worker. */
export interface WorkerEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

/** How a worker died, as observed by the parent. */
export interface WorkerExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

export interface Workspace {
  readonly directory: string;
  readonly databasePath: string;
  /** Directory the crashed/restarted daemon uses for its IPC endpoint. */
  readonly runtimeDir: string;
  cleanup(): void;
}

function parseEvent(line: string): WorkerEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record['event'] !== 'string') {
    return null;
  }
  return { ...record, event: record['event'] };
}

function takeLines(buffer: string, chunk: string): { lines: string[]; rest: string } {
  const combined = buffer + chunk;
  const parts = combined.split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts, rest };
}

/**
 * Creates a temporary directory outside the repository.
 *
 * Windows keeps a handle on WAL files briefly after a process dies, so cleanup
 * retries instead of failing a test on a transient lock.
 */
export function createWorkspace(prefix = 'safepulse-daemon-recovery-'): Workspace {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  return {
    directory,
    databasePath: join(directory, 'ledger.db'),
    runtimeDir: join(directory, 'run'),
    cleanup(): void {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** A spawned daemon-host worker and its observation points. */
export interface SpawnedWorker {
  /** Announcements observed so far, in order. Mutated as lines arrive. */
  readonly events: WorkerEvent[];
  /**
   * Resolves with the `READY` announcement. Rejects if the worker exits (or
   * announces ERROR) before reaching READY - which is itself the expected
   * outcome for checkpoints before the listeners are bound.
   */
  waitForReady(): Promise<WorkerEvent>;
  /** True once the worker has exited. */
  waitForExit(): Promise<WorkerExit>;
  /** Abruptly terminates the worker. Best effort; waitForExit observes the truth. */
  kill(): void;
}

/**
 * Spawns a daemon-host worker and returns handles to observe it.
 *
 * The caller drives the scenario: wait for READY (or not, for pre-bind crash
 * windows), interact with the daemon, and finally observe the exit. Nothing here
 * kills the worker on its own; the gate inside the worker does that, and a test
 * that leaks a parked worker must clean up in `afterEach`.
 */
export function spawnWorker(scriptName: string, config: Record<string, unknown>): SpawnedWorker {
  const child: ChildProcess = execFile(
    process.execPath,
    [workerPath(scriptName), JSON.stringify(config)],
    { shell: false, timeout: CHILD_TIMEOUT_MS },
  );

  const events: WorkerEvent[] = [];
  let stdoutBuffer = '';
  let stderr = '';
  let ready: WorkerEvent | null = null;
  let readyWaiter:
    ((outcome: { ok: true; event: WorkerEvent } | { ok: false; detail: string }) => void) | null =
    null;
  let exitInfo: WorkerExit | null = null;
  let exitWaiter: ((exit: WorkerExit) => void) | null = null;

  const settleReady = (
    outcome: { ok: true; event: WorkerEvent } | { ok: false; detail: string },
  ): void => {
    const waiter = readyWaiter;
    readyWaiter = null;
    if (waiter !== null) {
      waiter(outcome);
    }
  };

  child.stdout?.on('data', (chunk: string) => {
    const { lines, rest } = takeLines(stdoutBuffer, chunk);
    stdoutBuffer = rest;
    for (const line of lines) {
      const event = parseEvent(line);
      if (event === null) {
        continue;
      }
      events.push(event);
      if (event.event === 'READY') {
        ready = event;
        settleReady({ ok: true, event });
      } else if (event.event === 'ERROR') {
        settleReady({ ok: false, detail: JSON.stringify(event) });
      }
    }
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  child.on('exit', (exitCode, signal) => {
    const exit: WorkerExit = { exitCode, signal, stderr };
    exitInfo = exit;
    settleReady({
      ok: false,
      detail: `worker exited before READY (code=${String(exitCode)}, signal=${String(signal)}): ${stderr.slice(0, 400)}`,
    });
    if (exitWaiter !== null) {
      const waiter = exitWaiter;
      exitWaiter = null;
      waiter(exit);
    }
  });
  child.on('error', (error) => {
    const exit: WorkerExit = {
      exitCode: null,
      signal: null,
      stderr: `${stderr}\n${String(error)}`,
    };
    exitInfo = exit;
    settleReady({ ok: false, detail: `worker failed to start: ${error.message}` });
    if (exitWaiter !== null) {
      const waiter = exitWaiter;
      exitWaiter = null;
      waiter(exit);
    }
  });

  return {
    events,
    waitForReady: () =>
      new Promise<WorkerEvent>((resolve, reject) => {
        if (ready !== null) {
          resolve(ready);
          return;
        }
        if (exitInfo !== null) {
          reject(new Error(`worker exited before READY (code=${String(exitInfo.exitCode)})`));
          return;
        }
        readyWaiter = (outcome) => {
          if (outcome.ok) {
            resolve(outcome.event);
          } else {
            reject(new Error(outcome.detail));
          }
        };
      }),
    waitForExit: () =>
      new Promise<WorkerExit>((resolve) => {
        if (exitInfo !== null) {
          resolve(exitInfo);
          return;
        }
        exitWaiter = resolve;
      }),
    kill: () => {
      child.kill('SIGKILL');
    },
  };
}
