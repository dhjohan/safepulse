/**
 * Daemon crash windows, observed through real IPC.
 *
 * These are the unacknowledged windows: a real `prepareIntent` /
 * `recordDispatchStart` / settlement that commits to the ledger while the
 * daemon dies before the response frame is written. The client  -  a real IPC
 * client in this process  -  can only observe the connection closing, so it
 * must never learn a success it did not receive. After the crash, a fresh
 * coordinator opened on the same database is the only witness that counts.
 *
 * The kill itself is delivered inside the coordinator, at the gate point that
 * sits between the ledger commit and the response write
 * (`after-store-operation`). Before-store-operation kills cover the
 * crash-before-commit window, and an `after-effect: bind-listeners` kill covers
 * "the endpoint was live but the daemon never reached READY".
 *
 * Assertion discipline, mirroring the ledger crash suite:
 *
 * 1. The client call must resolve without a success envelope; it is expected
 *    to resolve with the transport-level `E_DAEMON_OUTCOME_UNKNOWN`.
 * 2. The worker must have died abruptly (signal, or non-zero exit on Windows).
 * 3. The database, not the client, decides what happened: recovery through a
 *    fresh coordinator must promote exactly the records that were committed
 *    but never acknowledged, and nothing else.
 * 4. Settlement of a recovered intent is refused through the restarted daemon;
 *    a crash never manufactures a path to closing out work nobody observed.
 */

import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, test } from 'vitest';

import { DEFAULT_OWNERSHIP_TTL_MS } from '@safepulse/ledger';
import { createCoordinator, type DaemonCoordinator } from '@safepulse/daemon/node';
import {
  connectDaemonIpcClient,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
  probeDaemonIpcEndpoint,
  resolveDaemonIpcEndpoint,
  type DaemonIpcClient,
  type DaemonIpcEndpoint,
} from '@safepulse/daemon/node-ipc';
import type { DaemonIpcResponse, DaemonResult } from '@safepulse/daemon';

import {
  createWorkspace,
  spawnWorker,
  type SpawnedWorker,
  type Workspace,
  type WorkerExit,
} from './support/process-harness.js';

const DIGEST = 'a'.repeat(64);
const ANCHOR = 'anchor-preflight-0001';
const CREATED_AT = '2026-02-01T10:00:00Z';
const DISPATCHED_AT = '2026-02-01T10:00:05Z';
const UNKNOWN_AT = '2026-02-01T10:00:20Z';

/** Bounds for the probe against an endpoint we expect to be dead. */
const PROBE_OPTIONS = { connectTimeoutMs: 5_000 } as const;

const workspaces: Workspace[] = [];
const workers: SpawnedWorker[] = [];
const coordinators: DaemonCoordinator[] = [];
const clients: DaemonIpcClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const worker of workers.splice(0)) {
    worker.kill();
  }
  for (const coordinator of coordinators.splice(0)) {
    try {
      await coordinator.close();
    } catch {
      // An already-STOPPED coordinator is the expected case; anything else is
      // surfaced by the assertions, not by teardown.
    }
  }
  for (const workspace of workspaces.splice(0)) {
    workspace.cleanup();
  }
});

interface CrashHarness {
  readonly space: Workspace;
  readonly worker: SpawnedWorker;
  readonly instance: string;
  readonly agentCredential: Buffer;
  readonly operatorCredential: Buffer;
}

function spawnDaemonHost(killAt: Record<string, unknown>): CrashHarness {
  const space = createWorkspace();
  const agentCredential = generateDaemonIpcCredential();
  const operatorCredential = generateDaemonIpcCredential();
  const agentText = encodeDaemonIpcCredential(agentCredential);
  const operatorText = encodeDaemonIpcCredential(operatorCredential);
  if (agentText === null || operatorText === null) {
    throw new Error('credential encoding failed');
  }
  const instance = `crash-${randomBytes(4).toString('hex')}`;
  const worker = spawnWorker('daemon-host.mjs', {
    dbPath: space.databasePath,
    runtimeDir: space.runtimeDir,
    instance,
    ownerId: 'crash-worker-owner',
    killAt,
    credentials: {
      agent: agentText,
      operator: operatorText,
    },
  });
  workspaces.push(space);
  workers.push(worker);
  return { space, worker, instance, agentCredential, operatorCredential };
}

