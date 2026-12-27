/**
 * Teardown failure isolation.
 *
 * `close()`, `shutdown()` and the final-settlement wait all observe teardown failures
 * through per-resource slots. These tests pin the behaviour when teardown fails: the
 * failing resource reports its own failure, an unrelated resource's failure or success
 * never erases it, and an explicit close retries all three resources.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  generateDaemonIpcCredential,
  resolveDaemonIpcEndpoint,
  type DaemonIpcEndpoint,
} from '@safepulse/daemon/node-ipc';

import { createDaemonFixture, type DaemonFixture } from '../support/fixture.js';
import { probeUntilConclusive } from '../support/probe-until.js';

const fixtures: DaemonFixture[] = [];
const runDirs: string[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup();
  }
  for (const directory of runDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/** Bounds the probe so a lingering bound listener cannot hang the assertion. */
const PROBE_OPTIONS = { connectTimeoutMs: 5_000 } as const;

function track(fixture: DaemonFixture): DaemonFixture {
  fixtures.push(fixture);
  return fixture;
}

function newRunDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-teardown-'));
  runDirs.push(directory);
  return directory;
}

function agentEndpoint(instance: string, runDir: string): DaemonIpcEndpoint {
  const resolved = resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir: runDir });
  if (!resolved.ok) {
    throw new Error(`expected the agent endpoint to resolve, received ${resolved.error.code}`);
  }
  return resolved.value;
}

async function started(fixture: DaemonFixture): Promise<void> {
  const result = await fixture.coordinator.start();
  if (!result.ok) {
    throw new Error(`expected the coordinator to start, received ${result.error.code}`);
  }
}

describe('teardown failure isolation', () => {
  test('a failed store close is reported and a retry of close reaches STOPPED', async () => {
    const fixture = track(createDaemonFixture());
    await started(fixture);

    fixture.gate.failNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'close-store',
    );
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('an unbind failure recorded during close is not erased by the store closing', async () => {
    const runDir = newRunDir();
    const instance = `teardown-${randomBytes(4).toString('hex')}`;
    const fixture = track(
      createDaemonFixture({
        ipc: {
          instance,
          runtimeDir: runDir,
          credentials: { agent: generateDaemonIpcCredential() },
        },
      }),
    );
    await started(fixture);
    const endpoint = agentEndpoint(instance, runDir);
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    // The unbind is refused before it runs: the listener stays bound and the failure
    // must stay visible to close() even though the store closes successfully in the
    // same teardown pass.
    fixture.gate.failNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'unbind-listeners',
    );
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a failed heartbeat stop is reported by close even when everything else succeeds', async () => {
    const fixture = track(createDaemonFixture());
    await started(fixture);

    fixture.gate.failNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'stop-heartbeat',
    );
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('shutdown observes a teardown failure instead of reporting success', async () => {
    const fixture = track(createDaemonFixture());
    await started(fixture);

    fixture.gate.failNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'stop-heartbeat',
    );
    const shutdown = await fixture.coordinator.operator.shutdown();
    expect(shutdown.ok).toBe(false);
    if (!shutdown.ok) {
      expect(shutdown.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });
});
