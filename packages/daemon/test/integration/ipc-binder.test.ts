/**
 * Real-ledger acceptance for the E3.3 IPC binder: the coordinator binds and
 * unbinds real listener sets as lifecycle effects, after recovery and before
 * the heartbeat, with the contract's failure discipline.
 *
 * The listeners are wired to the coordinator's real dispatcher (E3.4), so a
 * request gets a real dispatched `status` response from the coordinator's
 * current state. Synchronization is event-based: the manual effect gate, the
 * manual heartbeat scheduler, and gated promises. The only wall-clock bound is
 * the probe retry helper (`test/support/probe-until.ts`), which retries a
 * load-inconclusive endpoint probe until a deadline without weakening any
 * assertion.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { rename, rm, unlink } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { daemonFailure, type CoordinatorResult, type DaemonIpcResponse } from '@safepulse/daemon';
import { createCoordinator } from '@safepulse/daemon/node';
import {
  connectDaemonIpcClient,
  generateDaemonIpcCredential,
  removeDaemonIpcEndpointFile,
  resolveDaemonIpcEndpoint,
  type DaemonIpcCleanupOps,
  type DaemonIpcClient,
  type DaemonIpcEndpoint,
} from '@safepulse/daemon/node-ipc';

import { createDaemonFixture, type DaemonFixture } from '../support/fixture.js';
import { probeUntilConclusive } from '../support/probe-until.js';

const fixtures: DaemonFixture[] = [];
const runDirs: string[] = [];
const clients: DaemonIpcClient[] = [];
const rawServers: Server[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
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
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function unwrap<T>(result: CoordinatorResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function responseErrorCode(response: DaemonIpcResponse): string {
  if ('outcome' in response) {
    return response.error.code;
  }
  return response.result.ok ? 'OK' : response.result.error.code;
}

function newRunDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'safepulse-binder-'));
  runDirs.push(directory);
  return directory;
}

function responseValue(response: DaemonIpcResponse): unknown {
  if ('outcome' in response || !response.result.ok) {
    throw new Error('expected a successful IPC response');
  }
  return response.result.value;
}

function statusRequest(id: string): Record<string, unknown> {
  return { v: 1, id, operation: 'status', args: {} };
}

/**
 * Assertions on a bound endpoint must not inherit the production probe's
 * 250 ms connect bound: it exists to fail a pre-bind stale check fast, and on a
 * loaded CI runner it can expire before the kernel completes a perfectly good
 * connect, yielding 'inconclusive' instead of 'live'. The budget below keeps
 * the assertion deterministic, and `probeUntilConclusive` retries only while
 * the probe is 'inconclusive' (#77) so a conclusive result is never re-rolled
 * and 'inconclusive' is never accepted as proof of absence.
 */
const PROBE_OPTIONS = { connectTimeoutMs: 5_000 } as const;

function agentEndpointFor(instance: string, runDir: string): DaemonIpcEndpoint {
  return unwrap(resolveDaemonIpcEndpoint({ instance, role: 'agent', runtimeDir: runDir }));
}

async function connectAgentClient(
  endpoint: DaemonIpcEndpoint,
  credential: Uint8Array,
): Promise<DaemonIpcClient> {
  const client = unwrap(
    await connectDaemonIpcClient({
      path: endpoint.path,
      credential,
      responseTimeoutMs: 5_000,
    }),
  );
  clients.push(client);
  return client;
}

async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

