/**
 * D-11 failsafe suite.
 *
 * An effect body that escapes unexpectedly must still settle the operation
 * that is waiting on it: the generic catch schedules the correlated model
 * event, listener seams that throw reach the dedicated failure path, and the
 * unbounded operational waits (`start`, `reacquire`, `runRecovery`, `close`,
 * and the final-settlement teardown wait) fail closed with
 * `E_DAEMON_INVARIANT` instead of waiting forever.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  generateDaemonIpcCredential,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
  type DaemonIpcCleanupOps,
} from '@safepulse/daemon/node-ipc';

import {
  createDaemonFixture,
  FIXTURE_BASE_TIME,
  ISO,
  prepareAndDispatch,
  type DaemonFixture,
} from '../support/fixture.js';

const fixtures: DaemonFixture[] = [];
const runDirs: string[] = [];
const rawServers: Server[] = [];

afterEach(async () => {
  for (const server of rawServers.splice(0)) {
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  }
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup();
  }
  for (const directory of runDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function track(fixture: DaemonFixture): DaemonFixture {
  fixtures.push(fixture);
  return fixture;
}

function newRunDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-failsafe-'));
  runDirs.push(directory);
  return directory;
}

async function started(fixture: DaemonFixture): Promise<void> {
  const result = await fixture.coordinator.start();
  if (!result.ok) {
    throw new Error(`expected the coordinator to start, received ${result.error.code}`);
  }
}

async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

/** Long enough that a wedged operation can never pass by hitting the wait bound. */
const NOT_A_TIMEOUT = 60_000;

/** Short enough to keep the failsafe tests fast; generous for the real work they do. */
const SMALL_WAIT_BOUND = 1_000;

describe('D-11 effect failure failsafe', () => {
  test('a throwing clock in run-recovery fails the recovery instead of wedging it', async () => {
    let hostile = false;
    const fixture = track(
      createDaemonFixture({
        operationWaitTimeoutMs: NOT_A_TIMEOUT,
        nowMs: () => {
          if (hostile) {
            throw new Error('hostile clock');
          }
          return FIXTURE_BASE_TIME;
        },
      }),
    );
    await started(fixture);
    const quiesced = await fixture.coordinator.operator.quiesce();
    expect(quiesced.ok).toBe(true);

    hostile = true;
    const recovered = await fixture.coordinator.operator.runRecovery();
    expect(recovered.ok).toBe(false);
    if (!recovered.ok) {
      expect(recovered.error.code).toBe('E_DAEMON_INVARIANT');
    }
    // The recovery outcome was published and the model left its recovery state.
    expect(fixture.coordinator.status().lifecycle).toBe('QUIESCING');

    hostile = false;
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('a throwing listener bind fails start instead of holding the attempt open', async () => {
    const runDir = newRunDir();
    const instance = `failsafe-bind-${randomBytes(4).toString('hex')}`;
    const endpoint = resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir: runDir });
    if (!endpoint.ok) {
      throw new Error(`expected the agent endpoint to resolve, received ${endpoint.error.code}`);
    }
    if (endpoint.value.platform === 'posix') {
      // POSIX probes an existing path with lstat before connecting; on a fresh
      // directory the probe reports 'absent' and never reaches the seam. Hold a
      // real socket at the endpoint so the probe runs and the seam throws.
      const squatter = createServer();
      rawServers.push(squatter);
      await new Promise<void>((resolveListen, rejectListen) => {
        squatter.once('error', rejectListen);
        squatter.listen(endpoint.value.path, () => {
          resolveListen();
        });
      });
    }
    const fixture = track(
      createDaemonFixture({
        operationWaitTimeoutMs: NOT_A_TIMEOUT,
        ipc: {
          instance,
          runtimeDir: runDir,
          credentials: { agent: generateDaemonIpcCredential() },
          probeConnect: () => {
            throw new Error('hostile listener seam');
          },
        },
      }),
    );

    const result = await fixture.coordinator.start();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).not.toBe('READY');

    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('a throwing listener close fails close instead of wedging teardown', async () => {
    const runDir = newRunDir();
    const instance = `failsafe-unbind-${randomBytes(4).toString('hex')}`;
    let throwOnCleanup = true;
    const cleanupOps: DaemonIpcCleanupOps = {
      // POSIX stashes via rename before the server close; a failed rename routes
      // both platforms through removeEndpointFile, which the seam makes throw.
      rename: (): Promise<void> => Promise.reject(new Error('injected rename failure')),
      unlink: (path: string): Promise<void> => unlink(path),
      removeEndpointFile: (endpoint, identity) => {
        if (throwOnCleanup) {
          return Promise.reject(new Error('hostile listener seam'));
        }
        return removeDaemonIpcEndpointFile(endpoint, identity);
      },
    };
    const fixture = track(
      createDaemonFixture({
        operationWaitTimeoutMs: NOT_A_TIMEOUT,
        ipc: {
          instance,
          runtimeDir: runDir,
          credentials: { agent: generateDaemonIpcCredential() },
          cleanupOps,
        },
      }),
    );
    await started(fixture);

    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    throwOnCleanup = false;
    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('start() fails closed when an attempt effect never settles', async () => {
    const fixture = track(createDaemonFixture({ operationWaitTimeoutMs: SMALL_WAIT_BOUND }));
    const held = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'open-store',
    );
    const starting = fixture.coordinator.start();
    await held.hit;

    const result = await starting;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_INVARIANT');
    }

    held.release();
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('reacquire() fails closed when its replacement open never settles', async () => {
    const fixture = track(createDaemonFixture({ operationWaitTimeoutMs: SMALL_WAIT_BOUND }));
    await started(fixture);

    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
    await fixture.releaseCompetitors();

    const held = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'open-store',
    );
    const reacquiring = fixture.coordinator.operator.reacquire();
    await held.hit;

    const result = await reacquiring;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_INVARIANT');
    }

    held.release();
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('runRecovery() fails closed when its recovery effect never settles', async () => {
    const fixture = track(createDaemonFixture({ operationWaitTimeoutMs: SMALL_WAIT_BOUND }));
    await started(fixture);
    const quiesced = await fixture.coordinator.operator.quiesce();
    expect(quiesced.ok).toBe(true);

    const held = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'run-recovery',
    );
    const recovering = fixture.coordinator.operator.runRecovery();
    await held.hit;

    const result = await recovering;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_INVARIANT');
    }

    held.release();
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('close() fails closed when a teardown effect never settles', async () => {
    const fixture = track(createDaemonFixture({ operationWaitTimeoutMs: SMALL_WAIT_BOUND }));
    await started(fixture);

    const held = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'stop-heartbeat',
    );
    const closing = fixture.coordinator.close();
    await held.hit;

    const result = await closing;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_DAEMON_INVARIANT');
    }

    held.release();
    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('the final-settlement teardown wait fails closed when teardown never settles', async () => {
    const fixture = track(createDaemonFixture({ operationWaitTimeoutMs: SMALL_WAIT_BOUND }));
    await started(fixture);
    const dispatched = await prepareAndDispatch(fixture.agent, { intentId: 'intent-failsafe-01' });

    const shutdown = await fixture.coordinator.operator.shutdown(25);
    expect(shutdown.ok).toBe(false);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const held = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'close-store',
    );
    const settling = fixture.agent.commitDispatchedIntent({
      intentId: dispatched.intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: ISO.dispatched,
    });
    await held.hit;

    const settled = await settling;
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error.code).toBe('E_DAEMON_INVARIANT');
    }

    held.release();
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });
});
