/**
 * Crash-window worker.
 *
 * Drives one scenario up to a named checkpoint, announces it on stdout, then
 * blocks until the parent terminates the process. It never cleans up and never
 * closes the store: the point is to die with the database in whatever state the
 * checkpoint produces.
 *
 * The announcement is a *claim by the worker*, not proof of what the disk holds.
 * A parent that kills before reading the line cannot conclude the write was
 * absent — only the database can answer that.
 */

import { appendEvent } from './upstream-journal.mjs';

const config = JSON.parse(process.argv[2]);
const { openLedgerStore } = await import('../../../dist/node-store.js');

const DIGEST = 'a'.repeat(64);
const ANCHOR = 'anchor-preflight-0001';

function intentRecord(intentId, naturalKey) {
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
        targetId: config.targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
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

function announce(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...extra })}\n`);
}

function must(result, label) {
  if (!result.ok) {
    announce('ERROR', { label, code: result.error.code });
    process.exit(4);
  }
  return result.value;
}

/**
 * Dies abruptly without writing a single byte to stdout.
 *
 * This is the difference between an acknowledged crash and an unacknowledged one.
 * Announcing `READY` and *then* being killed proves only that the parent saw the
 * announcement, so a checkpoint that must model "committed, never reported" has to
 * avoid stdout entirely.
 */
function dieSilently() {
  process.kill(process.pid, 'SIGKILL');
}

function waitForTermination() {
  // The parent kills this process. Keeping stdin open means the event loop stays
  // alive without a busy loop or a timer that could drift.
  process.stdin.resume();
}

const opened = openLedgerStore({ databasePath: config.dbPath }, config.createdAt);
if (!opened.ok) {
  announce('ERROR', { label: 'open', code: opened.error.code });
  process.exit(3);
}
const store = opened.value;

must(await store.runRecovery({ recoveredAt: config.recoveredAt }), 'recovery');

const checkpoint = config.checkpoint;

if (checkpoint === 'BEFORE_PREPARE') {
  announce('READY', { checkpoint });
  waitForTermination();
} else {
  const prepared = must(
    await store.prepareIntent({
      candidate: intentRecord(config.intentId, config.naturalKey),
    }),
    'prepareIntent',
  );

  if (checkpoint === 'AFTER_PREPARE_NO_ACK') {
    dieSilently();
  }

  if (checkpoint === 'AFTER_PREPARE' || checkpoint === 'BEFORE_DISPATCH') {
    announce('READY', { checkpoint, recordVersion: prepared.recordVersion });
    waitForTermination();
  } else {
    const dispatched = must(
      await store.recordDispatchStart({
        intentId: config.intentId,
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt: config.dispatchedAt,
      }),
      'recordDispatchStart',
    );

    if (checkpoint === 'AFTER_DISPATCH_COMMIT_NO_ACK') {
      dieSilently();
    }

    if (checkpoint === 'AFTER_DISPATCH_COMMIT' || checkpoint === 'BEFORE_INVOCATION') {
      announce('READY', { checkpoint, recordVersion: dispatched.recordVersion });
      waitForTermination();
    } else {
      // The caller is now permitted to invoke the external mutation.
      appendEvent(config.journalPath, 'INVOCATION_STARTED', checkpoint);

      if (checkpoint === 'DURING_INVOCATION') {
        announce('READY', { checkpoint });
        waitForTermination();
      } else {
        appendEvent(config.journalPath, 'MUTATION_LANDED', checkpoint);
        appendEvent(config.journalPath, 'DEFINITE_RESPONSE_OBSERVED', checkpoint);

        if (checkpoint === 'AFTER_MUTATION_LANDED') {
          announce('READY', { checkpoint });
          waitForTermination();
        } else {
          const committed = must(
            await store.commitDispatchedIntent({
              intentId: config.intentId,
              expectedRecordVersion: dispatched.recordVersion,
              occurredAt: config.settledAt,
            }),
            'commitDispatchedIntent',
          );

          if (checkpoint === 'AFTER_SETTLE_NO_ACK') {
            dieSilently();
          }

          if (checkpoint === 'AFTER_SETTLE_ACK') {
            must(await store.close(), 'close');
            announce('ACKNOWLEDGED', {
              checkpoint,
              state: committed.record.state,
              recordVersion: committed.recordVersion,
            });
            process.exit(0);
          }

          announce('READY', { checkpoint, recordVersion: committed.recordVersion });
          waitForTermination();
        }
      }
    }
  }
}