describe('IPC binder lifecycle', () => {
  test('start binds real listeners that dispatch status through the coordinator', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const agentCredential = generateDaemonIpcCredential();
    const fixture = createDaemonFixture({
      ipc: { instance, runtimeDir: runDir, credentials: { agent: agentCredential } },
    });
    fixtures.push(fixture);

    const started = unwrap(await fixture.coordinator.start());
    expect(started.lifecycle).toBe('READY');
    expect(started.health).toBe('HEALTHY');

    const endpoint = agentEndpointFor(instance, runDir);
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');
    // No operator credential was provisioned, so no operator listener exists.
    const operatorEndpoint = unwrap(
      resolveDaemonIpcEndpoint({ instance, role: 'operator', runtimeDir: runDir }),
    );
    expect(await probeUntilConclusive(operatorEndpoint, PROBE_OPTIONS)).toBe('absent');

    const client = await connectAgentClient(endpoint, agentCredential);
    const response = unwrap(await client.call(statusRequest('request-binder-01')));
    expect(response.id).toBe('request-binder-01');
    expect(responseErrorCode(response)).toBe('OK');
    expect(responseValue(response)).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });

    const closed = unwrap(await fixture.coordinator.close());
    expect(closed.lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a live operator endpoint fails the bind and leaves no listener bound', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const operatorEndpoint = unwrap(
      resolveDaemonIpcEndpoint({ instance, role: 'operator', runtimeDir: runDir }),
    );
    const prebound = createServer();
    rawServers.push(prebound);
    await new Promise<void>((resolveListen, rejectListen) => {
      prebound.once('error', (error: Error) => {
        rejectListen(error);
      });
      prebound.listen(operatorEndpoint.path, () => {
        resolveListen();
      });
    });

    const fixture = createDaemonFixture({
      ipc: {
        instance,
        runtimeDir: runDir,
        credentials: {
          agent: generateDaemonIpcCredential(),
          operator: generateDaemonIpcCredential(),
        },
      },
    });
    fixtures.push(fixture);

    const started = await fixture.coordinator.start();
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('E_DAEMON_ALREADY_RUNNING');
      // The endpoint path carries the instance; no error may leak it.
      expect(JSON.stringify(started.error)).not.toContain(instance);
    }
    const status = fixture.coordinator.status();
    expect(status.lifecycle).toBe('CREATED');
    expect(status.health).toBe('DEGRADED');
    // The rollback removed the agent bind that succeeded before the failure.
    const agentEndpoint = agentEndpointFor(instance, runDir);
    expect(await probeUntilConclusive(agentEndpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a failed listener unbind keeps STOPPING unreachable until an explicit close retries it', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    let failRemovals = 1;
    const cleanupOps: DaemonIpcCleanupOps = {
      // POSIX stashes via rename before the server close; failing that rename
      // routes both platforms through the removal seam, which fails once.
      rename: (): Promise<void> => Promise.reject(new Error('injected rename failure')),
      unlink: (path: string): Promise<void> => unlink(path),
      removeEndpointFile: (endpoint, identity) => {
        if (failRemovals > 0) {
          failRemovals -= 1;
          return Promise.resolve(
            daemonFailure(
              'E_DAEMON_CONFIG',
              'injected cleanup failure',
              { field: 'endpointCleanup' },
              ['operator-action'],
            ),
          );
        }
        return removeDaemonIpcEndpointFile(endpoint, identity);
      },
    };
    const fixture = createDaemonFixture({
      ipc: {
        instance,
        runtimeDir: runDir,
        credentials: { agent: generateDaemonIpcCredential() },
        cleanupOps,
      },
    });
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');

    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_CONFIG');
      expect(JSON.stringify(closed.error)).not.toContain(instance);
    }
    // The unbind is unconfirmed: the coordinator stays STOPPING and STOPPED is
    // unreachable until an explicit close retries it.
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    const endpoint = agentEndpointFor(instance, runDir);
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a close during bind waits for the late listener to be unbound', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const agentCredential = generateDaemonIpcCredential();
    const fixture = createDaemonFixture({
      ipc: { instance, runtimeDir: runDir, credentials: { agent: agentCredential } },
    });
    fixtures.push(fixture);

    // Suspend the bind effect after a real listen: the listener is live at the
    // OS level while the model still shows the attempt binding.
    const held = fixture.gate.holdNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'bind-listeners',
    );
    const starting = fixture.coordinator.start();
    await held.hit;

    const endpoint = agentEndpointFor(instance, runDir);
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    // The close queues behind the suspended bind effect. When the gate
    // releases, the attempt is cancelled and the late listener must be unbound
    // before STOPPED - the model's late-bind obligation, executed for real.
    const closing = fixture.coordinator.close();
    held.release();

    const started = await starting;
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('E_DAEMON_NOT_READY');
    }
    const closed = unwrap(await closing);
    expect(closed.lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a gate fault after a real bind followed by a failed cleanup never reports success (D-12)', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    let failUnlinks = 1;
    const cleanupOps: DaemonIpcCleanupOps = {
      rename: (from: string, to: string): Promise<void> => rename(from, to),
      unlink: (path: string): Promise<void> => {
        if (failUnlinks > 0) {
          failUnlinks -= 1;
          return Promise.reject(new Error('injected unlink failure'));
        }
        return unlink(path);
      },
      removeEndpointFile: (endpoint, identity) => removeDaemonIpcEndpointFile(endpoint, identity),
    };
    const fixture = createDaemonFixture({
      ipc: {
        instance,
        runtimeDir: runDir,
        credentials: { agent: generateDaemonIpcCredential() },
        cleanupOps,
      },
    });
    fixtures.push(fixture);
    const endpoint = agentEndpointFor(instance, runDir);

    // D-12's double fault: the gate rejects after listen() really succeeded,
    // and the cleanup of that bound set fails too. The bind failure is the
    // reported outcome; the cleanup failure must be recorded, not swallowed.
    fixture.gate.failNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'bind-listeners',
    );
    const started = await fixture.coordinator.start();
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('E_DAEMON_INVARIANT');
    }

    const closed = await fixture.coordinator.close();
    // The model no longer tracks the attempt whose cleanup failed: close()
    // reaches STOPPED with the recorded cleanup failure unsurfaced. This is
    // the documented D-12 double-fault limit, not a fix - and it must not
    // masquerade as a live listener or as a clean startup.
    expect(closed.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    // The server was closed before the endpoint cleanup failed, and on POSIX
    // the socket file was stashed aside by the cleanup attempt, so the endpoint
    // itself reads absent on both platforms - never a live listener.
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
    const stranded = readdirSync(runDir).filter((name) => name.includes('.closing-'));
    if (process.platform === 'win32') {
      // No socket file exists on Windows, so there is nothing to stash or leak.
      expect(stranded).toHaveLength(0);
    } else {
      // The actual D-12 residual: the stashed socket file was renamed aside,
      // the unlink that would have removed it failed, and the model dropped
      // the set, so nothing ever retries that unlink. The artifact leaks.
      expect(stranded).toHaveLength(1);
    }

    // The residual must not poison a later bind: a fresh coordinator on the
    // same endpoint handles it through the ordinary stale-endpoint path.
    const successor = createDaemonFixture({
      ipc: { instance, runtimeDir: runDir, credentials: { agent: generateDaemonIpcCredential() } },
    });
    fixtures.push(successor);
    expect(unwrap(await successor.coordinator.start()).lifecycle).toBe('READY');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');
    expect(unwrap(await successor.coordinator.close()).lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('a gate fault before the unbind never reports a completed unbind', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const agentCredential = generateDaemonIpcCredential();
    const fixture = createDaemonFixture({
      ipc: { instance, runtimeDir: runDir, credentials: { agent: agentCredential } },
    });
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');
    const endpoint = agentEndpointFor(instance, runDir);

    fixture.gate.failNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'unbind-listeners',
    );
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');
    // The listener is still live: the faulted unbind never claimed otherwise.
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });

  test('an unbind failure during reacquisition fails close instead of hanging', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    let failRemovals = 2;
    let onRemoval: (() => void) | null = null;
    const cleanupOps: DaemonIpcCleanupOps = {
      // POSIX stashes via rename before the server close; failing that rename
      // routes both platforms through the removal seam, which fails twice.
      rename: (): Promise<void> => Promise.reject(new Error('injected rename failure')),
      unlink: (path: string): Promise<void> => unlink(path),
      removeEndpointFile: (endpoint, identity) => {
        if (failRemovals > 0) {
          failRemovals -= 1;
          const observed = onRemoval;
          onRemoval = null;
          observed?.();
          return Promise.resolve(
            daemonFailure(
              'E_DAEMON_CONFIG',
              'injected cleanup failure',
              { field: 'endpointCleanup' },
              ['operator-action'],
            ),
          );
        }
        return removeDaemonIpcEndpointFile(endpoint, identity);
      },
    };
    const fixture = createDaemonFixture({
      ipc: {
        instance,
        runtimeDir: runDir,
        credentials: { agent: generateDaemonIpcCredential() },
        cleanupOps,
      },
    });
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');

    // Lease loss leaves the coordinator DEGRADED with its listeners bound;
    // reacquisition tears them down while attempt 2 is current.
    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
    await fixture.releaseCompetitors();

    const firstRemoval = new Promise<void>((resolveRemoval) => {
      onRemoval = resolveRemoval;
    });
    // Attempt 2's cleanup unbinds attempt 1's listeners, and that unbind
    // fails: the model keeps the listener UNBINDING under attempt 1 while the
    // current store/attempt is already attempt 2.
    const reacquiring = fixture.operator.reacquire();
    await firstRemoval;
    await flush();

    // Close's teardown slot follows the current attempt (2), not the stale
    // listener attempt id (1): the retried unbind failure must reach close.
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_CONFIG');
      expect(JSON.stringify(closed.error)).not.toContain(instance);
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    const reacquired = await reacquiring;
    expect(reacquired.ok).toBe(false);
  });

  test('close during reacquisition observes a retried unbind failure after the store closed', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const fixture = createDaemonFixture({
      ipc: {
        instance,
        runtimeDir: runDir,
        credentials: { agent: generateDaemonIpcCredential() },
      },
    });
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');

    // Lease loss leaves the coordinator DEGRADED with its listeners bound and
    // the heartbeat stopped; reacquisition then tears the old resources down.
    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
    await fixture.releaseCompetitors();

    // Each unbind fails before touching the listener set: the first failure is
    // recorded while the store is still CLOSING under attempt 1, the retried
    // unbind (emitted by close) runs after store-closed(1) while reacquisition
    // attempt 2 is current.
    fixture.gate.failNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'unbind-listeners',
    );
    fixture.gate.failNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'unbind-listeners',
    );
    // Hold the store close so close() enters the teardown while the store is
    // still CLOSING and the first unbind failure is still on record.
    const heldStoreClose = fixture.gate.holdNext(
      (point) => point.kind === 'before-effect' && point.effect.effect === 'close-store',
    );
    const reacquiring = fixture.operator.reacquire();
    await heldStoreClose.hit;

    // close() snapshots the tracked resource keys (store and listener attempt
    // 1), clears the failed unbind it is about to retry, and queues the retry.
    const closing = fixture.coordinator.close();
    heldStoreClose.release();

    const closed = await closing;
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    // A later explicit close retries the unbind for real and reaches STOPPED.
    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
    const reacquired = await reacquiring;
    expect(reacquired.ok).toBe(false);
  });

  test('a gate fault on a trivial unbind reports failure and a retry reaches STOPPED', async () => {
    const fixture = createDaemonFixture();
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');

    fixture.gate.failNext(
      (point) => point.kind === 'after-effect' && point.effect.effect === 'unbind-listeners',
    );
    const closed = await fixture.coordinator.close();
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('E_DAEMON_INVARIANT');
    }
    // The faulted after-effect is never reported as a completed unbind.
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPING');

    const retried = await fixture.coordinator.close();
    expect(retried.ok).toBe(true);
    expect(fixture.coordinator.status().lifecycle).toBe('STOPPED');
  });

  test('reacquisition unbinds the old listeners and binds a fresh set', async () => {
    const runDir = newRunDir();
    const instance = `binder-${randomBytes(4).toString('hex')}`;
    const agentCredential = generateDaemonIpcCredential();
    const fixture = createDaemonFixture({
      ipc: { instance, runtimeDir: runDir, credentials: { agent: agentCredential } },
    });
    fixtures.push(fixture);
    expect(unwrap(await fixture.coordinator.start()).lifecycle).toBe('READY');
    const endpoint = agentEndpointFor(instance, runDir);
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    // Force ownership loss: a competitor takes the lease and the next heartbeat
    // renewal discovers it.
    fixture.acquireCompetitor();
    fixture.scheduler.tick();
    await flush();
    expect(fixture.coordinator.status().health).toBe('DEGRADED');
    // Lease loss alone does not unbind: the listeners stay until cleanup runs.
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    await fixture.releaseCompetitors();
    const reacquired = unwrap(await fixture.operator.reacquire());
    expect(reacquired.lifecycle).toBe('READY');
    expect(reacquired.health).toBe('HEALTHY');
    // The replacement set is live at the same endpoint path.
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('live');

    const client = await connectAgentClient(endpoint, agentCredential);
    const response = unwrap(await client.call(statusRequest('request-reacq-01')));
    expect(responseErrorCode(response)).toBe('OK');
    expect(responseValue(response)).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });

    const closed = unwrap(await fixture.coordinator.close());
    expect(closed.lifecycle).toBe('STOPPED');
    expect(await probeUntilConclusive(endpoint, PROBE_OPTIONS)).toBe('absent');
  });
});

