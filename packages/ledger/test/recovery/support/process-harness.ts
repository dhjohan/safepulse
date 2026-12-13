/**
 * Subprocess harness for the recovery suite.
 *
 * Two rules make the difference between a real crash test and a decorative one:
 *
 * 1. **A missing acknowledgement never means "not committed".** A child can commit
 *    and die before the parent reads its line. Only the database answers what
 *    happened, so `sawCheckpoint` is an observation about stdout, never a fact
 *    about the disk.
 * 2. **Processes are really killed.** A child that fails to die is a test failure,
 *    not a silently skipped case.
 *
 * No shell is used: `execFile` with an argument array only.
 */

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDirectory = fileURLToPath(new URL('./../workers/', import.meta.url));

/**
 * Budget for a child process.
 *
 * Generous on purpose: a Windows CI runner starts eight Node processes that each
 * load a native module and open the same database, and a tight budget turns load
 * into a spurious contention result.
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

/** Result of driving a worker to a checkpoint and killing it. */
export interface CheckpointOutcome {
  readonly sawCheckpoint: boolean;
  readonly killed: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly error?: WorkerEvent;
}

/** Result of letting a worker finish normally. */
export interface CompletionOutcome {
  readonly exitCode: number | null;
  readonly events: readonly WorkerEvent[];
  readonly stderr: string;
}

export interface Workspace {
  readonly directory: string;
  readonly dbPath: string;
  readonly journalPath: string;
  cleanup(): void;
}

/** Reads a value as a string without trusting the child's output shape. */
function readString(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

/** Parses one stdout line into an event, or null when it is not an announcement. */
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
  const event = readString(parsed as Record<string, unknown>, 'event');
  if (event === null) {
    return null;
  }
  return { ...(parsed as Record<string, unknown>), event };
}

/** Splits a rolling buffer into complete lines plus the remainder. */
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
export function createWorkspace(prefix = 'safepulse-recovery-'): Workspace {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  return {
    directory,
    dbPath: join(directory, 'ledger.db'),
    journalPath: join(directory, 'upstream.journal'),
    cleanup(): void {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * Runs a worker until it reports `READY`, then terminates it abruptly.
 *
 * Resolves with whether the checkpoint announcement was observed. That is a fact
 * about stdout, not about the database.
 */
export function runUntilCheckpointThenKill(
  scriptName: string,
  config: Record<string, unknown>,
): Promise<CheckpointOutcome> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [workerPath(scriptName), JSON.stringify(config)], {
      shell: false,
      timeout: CHILD_TIMEOUT_MS,
    });

    let buffer = '';
    let sawCheckpoint = false;
    let settled = false;

    const finish = (outcome: CheckpointOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };

    child.stdout?.on('data', (chunk: string) => {
      const { lines, rest } = takeLines(buffer, chunk);
      buffer = rest;
      for (const line of lines) {
        const event = parseEvent(line);
        if (event === null) {
          continue;
        }
        if (event.event === 'READY') {
          sawCheckpoint = true;
          // The child is parked waiting for termination; kill it now.
          child.kill('SIGKILL');
        }
        if (event.event === 'ERROR') {
          child.kill('SIGKILL');
          finish({ sawCheckpoint, error: event, killed: false });
        }
      }
    });

    child.on('error', reject);
    child.on('exit', (exitCode, signal) => {
      finish({ sawCheckpoint, exitCode, signal, killed: true });
    });
  });
}

/** Result of a worker that terminates itself without acknowledging anything. */
export interface AbruptExitOutcome {
  /** True when the child emitted any announcement at all. */
  readonly sawAnnouncement: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stderr: string;
}

/**
 * Runs a worker that kills itself, and waits for it to be gone.
 *
 * The distinction that matters: this function never kills the child, and the child
 * never announces. A checkpoint asserted with `runUntilCheckpointThenKill` proves
 * only that the parent saw an announcement before the kill, which is *not* the same
 * as "the caller died without learning the outcome".
 */
