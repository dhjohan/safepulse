/**
 * Shared fixture for the daemon crash-window suites (E4.1, E4.2).
 *
 * Owns the per-test resource bookkeeping (workspaces, workers, coordinators,
 * clients) so both suites share one teardown path, plus the IPC helpers used
 * to drive a real daemon through a real client. The crash windows themselves
 * live in `crash-windows.test.ts` and `lifecycle-crash-windows.test.ts`.
 */

import { randomBytes } from 'node:crypto';

import { expect } from 'vitest';

import { DEFAULT_OWNERSHIP_TTL_MS } from '@safepulse/ledger';
import { createCoordinator, type DaemonCoordinator } from '@safepulse/daemon/node';
import {
  connectDaemonIpcClient,
  encodeDaemonIpcCredential,
  generateDaemonIpcCredential,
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
  type WorkerEvent,
  type WorkerExit,
} from './process-harness.js';

export const DIGEST = 'a'.repeat(64);
export const ANCHOR = 'anchor-preflight-0001';
export const CREATED_AT = '2026-02-01T10:00:00Z';
export const DISPATCHED_AT = '2026-02-01T10:00:05Z';
export const UNKNOWN_AT = '2026-02-01T10:00:20Z';

/** Bounds for a probe against an endpoint we expect to be dead. */
export const PROBE_OPTIONS = { connectTimeoutMs: 5_000 } as const;

const workspaces: Workspace[] = [];
const workers: SpawnedWorker[] = [];
const coordinators: DaemonCoordinator[] = [];
const clients: DaemonIpcClient[] = [];

/** afterEach body shared by every crash-window suite. */
export async function cleanupDaemonHosts(): Promise<void> {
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
}

export interface DaemonHostOptions {
  readonly killAt?: Record<string, unknown>;
  readonly hold?: Record<string, unknown>;
  readonly scheduler?: 'inert' | 'real';
  readonly heartbeatIntervalMs?: number;
  readonly ownershipTtlMs?: number;
}

export interface CrashHarness {
  readonly space: Workspace;
  readonly worker: SpawnedWorker;
  readonly instance: string;
  readonly agentCredential: Buffer;
  readonly operatorCredential: Buffer;
}

export function spawnDaemonHost(options: DaemonHostOptions): CrashHarness {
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
    ...(options.killAt === undefined ? {} : { killAt: options.killAt }),
    ...(options.hold === undefined ? {} : { hold: options.hold }),
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    ...(options.heartbeatIntervalMs === undefined
      ? {}
      : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
    ...(options.ownershipTtlMs === undefined ? {} : { ownershipTtlMs: options.ownershipTtlMs }),
    credentials: {
      agent: agentText,
      operator: operatorText,
    },
  });
  workspaces.push(space);
  workers.push(worker);
  return { space, worker, instance, agentCredential, operatorCredential };
}

export function endpointFor(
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

async function connect(
  harness: CrashHarness,
  role: 'agent' | 'operator',
): Promise<DaemonIpcClient> {
  const endpoint = endpointFor(harness.instance, harness.space.runtimeDir, role);
  const credential = role === 'agent' ? harness.agentCredential : harness.operatorCredential;
  const result = await connectDaemonIpcClient({
    path: endpoint.path,
    credential,
    responseTimeoutMs: 5_000,
  });
  if (!result.ok) {
    throw new Error(`client connect failed: ${result.error.code}`);
  }
  clients.push(result.value);
  return result.value;
}

export function connectAgent(harness: CrashHarness): Promise<DaemonIpcClient> {
  return connect(harness, 'agent');
}

export function connectOperator(harness: CrashHarness): Promise<DaemonIpcClient> {
  return connect(harness, 'operator');
}

export interface IntentCandidate {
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

export function candidate(intentId: string): IntentCandidate {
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

export interface LedgerIntentValue {
  readonly record: { readonly state: string };
  readonly recordVersion: number;
}

/** Unwraps a response envelope's success value, throwing on UNKNOWN or failure. */
export function successValue(response: DaemonIpcResponse): unknown {
  if ('outcome' in response) {
    throw new Error('expected a success response, received UNKNOWN');
  }
  if (!response.result.ok) {
    throw new Error(`expected success, received ${response.result.error.code}`);
  }
  return response.result.value;
}

export function ipcRequest(id: string, operation: string, args: unknown): Record<string, unknown> {
  return { v: 1, id, operation, args };
}

/** One IPC call whose transport and envelope must both succeed; returns the value. */
export async function callSuccess(
  client: DaemonIpcClient,
  request: Record<string, unknown>,
): Promise<unknown> {
  const result = await client.call(request);
  if (!result.ok) {
    throw new Error(`transport call failed: ${result.error.code}`);
  }
  return successValue(result.value);
}

export function expectAbruptExit(exit: WorkerExit): void {
  const abrupt = exit.signal !== null || (exit.exitCode ?? 0) !== 0;
  expect(
    abrupt,
    `the daemon must die abruptly (signal=${String(exit.signal)}, code=${String(exit.exitCode)})`,
  ).toBe(true);
}

/** The worker reached READY and then vanished mid-mutation: no ERROR, no second announcement. */
export function expectReadyOnly(harness: CrashHarness): void {
  expect(harness.worker.events.map((event) => event.event)).toEqual(['READY']);
}

export function expectOutcomeUnknown(result: DaemonResult<DaemonIpcResponse>): void {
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
export async function restartCoordinator(harness: CrashHarness): Promise<DaemonCoordinator> {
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

export async function expectIntegrityClean(coordinator: DaemonCoordinator): Promise<void> {
  const integrity = await coordinator.operator.inspectIntegrity();
  expect(integrity.ok).toBe(true);
  if (integrity.ok) {
    expect(integrity.value.problems).toEqual([]);
  }
}

/**
 * Waits until the worker announces `name`, or fails loudly. Used for the HOLD
 * announcement that proves the held operation already committed.
 */
export async function waitForAnnouncement(
  worker: SpawnedWorker,
  name: string,
): Promise<WorkerEvent> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const event = worker.events.find((candidate) => candidate.event === name);
    if (event !== undefined) {
      return event;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for worker announcement: ${name}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

export interface StatusView {
  readonly lifecycle: string;
  readonly health: string;
  readonly outstandingCount: number;
}

/**
 * Polls the operator status until it satisfies the predicate, or fails loudly.
 * This observes real state transitions; it is not a wall-clock assertion.
 */
export async function pollStatus(
  operator: DaemonIpcClient,
  predicate: (status: StatusView) => boolean,
  label: string,
): Promise<StatusView> {
  const deadline = Date.now() + 20_000;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const result = await operator.call(
      ipcRequest(`poll-${label}-${String(attempt)}`, 'status', {}),
    );
    if (result.ok) {
      const value = successValue(result.value) as StatusView;
      if (predicate(value)) {
        return value;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for coordinator state: ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}