function endpointFor(
  instance: string,
  runtimeDir: string,
  role: 'agent' | 'operator',
): DaemonIpcEndpoint {
  const resolved = resolveDaemonIpcEndpoint({ instance, role, runtimeDir });
  if (!resolved.ok) {
    throw new Error(`endpoint resolution failed: ${resolved.error.code}`);
  }
  return resolved.value;
}

async function connectAgent(harness: CrashHarness): Promise<DaemonIpcClient> {
  const endpoint = endpointFor(harness.instance, harness.space.runtimeDir, 'agent');
  const result = await connectDaemonIpcClient({
    path: endpoint.path,
    credential: harness.agentCredential,
    responseTimeoutMs: 5_000,
  });
  if (!result.ok) {
    throw new Error(`client connect failed: ${result.error.code}`);
  }
  clients.push(result.value);
  return result.value;
}

interface IntentCandidate {
  readonly version: 1;
  readonly intentId: string;
  readonly operation: string;
  readonly surface: string;
  readonly adapter: string;
  readonly agent: {
    readonly identityId: string;
    readonly identityKind: 'agent';
    readonly displayName: null;
  };
  readonly payload: { readonly storage: 'none'; readonly sha256: string };
  readonly targets: readonly {
    readonly targetId: string;
    readonly naturalKey: string;
    readonly targetState: 'INTENT_PREPARED';
    readonly payloadSha256: null;
    readonly anchorRef: string;
    readonly evidenceRefs: readonly string[];
  }[];
  readonly state: 'INTENT_PREPARED';
  readonly stateReason: { readonly code: 'DISPATCH_REQUESTED'; readonly detail: null };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dispatch: null;
  readonly supersedesIntentId: null;
  readonly supersededByIntentId: null;
  readonly retryAuthorization: null;
  readonly evidence: readonly never[];
  readonly resolution: readonly never[];
}

function candidate(intentId: string): IntentCandidate {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-crash-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: `target-${intentId}`,
        naturalKey: `github:acme/widgets:${intentId}`,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

interface LedgerIntentValue {
  readonly record: { readonly state: string };
  readonly recordVersion: number;
}

function successValue(response: DaemonIpcResponse): LedgerIntentValue {
  if ('outcome' in response) {
    throw new Error('expected a success response, received UNKNOWN');
  }
  if (!response.result.ok) {
    throw new Error(`expected success, received ${response.result.error.code}`);
  }
  return response.result.value as LedgerIntentValue;
}

function expectAbruptExit(exit: WorkerExit): void {
  const abrupt = exit.signal !== null || (exit.exitCode ?? 0) !== 0;
  expect(
    abrupt,
    `the daemon must die abruptly (signal=${String(exit.signal)}, code=${String(exit.exitCode)})`,
  ).toBe(true);
}

/** The worker reached READY and then vanished mid-mutation: no ERROR, no second announcement. */
function expectReadyOnly(harness: CrashHarness): void {
  expect(harness.worker.events.map((event) => event.event)).toEqual(['READY']);
}

function expectOutcomeUnknown(result: DaemonResult<DaemonIpcResponse>): void {
  expect(result.ok, 'a crashed daemon must never produce a successful response').toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe('E_DAEMON_OUTCOME_UNKNOWN');
  }
}

/**
 * Opens a fresh coordinator on the crashed database and returns it after
 * startup. Startup runs integrity verification and recovery, so what this
 * coordinator observes is what a real successor process would observe.
 */