export function runToAbruptExit(
  scriptName: string,
  config: Record<string, unknown>,
): Promise<AbruptExitOutcome> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [workerPath(scriptName), JSON.stringify(config)], {
      shell: false,
      timeout: CHILD_TIMEOUT_MS,
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (exitCode, signal) => {
      const sawAnnouncement = stdout
        .split('\n')
        .some((line) => line.trim() !== '' && parseEvent(line) !== null);
      resolve({ sawAnnouncement, exitCode, signal, stderr });
    });
  });
}

/**
 * Spawns many workers that each try to acquire ownership of one database, and waits
 * until every one reports `OWNER` or `REFUSED`.
 *
 * Unlike the contention harness this does not wait for a barrier: the race is the act
 * of opening, so there is nothing to release.
 */
export function collectOwnershipResults(
  scriptName: string,
  configs: readonly Record<string, unknown>[],
): Promise<{ readonly events: readonly WorkerEvent[]; readonly exited: number }> {
  return new Promise((resolve, reject) => {
    const children: ChildProcess[] = configs.map((config) =>
      execFile(process.execPath, [workerPath(scriptName), JSON.stringify(config)], {
        shell: false,
        timeout: CHILD_TIMEOUT_MS,
      }),
    );
    const events: WorkerEvent[] = [];
    const buffers: string[] = configs.map(() => '');
    const exited = new Set<number>();
    let settled = false;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      for (const child of children) {
        child.kill('SIGKILL');
      }
      resolve({ events, exited: exited.size });
    };

    children.forEach((child, index) => {
      child.stdout?.on('data', (chunk: string) => {
        const { lines, rest } = takeLines(buffers[index] ?? '', chunk);
        buffers[index] = rest;
        for (const line of lines) {
          const event = parseEvent(line);
          if (event === null) {
            continue;
          }
          if (event.event === 'OWNER' || event.event === 'REFUSED') {
            events.push(event);
          }
        }
        // Everyone has reported: stop parking the winners.
        if (events.length === children.length) {
          finish();
        }
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(new Error(`worker ${String(index)} could not start: ${error.message}`));
        }
      });
      child.on('exit', () => {
        exited.add(index);
        if (events.length === children.length) {
          finish();
        }
      });
    });

    const guard = setTimeout(() => {
      if (!settled) {
        settled = true;
        for (const child of children) {
          child.kill('SIGKILL');
        }
        reject(
          new Error(
            `ownership race timed out (${String(events.length)} of ${String(children.length)} reported)`,
          ),
        );
      }
    }, CHILD_TIMEOUT_MS);
    guard.unref();
  });
}

/** Runs a worker to normal completion and returns its parsed announcements. */
export function runToCompletion(
  scriptName: string,
  config: Record<string, unknown>,
): Promise<CompletionOutcome> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [workerPath(scriptName), JSON.stringify(config)], {
      shell: false,
      timeout: CHILD_TIMEOUT_MS,
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (exitCode) => {
      const events: WorkerEvent[] = [];
      for (const line of stdout.split('\n')) {
        if (line.trim() === '') {
          continue;
        }
        const event = parseEvent(line);
        if (event !== null) {
          events.push(event);
        }
      }
      resolve({ exitCode, events, stderr });
    });
  });
}

export interface RaceOptions {
  /**
   * Runs after every worker has opened and recovered, and before any of them is
   * released.
   *
   * Fixtures created before the workers recover would be promoted to
   * `UNKNOWN_OUTCOME` by their sweeps — correct behaviour that would make a
   * contention test measure the wrong thing.
   */
  readonly beforeRelease?: () => Promise<void>;
}

export interface RaceOutcome {
  readonly results: readonly WorkerEvent[];
  readonly ready: number;
  readonly stderrByWorker: readonly string[];
}

