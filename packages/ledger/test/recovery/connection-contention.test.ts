/**
 * Storage contention under a single owner.
 *
 * Ownership makes *multi-process* writers unreachable, but it does not remove the need
 * to prove that concurrent SQLite transactions cannot violate the storage invariants:
 * one natural key, one record version, one grant. Those invariants are the second line
 * of defence against a defect in ownership itself, so they must still be exercised.
 *
 * The honest way to do that without a production bypass is `node:worker_threads` with
 * **member** connections: they share the owning process's identity, verify the fence on
 * every write, and never release the lease. That yields genuinely concurrent SQLite
 * activity while leaving ownership intact.
 *
 * A note on what each suite proves:
 *
 * - `ownership-race.test.ts` — can two *processes* own one database? (no)
 * - this file — can concurrent *connections* violate a storage invariant? (no)
 * - the daemon suite — does the daemon serialize many *callers* and separate roles? (E3)
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore, OwnershipOptions } from '@safepulse/ledger';
import type { IntentRecord, RetryAuthorization } from '@safepulse/schema';

const CREATED = '2020-07-01T00:00:00Z';
const DISPATCHED = '2020-07-01T00:00:05Z';
const TTL_MS = 120_000;
const HEARTBEAT_MS = 10_000;
const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const KEY = 'github:acme/widgets:contention';
const ANCHOR = 'anchor-preflight-0001';

const THREAD_URL = new URL('./threads/contention-thread.mjs', import.meta.url);

const directories: string[] = [];
const stores: LedgerStore[] = [];
const threads: Worker[] = [];

afterEach(async () => {
  for (const thread of threads.splice(0)) {
    await thread.terminate();
  }
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function newPath(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `safepulse-${label}-`));
  directories.push(directory);
  return join(directory, 'ledger.db');
}

/** Identity shared by the owning connection and every member thread. */
const SHARED_OWNER = 'owner-contention';

async function openOwner(databasePath: string): Promise<LedgerStore> {
  const ownership: Partial<OwnershipOptions> = {
    ownerId: SHARED_OWNER,
    ttlMs: TTL_MS,
    heartbeatIntervalMs: HEARTBEAT_MS,
  };
  const store = unwrap(openLedgerStore({ databasePath, ownership }, CREATED));
  stores.push(store);
  unwrap(await store.runRecovery({ recoveredAt: CREATED }));
  return store;
}

interface ThreadResult {
  readonly ok: boolean;
  readonly code?: string;
}

/**
 * Runs many member threads through a barrier and returns their outcomes.
 *
 * Every thread waits for `READY` on all of its peers before any of them acts, so the
 * operations genuinely overlap rather than queueing behind startup.
 */
async function race(
  owner: LedgerStore,
  configs: readonly Record<string, unknown>[],
): Promise<ThreadResult[]> {
  // The descriptor comes from the holder. A worker cannot declare itself a member, which
  // is the point: "become a member" requires already being the owner.
  const descriptor = unwrap(await owner.describeMember());
  const workers = configs.map(
    (config) =>
      new Worker(THREAD_URL, {
        workerData: {
          ...config,
          member: descriptor,
          // Preserve a per-case createdAt: a superseding intent must not predate its
          // authorization, and overriding this here silently broke that fixture.
          createdAt: config['createdAt'] ?? CREATED,
        },
      }),
  );
  threads.push(...workers);

  const waitFor = (worker: Worker, kind: string): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const onMessage = (message: Record<string, unknown>): void => {
        if (message['event'] === kind) {
          worker.off('message', onMessage);
          resolve(message);
        }
      };
      worker.on('message', onMessage);
      worker.once('error', reject);
    });

  const readies = await Promise.all(
    workers.map((worker) => Promise.race([waitFor(worker, 'READY'), waitFor(worker, 'ERROR')])),
  );
  const failed = readies.find((event) => event['event'] === 'ERROR');
  if (failed !== undefined) {
    throw new Error(`member thread failed: ${JSON.stringify(failed)}`);
  }
  for (const worker of workers) {
    worker.postMessage('go');
  }
  const messages = await Promise.all(workers.map((worker) => waitFor(worker, 'RESULT')));
  return messages.map((message) => message['outcome'] as ThreadResult);
}

function candidate(intentId: string, naturalKey: string, targetId: string): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-contention-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: CREATED,
    updatedAt: CREATED,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