async function restartCoordinator(harness: CrashHarness): Promise<DaemonCoordinator> {
  // The restarted owner must observe the crashed owner's lease as expired, so
  // the clock must jump past the lease TTL the crashed worker acquired at
  // startup. Derived from the ledger's default rather than a guessed constant.
  const futureNow = Date.now() + Math.max(120_000, 4 * DEFAULT_OWNERSHIP_TTL_MS);
  const created = createCoordinator({
    databasePath: harness.space.databasePath,
    ownerId: 'restart-owner',
    nowMs: () => futureNow,
    ipc: {
      instance: harness.instance,
      runtimeDir: harness.space.runtimeDir,
      credentials: { agent: harness.agentCredential, operator: harness.operatorCredential },
    },
    scheduler: {
      start() {
        // Inert: the restart only needs to keep the lease logic from scheduling.
      },
      stop() {
        // Inert: same reason as start.
      },
    },
  });
  if (!created.ok) {
    throw new Error(`restart could not create the coordinator: ${created.error.code}`);
  }
  const coordinator = created.value;
  coordinators.push(coordinator);
  const started = await coordinator.start();
  if (!started.ok) {
    throw new Error(`restarted coordinator did not start: ${started.error.code}`);
  }
  if (started.value.lifecycle !== 'READY') {
    throw new Error(`restarted coordinator reached ${started.value.lifecycle}, expected READY`);
  }
  return coordinator;
}

async function expectIntegrityClean(coordinator: DaemonCoordinator): Promise<void> {
  const integrity = await coordinator.operator.inspectIntegrity();
  expect(integrity.ok).toBe(true);
  if (integrity.ok) {
    expect(integrity.value.problems).toEqual([]);
  }
}

