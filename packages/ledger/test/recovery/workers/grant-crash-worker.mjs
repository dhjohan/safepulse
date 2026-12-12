/**
 * Grant-consumption crash worker (scenario C9).
 *
 * Drives the full operator flow — prepare, dispatch, unknown, reconciled absence,
 * grant registration, superseding intent creation — and then dies abruptly once
 * the grant has been consumed but the successor has not been dispatched.
 *
 * The safety question this answers: after a crash in that window, does recovery
 * leave the successor recoverable *and* keep the grant spent? A grant that reopens
 * would let one operator decision authorize an unbounded number of dispatches.
 */

const config = JSON.parse(process.argv[2]);
const { openLedgerStore } = await import('../../../dist/node-store.js');

const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const ANCHOR = 'anchor-preflight-0001';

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

function dieSilently() {
  process.kill(process.pid, 'SIGKILL');
}

function intentRecord(intentId, naturalKey, targetId, anchorRef) {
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

const opened = openLedgerStore({ databasePath: config.dbPath }, config.createdAt);
if (!opened.ok) {
  announce('ERROR', { label: 'open', code: opened.error.code });
  process.exit(3);
}
const store = opened.value;

must(await store.runRecovery({ recoveredAt: config.recoveredAt }), 'recovery');

// Original intent, ending in a reconciled absence so a retry is required.
must(
  await store.prepareIntent({
    candidate: intentRecord(
      config.originalIntentId,
      config.naturalKey,
      config.originalTargetId,
      ANCHOR,
    ),
  }),
  'prepare',
);
const dispatched = must(
  await store.recordDispatchStart({
    intentId: config.originalIntentId,
    expectedRecordVersion: 1,
    dispatchedAt: config.dispatchedAt,
  }),
  'dispatch',
);
const unknown = must(
  await store.markUnknownOutcome({
    intentId: config.originalIntentId,
    expectedRecordVersion: dispatched.recordVersion,
    occurredAt: config.unknownAt,
    cause: 'COMMAND_FAILED_NONZERO',
  }),
  'unknown',
);
must(
  await store.reconcileAbsent({
    intentId: config.originalIntentId,
    expectedRecordVersion: unknown.recordVersion,
    occurredAt: config.absentAt,
    evidence: {
      evidenceId: 'evidence-absence-c9',
      kind: 'absence',
      adapter: 'github',
      probedAt: config.dispatchedAt,
      absenceClassification: 'NOT_FOUND',
      evidenceDigest: EVIDENCE_DIGEST,
      anchorRef: ANCHOR,
    },
  }),
  'absent',
);

const authorization = {
  authorizationId: 'retry-auth-c9',
  originalIntentId: config.originalIntentId,
  originalTargetNaturalKeys: [config.naturalKey],
  operatorId: 'operator-oncall-1',
  authorizedAt: config.authorizedAt,
  justification: 'crash window C9',
  supersedingIntentId: config.successorIntentId,
};
must(await store.registerRetryAuthorization({ authorization }), 'register');

must(
  await store.createSupersedingIntent({
    authorization,
    originalIntentId: config.originalIntentId,
    intentId: config.successorIntentId,
    operation: 'create-pull-request',
    surface: 'cli',
    agent: { identityId: 'agent-crash-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: config.successorTargetId,
        naturalKey: config.naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: config.successorAnchor,
        evidenceRefs: [],
      },
    ],
    createdAt: config.successorCreatedAt,
  }),
  'supersede',
);

if (config.checkpoint === 'AFTER_GRANT_CONSUMED') {
  // Consumed, but the successor was never dispatched. Die without a word.
  dieSilently();
}

announce('READY', { checkpoint: config.checkpoint });
process.stdin.resume();