describe('concurrent connections under one owner', () => {
  test('R1 — one natural key yields exactly one prepared intent', async () => {
    const databasePath = newPath('contend-r1');
    const owner = await openOwner(databasePath);
    const workers = 6;

    const outcomes = await race(
      owner,
      Array.from({ length: workers }, (_, index) => ({
        dbPath: databasePath,
        workerId: index,
        mode: 'prepare',
        intentId: `intent-r1-${String(index).padStart(4, '0')}`,
        targetId: `target-r1-${String(index).padStart(4, '0')}`,
        naturalKey: KEY,
        anchorRef: ANCHOR,
      })),
    );

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      // A loser must be blocked by the claim decision, never by a raw engine error that
      // would mean the collision reached SQLite instead of being decided here.
      expect(['E_INTENT_COLLISION_UNKNOWN_OUTCOME', 'E_LEDGER_BUSY']).toContain(loser.code);
    }

    const integrity = unwrap(await owner.inspectIntegrity());
    expect(integrity.intentCount).toBe(1);
    expect(integrity.claimCount).toBe(1);
    expect(integrity.problems).toEqual([]);
  });

  test('R2 — one record version is advanced exactly once', async () => {
    const databasePath = newPath('contend-r2');
    const owner = await openOwner(databasePath);
    unwrap(await owner.prepareIntent({ candidate: candidate('intent-r2', KEY, 'target-r2') }));

    const workers = 6;
    const outcomes = await race(
      owner,
      Array.from({ length: workers }, (_, index) => ({
        dbPath: databasePath,
        workerId: index,
        mode: 'transition',
        intentId: 'intent-r2',
        expectedRecordVersion: 1,
        dispatchedAt: DISPATCHED,
      })),
    );

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_LEDGER_CONFLICT', 'E_LEDGER_BUSY', 'E_INVALID_STATE_TRANSITION']).toContain(
        loser.code,
      );
    }

    const current = unwrap(await owner.getIntent({ intentId: 'intent-r2' }));
    expect(current.recordVersion).toBe(2);
    expect(current.record.state).toBe('DISPATCHED');
  });

  test('R3 — one grant licenses exactly one superseding intent', async () => {
    const databasePath = newPath('contend-r3');
    const owner = await openOwner(databasePath);

    // Original reconciled absent, so a retry needs an explicit grant.
    unwrap(
      await owner.prepareIntent({ candidate: candidate('intent-r3-orig', KEY, 'target-r3-orig') }),
    );
    const dispatched = unwrap(
      await owner.recordDispatchStart({
        intentId: 'intent-r3-orig',
        expectedRecordVersion: 1,
        dispatchedAt: DISPATCHED,
      }),
    );
    const unknown = unwrap(
      await owner.markUnknownOutcome({
        intentId: 'intent-r3-orig',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2020-07-01T00:00:10Z',
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    unwrap(
      await owner.reconcileAbsent({
        intentId: 'intent-r3-orig',
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2020-07-01T00:00:15Z',
        evidence: {
          evidenceId: 'evidence-r3-absence',
          kind: 'absence',
          adapter: 'github',
          probedAt: DISPATCHED,
          absenceClassification: 'NOT_FOUND',
          evidenceDigest: EVIDENCE_DIGEST,
          anchorRef: ANCHOR,
        },
      }),
    );

    const authorization: RetryAuthorization = {
      authorizationId: 'retry-auth-r3',
      originalIntentId: 'intent-r3-orig',
      originalTargetNaturalKeys: [KEY],
      operatorId: 'operator-contention-1',
      authorizedAt: '2020-07-01T00:00:20Z',
      justification: 'contention fixture',
      supersedingIntentId: 'intent-r3-succ',
    };
    unwrap(await owner.registerRetryAuthorization({ authorization }));

    const workers = 5;
    const outcomes = await race(
      owner,
      Array.from({ length: workers }, (_, index) => ({
        dbPath: databasePath,
        workerId: index,
        mode: 'supersede',
        authorization,
        originalIntentId: 'intent-r3-orig',
        intentId: 'intent-r3-succ',
        naturalKey: KEY,
        targetId: `target-r3-succ-${String(index)}`,
        anchorRef: ANCHOR,
        // A superseding intent cannot predate its authorization.
        createdAt: '2020-07-01T00:00:25Z',
      })),
    );

    expect(
      outcomes.filter((outcome) => outcome.ok),
      `outcomes: ${JSON.stringify(outcomes)}`,
    ).toHaveLength(1);
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_RETRY_AUTHORIZATION_CONSUMED', 'E_LEDGER_BUSY']).toContain(loser.code);
    }

    const integrity = unwrap(await owner.inspectIntegrity());
    expect(integrity.problems).toEqual([]);
    expect(integrity.claimCount).toBe(1);
    expect(integrity.intentCount).toBe(2);
  });

  test('R4 — independent keys all succeed', async () => {
    const databasePath = newPath('contend-r4');
    const owner = await openOwner(databasePath);
    const workers = 6;

    const outcomes = await race(
      owner,
      Array.from({ length: workers }, (_, index) => ({
        dbPath: databasePath,
        workerId: index,
        mode: 'prepare',
        intentId: `intent-r4-${String(index).padStart(4, '0')}`,
        targetId: `target-r4-${String(index).padStart(4, '0')}`,
        naturalKey: `github:acme/widgets:independent-${String(index)}`,
        anchorRef: ANCHOR,
      })),
    );

    // A control that always fails would make the other races meaningless.
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(workers);
    expect(unwrap(await owner.inspectIntegrity()).intentCount).toBe(workers);
  });
});