describe('daemon crash windows (unacknowledged)', () => {
  test('a committed prepare whose acknowledgement never reached the client is promoted by restart recovery', async () => {
    const intentId = 'intent-crash-prepare-0001';
    const harness = spawnDaemonHost({ kind: 'after-store-operation', action: 'prepareIntent' });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const result = await client.call({
      v: 1,
      id: 'crash-prepare-1',
      operation: 'prepareIntent',
      args: { candidate: candidate(intentId) },
    });
    expectOutcomeUnknown(result);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      // Recovery promotes the never-acknowledged prepare; nothing the crashed
      // daemon wrote is lost, and nothing it never confirmed is hidden.
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(2);
    }
    await expectIntegrityClean(restarted);
  });

  test('a committed dispatch whose acknowledgement never reached the client is promoted by restart recovery', async () => {
    const intentId = 'intent-crash-dispatch-0001';
    const harness = spawnDaemonHost({
      kind: 'after-store-operation',
      action: 'recordDispatchStart',
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const prepared = await client.call({
      v: 1,
      id: 'crash-dispatch-prepare-1',
      operation: 'prepareIntent',
      args: { candidate: candidate(intentId) },
    });
    if (!prepared.ok) {
      throw new Error(`prepare failed before the crash window: ${prepared.error.code}`);
    }
    const preparedValue = successValue(prepared.value);

    const dispatched = await client.call({
      v: 1,
      id: 'crash-dispatch-1',
      operation: 'recordDispatchStart',
      args: {
        intentId,
        expectedRecordVersion: preparedValue.recordVersion,
        dispatchedAt: DISPATCHED_AT,
        requestId: 'request-crash-dispatch-0001',
      },
    });
    expectOutcomeUnknown(dispatched);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(3);
    }
    // Recovery already settled the promoted record; the restarted daemon holds
    // no outstanding dispatch for it, so a settlement is refused at admission
    // rather than applied against a stale expectation. The pre-crash version
    // can never be silently accepted.
    const staleSettlement = await restarted.agent.markUnknownOutcome({
      intentId,
      expectedRecordVersion: preparedValue.recordVersion + 1,
      occurredAt: UNKNOWN_AT,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(staleSettlement.ok).toBe(false);
    if (!staleSettlement.ok) {
      expect(staleSettlement.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    await expectIntegrityClean(restarted);
  });

  test('a committed settlement whose acknowledgement never reached the client is not re-promoted or double-settled', async () => {
    const intentId = 'intent-crash-settle-0001';
    const harness = spawnDaemonHost({
      kind: 'after-store-operation',
      action: 'markUnknownOutcome',
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const prepared = await client.call({
      v: 1,
      id: 'crash-settle-prepare-1',
      operation: 'prepareIntent',
      args: { candidate: candidate(intentId) },
    });
    if (!prepared.ok) {
      throw new Error(`prepare failed before the crash window: ${prepared.error.code}`);
    }
    const preparedValue = successValue(prepared.value);

    const dispatched = await client.call({
      v: 1,
      id: 'crash-settle-dispatch-1',
      operation: 'recordDispatchStart',
      args: {
        intentId,
        expectedRecordVersion: preparedValue.recordVersion,
        dispatchedAt: DISPATCHED_AT,
        requestId: 'request-crash-settle-0001',
      },
    });
    if (!dispatched.ok) {
      throw new Error(`dispatch failed before the crash window: ${dispatched.error.code}`);
    }
    const dispatchedValue = successValue(dispatched.value);

    const settled = await client.call({
      v: 1,
      id: 'crash-settle-1',
      operation: 'markUnknownOutcome',
      args: {
        intentId,
        expectedRecordVersion: dispatchedValue.recordVersion,
        occurredAt: UNKNOWN_AT,
        cause: 'COMMAND_FAILED_NONZERO',
      },
    });
    expectOutcomeUnknown(settled);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(true);
    if (read.ok) {
      // The settlement committed before the crash: recovery must not promote
      // the record again or bump its version.
      expect(read.value.record.state).toBe('UNKNOWN_OUTCOME');
      expect(read.value.recordVersion).toBe(3);
    }
    expect(restarted.status().outstandingCount).toBe(0);
    const refused = await restarted.agent.markUnknownOutcome({
      intentId,
      expectedRecordVersion: 3,
      occurredAt: UNKNOWN_AT,
      cause: 'COMMAND_FAILED_NONZERO',
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_DAEMON_SETTLEMENT_NOT_OUTSTANDING');
    }
    await expectIntegrityClean(restarted);
  });

  test('a crash before the store call leaves nothing behind and recovery finds nothing', async () => {
    const intentId = 'intent-crash-before-0001';
    const harness = spawnDaemonHost({
      kind: 'before-store-operation',
      action: 'prepareIntent',
    });
    await harness.worker.waitForReady();

    const client = await connectAgent(harness);
    const result = await client.call({
      v: 1,
      id: 'crash-before-1',
      operation: 'prepareIntent',
      args: { candidate: candidate(intentId) },
    });
    expectOutcomeUnknown(result);
    expectAbruptExit(await harness.worker.waitForExit());
    expectReadyOnly(harness);

    const restarted = await restartCoordinator(harness);
    const read = await restarted.agent.getIntent({ intentId });
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.code).toBe('E_LEDGER_NOT_FOUND');
    }
    await expectIntegrityClean(restarted);
  });

  test('a crash after the bind but before READY leaves a stale endpoint the restart must replace', async () => {
    const harness = spawnDaemonHost({ kind: 'after-effect', effect: 'bind-listeners' });
    const exit = await harness.worker.waitForExit();

    expectAbruptExit(exit);
    // The worker must not have announced anything: READY comes only after the
    // bind completes, and an ERROR announcement would mean the worker died of
    // a configuration fault instead of the injected kill.
    expect(harness.worker.events, 'a killed-during-bind worker announces nothing').toEqual([]);

    const endpoint = endpointFor(harness.instance, harness.space.runtimeDir, 'agent');
    const probe = await probeDaemonIpcEndpoint(endpoint, PROBE_OPTIONS);
    if (process.platform === 'win32') {
      // A dead process takes its pipe with it, so Windows offers no on-disk
      // proof that the bind happened before the kill - the gate point
      // (after-effect: bind-listeners) guarantees it by construction, and
      // `events` must be empty, but the observable here is only "restart can
      // bind and serve". The POSIX branch below asserts the bind itself.
      expect(probe).toBe('absent');
    } else {
      // The socket file outlives the process; only a conclusive ECONNREFUSED
      // may license the restart's removal of it.
      expect(probe).toBe('stale');
    }

    // The restart must not mistake the endpoint for a live daemon, and must
    // bind and serve on the same runtime directory.
    const restarted = await restartCoordinator(harness);
    expect(await probeDaemonIpcEndpoint(endpoint, PROBE_OPTIONS)).toBe('live');
    const status = restarted.status();
    expect(status.lifecycle).toBe('READY');
    await expectIntegrityClean(restarted);
  });
});
