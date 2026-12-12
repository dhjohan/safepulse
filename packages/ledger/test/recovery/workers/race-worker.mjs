/**
 * Contention worker.
 *
 * Opens the store, completes its own recovery sweep, announces readiness, then
 * blocks until the parent releases every worker at once. The barrier matters: a
 * test where workers merely start in sequence proves nothing aboutatomicity.
 *
 * The worker never retries a mutating call. A retry would hide exactly the bug the
 * suite exists to find.
 */

const config = JSON.parse(process.argv[2]);
const { openLedgerStore } = await import('../../../dist/node-store.js');

const DIGEST = 'a'.repeat(64);

function announce(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...extra })}\n`);
}

function resultOf(result) {
  if (result.ok) {
    return { ok: true, recordVersion: result.value.recordVersion ?? null };
  }
  return { ok: false, code: result.error.code };
}

function intentRecord(intentId, naturalKey, targetId) {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: 'anchor-preflight-0001',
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

const opened = openLedgerStore({ databasePath: config.dbPath }, config.createdAt);
if (!opened.ok) {
  // Include the bounded message and details: a bare code made a Windows startup
  // failure impossible to diagnose from CI output.
  announce('ERROR', {
    phase: 'open',
    code: opened.error.code,
    message: opened.error.message,
    details: opened.error.details,
  });
  process.exit(3);
}
const store = opened.value;

const recovery = await store.runRecovery({ recoveredAt: config.recoveredAt });
if (!recovery.ok) {
  announce('ERROR', {
    phase: 'recovery',
    code: recovery.error.code,
    message: recovery.error.message,
    details: recovery.error.details,
  });
  process.exit(4);
}

announce('READY', { workerId: config.workerId });

// Wait for the parent's release signal, then act immediately.
await new Promise((resolve) => {
  process.stdin.setEncoding('utf8');
  process.stdin.once('data', () => resolve());
  process.stdin.resume();
});

let outcome;
if (config.mode === 'prepare') {
  outcome = resultOf(
    await store.prepareIntent({
      candidate: intentRecord(config.intentId, config.naturalKey, config.targetId),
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
  if (outcome.ok) {
    // Only the winner may touch the upstream service.
    const { appendEvent } = await import('./upstream-journal.mjs');
    appendEvent(config.journalPath, 'INVOCATION_STARTED', 'race-transition');
  }
} else if (config.mode === 'supersede') {
  outcome = resultOf(
    await store.createSupersedingIntent({
      authorization: config.authorization,
      originalIntentId: config.originalIntentId,
      intentId: config.intentId,
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: config.targetId,
          naturalKey: config.naturalKey,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0002',
          evidenceRefs: [],
        },
      ],
      createdAt: config.createdAt,
    }),
  );
} else {
  announce('ERROR', { code: 'UNKNOWN_MODE', mode: config.mode });
  process.exit(5);
}

announce('RESULT', { workerId: config.workerId, outcome });
await store.close();
// Exit naturally: the parent waits for every child to finish before it inspects
// anything. Calling process.exit here would cut stdout short and could kill a peer
// mid-close, turning a clean race into a crash test.
process.stdin.destroy();