describe('IPC binder configuration', () => {
  test('an invalid IPC configuration is rejected at creation, before any database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-binder-cfg-'));
    runDirs.push(directory);
    const databasePath = join(directory, 'ledger.db');

    const badInstance = createCoordinator({
      databasePath,
      ipc: { instance: 'bad/name', credentials: { agent: generateDaemonIpcCredential() } },
    });
    expect(badInstance.ok).toBe(false);
    if (!badInstance.ok) {
      expect(badInstance.error.code).toBe('E_DAEMON_CONFIG');
      expect(JSON.stringify(badInstance.error)).not.toContain('bad/name');
    }

    const shortCredential = createCoordinator({
      databasePath,
      ipc: { instance: 'binder-ok', credentials: { agent: Buffer.alloc(31) } },
    });
    expect(shortCredential.ok).toBe(false);
    if (!shortCredential.ok) {
      expect(shortCredential.error.code).toBe('E_DAEMON_CONFIG');
    }

    // Nothing was created: no database, no listener.
    expect(existsSync(databasePath)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')(
    'a runtime directory inside the repository is rejected',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'safepulse-binder-tree-'));
      runDirs.push(directory);
      const result = createCoordinator({
        databasePath: join(directory, 'ledger.db'),
        ipc: {
          instance: 'binder-ok',
          runtimeDir: process.cwd(),
          credentials: { agent: generateDaemonIpcCredential() },
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('E_DAEMON_CONFIG');
      }
      expect(existsSync(join(directory, 'ledger.db'))).toBe(false);
    },
  );
});
