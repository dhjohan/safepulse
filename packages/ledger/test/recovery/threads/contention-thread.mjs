/**
 * Contention thread.
 *
 * Opens a **member** connection: it shares the owning process's identity, verifies the
 * fence on every write, and never renews or releases. That is what makes real concurrent
 * SQLite activity possible under a single owner, so the storage invariants can still be
 * tested without an unowned bypass.
 *
 * The thread waits for a barrier message before acting, because threads that merely start
 * in sequence prove nothing about atomicity.
 */

import { parentPort, workerData } from 'node:worker_threads';

const { openLedgerStore } = await import('../../../dist/node-store.js');

const config = workerData;
const DIGEST = 'a'.repeat(64);

function announce(event, extra = {}) {
  parentPort.postMessage({ event, ...extra });
}

function intentRecord(intentId, naturalKey, targetId, anchorRef) {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-thread-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: config.createdAt,
    updatedAt: config.createdAt,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

function resultOf(result) {
  return result.ok
    ? { ok: true, recordVersion: result.value?.recordVersion ?? null }
    : { ok: false, code: result.error.code };
}

const opened = openLedgerStore(
  {
    databasePath: config.dbPath,
    ownership: {
      ownerId: config.ownerId,
      processKey: config.processKey,
      ttlMs: config.ttlMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      isLeaseHolder: false,
    },
  },
  config.createdAt,
);

if (!opened.ok) {
  announce('ERROR', { phase: 'open', code: opened.error.code });
} else {
  const store = opened.value;
  {
    // A member never recovers: the owning connection already swept the database, and a
    // member sweep would promote the owner's live work to unknown.
    announce('READY', { workerId: config.workerId });
    await new Promise((resolve) => parentPort.once('message', resolve));

    let outcome;
    if (config.mode === 'prepare') {
      outcome = resultOf(
        await store.prepareIntent({
          candidate: intentRecord(
            config.intentId,
            config.naturalKey,
            config.targetId,
            config.anchorRef,
          ),
        }),
      );
    } else if (config.mode === 'transition') {
      outcome = resultOf(
        await store.recordDispatchStart({
          intentId: config.intentId,
          expectedRecordVersion: config.expectedRecordVersion,
          dispatchedAt: config.dispatchedAt,
        }),
      );
    } else if (config.mode === 'supersede') {
      outcome = resultOf(
        await store.createSupersedingIntent({
          authorization: config.authorization,
          originalIntentId: config.originalIntentId,
          intentId: config.intentId,
          operation: 'create-pull-request',
          surface: 'cli',
          agent: { identityId: 'agent-thread-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: DIGEST },
          targets: [
            {
              targetId: config.targetId,
              naturalKey: config.naturalKey,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: config.anchorRef,
              evidenceRefs: [],
            },
          ],
          createdAt: config.createdAt,
        }),
      );
    } else {
      announce('ERROR', { phase: 'mode', code: 'UNKNOWN_MODE' });
    }

    if (outcome !== undefined) {
      announce('RESULT', { workerId: config.workerId, outcome });
    }
    await store.close();
  }
}