/**
 * Starts many workers that block on a release barrier, then releases them at once.
 *
 * The barrier is the whole point: workers that merely start in sequence test
 * nothing about atomicity.
 */
export function raceWorkers(
  scriptName: string,
  configs: readonly Record<string, unknown>[],
  options?: RaceOptions,
): Promise<RaceOutcome> {
  return new Promise((resolve, reject) => {
    const children: ChildProcess[] = configs.map((config) =>
      execFile(process.execPath, [workerPath(scriptName), JSON.stringify(config)], {
        shell: false,
        timeout: CHILD_TIMEOUT_MS,
      }),
    );

    const ready = new Set<number>();
    const results: WorkerEvent[] = [];
    const stderrByWorker: string[] = [];
    const buffers: string[] = configs.map(() => '');
    const exited = new Set<number>();
    let released = false;
    let settled = false;

    const teardown = (): void => {
      for (const child of children) {
        child.kill('SIGKILL');
      }
    };

    /**
     * Resolves only once every worker has produced a result *and* exited.
     *
     * Nothing is killed here on purpose. The workers announce `RESULT` before they
     * finish closing SQLite, so killing on success would turn a clean race into a
     * crash test and could hide a close-time defect.
     */
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ results, ready: ready.size, stderrByWorker });
    };

    const maybeFinish = (): void => {
      if (results.length === children.length && exited.size === children.length) {
        finish();
      }
    };

    /**
     * Fails the whole race instead of returning partial data.
     *
     * A worker that dies before the barrier means the measurement never happened.
     * Returning whatever arrived would let the caller assert on an accident, and a
     * timeout would look like contention when it was really a startup failure.
     */
    const abort = (reason: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      teardown();
      reject(
        new Error(
          `${reason} (ready ${String(ready.size)}/${String(children.length)}; stderr: ${stderrByWorker.map((entry, index) => `[${String(index)}] ${entry.slice(0, 400)}`).join(' | ')})`,
        ),
      );
    };

    const release = async (): Promise<void> => {
      try {
        await options?.beforeRelease?.();
      } catch (error) {
        // A fixture that cannot be built invalidates the race, and the parked
        // children would otherwise wait until the guard fires.
        abort(
          `fixture creation failed before release: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      // Release everything in the same turn so contention is real.
      for (const target of children) {
        target.stdin?.write('go\n');
      }
    };

    children.forEach((child, index) => {
      stderrByWorker[index] = '';
      child.stderr?.on('data', (chunk: string) => {
        stderrByWorker[index] = (stderrByWorker[index] ?? '') + chunk;
      });
      child.stdout?.on('data', (chunk: string) => {
        const { lines, rest } = takeLines(buffers[index] ?? '', chunk);
        buffers[index] = rest;
        for (const line of lines) {
          const event = parseEvent(line);
          if (event === null) {
            continue;
          }
          if (event.event === 'READY') {
            ready.add(index);
            if (ready.size === children.length && !released) {
              released = true;
              void release();
            }
            continue;
          }
          if (event.event === 'ERROR') {
            // A worker that cannot even open the database invalidates the race.
            abort(`worker ${String(index)} failed before the race: ${JSON.stringify(event)}`);
            return;
          }
          if (event.event === 'RESULT') {
            results.push(event);
          }
        }
      });
      child.on('error', (error) => {
        abort(`worker ${String(index)} could not start: ${error.message}`);
      });
      child.on('exit', () => {
        exited.add(index);
        if (settled) {
          return;
        }
        if (results.length === children.length) {
          maybeFinish();
          return;
        }
        // Every child is gone and the results do not add up: the barrier never
        // released, so there is nothing to assert about.
        if (exited.size === children.length) {
          abort('every worker exited without producing a result');
        }
      });
    });

    // A hung worker is a failure, never a passed timeout case.
    const guard = setTimeout(() => {
      abort('the worker barrier timed out');
    }, CHILD_TIMEOUT_MS);
    guard.unref();
  });
}
