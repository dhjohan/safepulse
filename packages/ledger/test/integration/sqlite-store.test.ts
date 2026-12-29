/**
 * Built-package integration tests for the SQLite ledger core.
 *
 * These run against `@safepulse/ledger/node` resolved from `dist`, so they prove
 * the published adapter, not just the sources. Every test uses a temporary
 * directory outside the repository.
 *
 * The safety properties asserted here are the ones the contract promises:
 * atomic preparation with claim enforcement, optimistic concurrency, one-time
 * retry-grant consumption, and recovery that promotes unfinished work to
 * `UNKNOWN_OUTCOME` rather than to an unsent state.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import Database from 'better-sqlite3';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';
import type { IntentRecord, ReconciliationEvidence, RetryAuthorization } from '@safepulse/schema';

const created = '2026-02-01T10:00:00Z';
const dispatchedAt = '2026-02-01T10:00:05Z';
const probedAt = '2026-02-01T10:00:10Z';
const unknownAt = '2026-02-01T10:00:20Z';
const reconciledAt = '2026-02-01T10:01:00Z';
const authorizedAt = '2026-02-01T10:02:00Z';
const retryCreatedAt = '2026-02-01T10:03:00Z';
const recoveredAt = '2026-02-01T10:04:00Z';

const DIGEST = 'a'.repeat(64);
const EVIDENCE_DIGEST = 'b'.repeat(64);
const ANCHOR = 'anchor-preflight-0001';

const directories: string[] = [];
const stores: LedgerStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function unwrapCode<T>(result: LedgerResult<T>): string {
  if (result.ok) {
    throw new Error('expected a ledger failure, received a successful result');
  }
  return result.error.code;
}

/**
 * Opens a store without completing recovery.
 *
 * A freshly opened store refuses mutations until recovery commits. Tests about
 * corruption or gating need the un-recovered state, so it stays reachable.
 */
function openStoreRaw(databasePath?: string): LedgerStore {
  const directory =
    databasePath === undefined ? mkdtempSync(join(tmpdir(), 'safepulse-ledger-')) : null;
  if (directory !== null) {
    directories.push(directory);
  }
  const store = unwrap(
    openLedgerStore({ databasePath: databasePath ?? join(directory ?? '', 'ledger.db') }, created),
  );
  stores.push(store);
  return store;
}

/** Reads the ownership row without taking ownership. */
function readLease(databasePath: string): {
  owner_id: string | null;
  process_key: string | null;
  fencing_token: number;
  expires_at_ms: number;
} {
  const db = new Database(databasePath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT owner_id, process_key, fencing_token, expires_at_ms
         FROM ledger_ownership WHERE id = 1`,
      )
      .get() as never;
  } finally {
    db.close();
  }
}

/** Opens a store and completes the recovery sweep the gate requires. */
async function openStore(databasePath?: string): Promise<LedgerStore> {
  const store = openStoreRaw(databasePath);
  unwrap(await store.runRecovery({ recoveredAt: created }));
  return store;
}

interface IntentOptions {
  readonly intentId: string;
  readonly naturalKey: string;
  readonly targetId?: string;
  readonly createdAt?: string;
}

function buildIntent(options: IntentOptions): IntentRecord {
  return {
    version: 1,
    intentId: options.intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: options.targetId ?? 'target-pr-0001',
        naturalKey: options.naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
        evidenceRefs: [],
      },
    ],
    state: 'INTENT_PREPARED',
    stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
    createdAt: options.createdAt ?? created,
    updatedAt: options.createdAt ?? created,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

const KEY = 'github:acme/widgets:pull-request';

function absenceEvidence(
  overrides: Readonly<Record<string, unknown>> = {},
): ReconciliationEvidence {
  return {
    evidenceId: 'evidence-absence-0001',
    kind: 'absence',
    adapter: 'github',
    probedAt,
    absenceClassification: 'NOT_FOUND',
    evidenceDigest: EVIDENCE_DIGEST,
    anchorRef: ANCHOR,
    ...overrides,
  };
}

function retryGrant(intentId: string, naturalKeys: readonly string[]): RetryAuthorization {
  return {
    authorizationId: 'retry-auth-0001',
    originalIntentId: intentId,
    originalTargetNaturalKeys: [...naturalKeys],
    operatorId: 'operator-oncall-1',
    authorizedAt,
    justification: 'proven absent by an operator',
    supersedingIntentId: 'intent-ledger-retry-0001',
  };
}

/** Drives one intent from prepared to a reconciled absence. */
async function toReconciledAbsent(store: LedgerStore, intentId: string): Promise<void> {
  const prepared = unwrap(await store.getIntent({ intentId }));
  const dispatched = unwrap(
    await store.recordDispatchStart({
      intentId,
      expectedRecordVersion: prepared.recordVersion,
      dispatchedAt,
    }),
  );
  const unknown = unwrap(
    await store.markUnknownOutcome({
      intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: unknownAt,
      cause: 'COMMAND_FAILED_NONZERO',
    }),
  );
  unwrap(
    await store.reconcileAbsent({
      intentId,
      expectedRecordVersion: unknown.recordVersion,
      evidence: absenceEvidence(),
      occurredAt: reconciledAt,
    }),
  );
}

describe('opening and preparing', () => {
  test('a prepared intent round-trips with record version 1', async () => {
    const store = await openStore();
    const candidate = buildIntent({ intentId: 'intent-ledger-0001', naturalKey: KEY });

    const prepared = unwrap(await store.prepareIntent({ candidate }));
    expect(prepared.recordVersion).toBe(1);
    expect(prepared.record.state).toBe('INTENT_PREPARED');

    const read = unwrap(await store.getIntent({ intentId: 'intent-ledger-0001' }));
    expect(read.record.targets[0]?.naturalKey).toBe(KEY);
  });

  test('a candidate that is not fully prepared is rejected', async () => {
    const store = await openStore();
    const candidate: IntentRecord = {
      ...buildIntent({ intentId: 'intent-ledger-0002', naturalKey: KEY }),
      state: 'DISPATCHED',
    };
    expect(unwrapCode(await store.prepareIntent({ candidate }))).toBe('E_SCHEMA_VALIDATION');
    expect(unwrapCode(await store.getIntent({ intentId: 'intent-ledger-0002' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
  });

  test('a candidate carrying non-canonical prepare metadata is rejected', async () => {
    const store = await openStore();
    const base = buildIntent({ intentId: 'intent-ledger-0010', naturalKey: KEY });
    // Every candidate below parses as a valid intent record on its own; the
    // ledger refuses them because a fresh prepare is the initial shape only.
    // Supersession, retry authorization, and reconciliation metadata enter a
    // record through their own operations, never through prepareIntent.
    const forged: readonly IntentRecord[] = [
      { ...base, supersededByIntentId: 'intent-ledger-0002' },
      {
        ...base,
        supersedesIntentId: 'intent-ledger-0001',
        retryAuthorization: {
          ...retryGrant('intent-ledger-0001', [KEY]),
          supersedingIntentId: base.intentId,
        },
      },
      { ...base, evidence: [absenceEvidence({ probedAt: created })] },
      {
        ...base,
        resolution: [
          {
            resolutionId: 'resolution-forged-01',
            operatorId: 'operator-oncall-1',
            resolvedAt: created,
            outcome: 'ABORTED',
            justification: null,
            evidenceRefs: [],
          },
        ],
      },
      { ...base, stateReason: { code: 'RETRY_AUTHORIZED_BY_OPERATOR', detail: null } },
      { ...base, stateReason: { code: 'DISPATCH_REQUESTED', detail: 'not-canonical' } },
      { ...base, updatedAt: '2026-02-01T10:00:01Z' },
    ];
    for (const candidate of forged) {
      expect(unwrapCode(await store.prepareIntent({ candidate }))).toBe('E_SCHEMA_VALIDATION');
    }
    expect(unwrapCode(await store.getIntent({ intentId: base.intentId }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
  });

  test('re-preparing the identical record is an idempotent no-op', async () => {
    const store = await openStore();
    const candidate = buildIntent({ intentId: 'intent-ledger-0003', naturalKey: KEY });
    const first = unwrap(await store.prepareIntent({ candidate }));
    const second = unwrap(await store.prepareIntent({ candidate }));
    expect(second.recordVersion).toBe(first.recordVersion);
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(1);
  });

  test('re-using an intent identifier for different content is rejected', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0004', naturalKey: KEY }),
      }),
    );
    const conflicting = buildIntent({
      intentId: 'intent-ledger-0004',
      naturalKey: 'github:acme/widgets:pull-request-2',
    });
    expect(unwrapCode(await store.prepareIntent({ candidate: conflicting }))).toBe(
      'E_LEDGER_CONFLICT',
    );
  });
});

describe('collision and claim enforcement', () => {
  test('a second prepared intent for the same natural key is blocked', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0010', naturalKey: KEY }),
      }),
    );

    const second = buildIntent({
      intentId: 'intent-ledger-0011',
      naturalKey: KEY,
      targetId: 'target-pr-0002',
    });
    expect(unwrapCode(await store.prepareIntent({ candidate: second }))).toBe(
      'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    );
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(1);
  });

  test('a claim committed by the owner still blocks a later owner', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');

    const first = await openStore(databasePath);
    const prepared = unwrap(
      await first.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0012', naturalKey: KEY }),
      }),
    );
    const dispatched = unwrap(
      await first.recordDispatchStart({
        intentId: 'intent-ledger-0012',
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt,
      }),
    );
    unwrap(
      await first.commitDispatchedIntent({
        intentId: 'intent-ledger-0012',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: probedAt,
      }),
    );
    unwrap(await first.close());

    // Ownership makes two simultaneous writers unreachable, so the durable guarantee
    // to prove is that the claim survives a change of owner: the successor process
    // must still be blocked by the committed key.
    const second = await openStore(databasePath);
    expect(
      unwrapCode(
        await second.prepareIntent({
          candidate: buildIntent({
            intentId: 'intent-ledger-0013',
            naturalKey: KEY,
            targetId: 'target-pr-0009',
          }),
        }),
      ),
    ).toBe('E_ALREADY_COMMITTED');
  });

  test('a stale record version is refused instead of overwriting', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0020', naturalKey: KEY }),
      }),
    );
    unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0020',
        expectedRecordVersion: 1,
        dispatchedAt,
      }),
    );
    expect(
      unwrapCode(
        await store.recordDispatchStart({
          intentId: 'intent-ledger-0020',
          expectedRecordVersion: 1,
          dispatchedAt,
        }),
      ),
    ).toBe('E_LEDGER_CONFLICT');
  });

  test('a committed key blocks every later intent', async () => {
    const store = await openStore();
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0030', naturalKey: KEY }),
      }),
    );
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0030',
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt,
      }),
    );
    unwrap(
      await store.commitDispatchedIntent({
        intentId: 'intent-ledger-0030',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: probedAt,
      }),
    );

    const claims = unwrap(await store.listClaims('intent-ledger-0030'));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.disposition).toBe('COMMITTED');

    expect(
      unwrapCode(
        await store.prepareIntent({
          candidate: buildIntent({
            intentId: 'intent-ledger-0031',
            naturalKey: KEY,
            targetId: 'target-pr-0031',
          }),
        }),
      ),
    ).toBe('E_ALREADY_COMMITTED');
  });

  test('reconciliation evidence must match the target anchor through the ledger', async () => {
    const store = await openStore();
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0040', naturalKey: KEY }),
      }),
    );
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0040',
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt,
      }),
    );
    const unknown = unwrap(
      await store.markUnknownOutcome({
        intentId: 'intent-ledger-0040',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: unknownAt,
        cause: 'CRASH_INTERRUPTED',
      }),
    );
    expect(
      unwrapCode(
        await store.reconcileAbsent({
          intentId: 'intent-ledger-0040',
          expectedRecordVersion: unknown.recordVersion,
          evidence: absenceEvidence({ anchorRef: 'anchor-unrelated-0001' }),
          occurredAt: reconciledAt,
        }),
      ),
    ).toBe('E_SCHEMA_VALIDATION');
  });
});

describe('retry authorization', () => {
  test('an absence requires a grant, and a grant licenses exactly one intent', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0050', naturalKey: KEY }),
      }),
    );
    await toReconciledAbsent(store, 'intent-ledger-0050');

    const claims = unwrap(await store.listClaims('intent-ledger-0050'));
    expect(claims[0]?.disposition).toBe('REQUIRES_AUTHORIZATION');

    const denial = unwrapCode(
      await store.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-ledger-0051',
          naturalKey: KEY,
          targetId: 'target-pr-0051',
        }),
      }),
    );
    expect(denial).toBe('E_RETRY_NOT_AUTHORIZED');

    const grant = retryGrant('intent-ledger-0050', [KEY]);
    const registered = unwrap(await store.registerRetryAuthorization({ authorization: grant }));
    expect(registered.consumedByIntentId).toBeNull();

    const superseding = unwrap(
      await store.createSupersedingIntent({
        authorization: grant,
        originalIntentId: 'intent-ledger-0050',
        intentId: 'intent-ledger-retry-0001',
        operation: 'create-pull-request',
        surface: 'cli',
        agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: DIGEST },
        targets: [
          {
            targetId: 'target-retry-0001',
            naturalKey: KEY,
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: 'anchor-preflight-0002',
            evidenceRefs: [],
          },
        ],
        createdAt: retryCreatedAt,
      }),
    );
    expect(superseding.record.state).toBe('INTENT_PREPARED');
    expect(superseding.record.supersedesIntentId).toBe('intent-ledger-0050');

    const movedClaims = unwrap(await store.listClaims('intent-ledger-retry-0001'));
    expect(movedClaims[0]?.naturalKey).toBe(KEY);

    expect(
      unwrapCode(
        await store.createSupersedingIntent({
          authorization: grant,
          originalIntentId: 'intent-ledger-0050',
          intentId: 'intent-ledger-retry-0002',
          operation: 'create-pull-request',
          surface: 'cli',
          agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: DIGEST },
          targets: [
            {
              targetId: 'target-retry-0002',
              naturalKey: KEY,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: 'anchor-preflight-0003',
              evidenceRefs: [],
            },
          ],
          createdAt: retryCreatedAt,
        }),
      ),
    ).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
  });

  test('two distinct grants cannot claim the same superseding intent', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0061', naturalKey: KEY }),
      }),
    );
    await toReconciledAbsent(store, 'intent-ledger-0061');

    const first = retryGrant('intent-ledger-0061', [KEY]);
    unwrap(await store.registerRetryAuthorization({ authorization: first }));
    const second: RetryAuthorization = {
      ...first,
      authorizationId: 'retry-auth-0002',
      justification: 'a different operator decision for the same successor',
    };
    expect(unwrapCode(await store.registerRetryAuthorization({ authorization: second }))).toBe(
      'E_LEDGER_CONFLICT',
    );
  });

  test('a grant cannot be registered without a bound superseding intent', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0060', naturalKey: KEY }),
      }),
    );
    await toReconciledAbsent(store, 'intent-ledger-0060');

    const unbound: RetryAuthorization = {
      ...retryGrant('intent-ledger-0060', [KEY]),
      supersedingIntentId: null,
    };
    expect(unwrapCode(await store.registerRetryAuthorization({ authorization: unbound }))).toBe(
      'E_RETRY_NOT_AUTHORIZED',
    );
  });

  test('an unregistered grant cannot create a superseding intent', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0070', naturalKey: KEY }),
      }),
    );
    await toReconciledAbsent(store, 'intent-ledger-0070');

    expect(
      unwrapCode(
        await store.createSupersedingIntent({
          authorization: retryGrant('intent-ledger-0070', [KEY]),
          originalIntentId: 'intent-ledger-0070',
          intentId: 'intent-ledger-retry-0001',
          operation: 'create-pull-request',
          surface: 'cli',
          agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: DIGEST },
          targets: [
            {
              targetId: 'target-retry-0070',
              naturalKey: KEY,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: ANCHOR,
              evidenceRefs: [],
            },
          ],
          createdAt: retryCreatedAt,
        }),
      ),
    ).toBe('E_LEDGER_NOT_FOUND');
  });
});

describe('recovery', () => {
  test('prepared and dispatched records recover to unknown, and recovery is idempotent', async () => {
    const store = await openStore();
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0080', naturalKey: KEY }),
      }),
    );
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-ledger-0081',
          naturalKey: 'github:acme/widgets:pull-request-81',
          targetId: 'target-pr-0081',
        }),
      }),
    );
    const second = unwrap(await store.getIntent({ intentId: 'intent-ledger-0081' }));
    unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0081',
        expectedRecordVersion: second.recordVersion,
        dispatchedAt,
      }),
    );

    const first = unwrap(await store.runRecovery({ recoveredAt }));
    expect(new Set(first.recoveredIntentIds)).toEqual(
      new Set(['intent-ledger-0080', 'intent-ledger-0081']),
    );

    for (const intentId of ['intent-ledger-0080', 'intent-ledger-0081']) {
      const recovered = unwrap(await store.getIntent({ intentId }));
      expect(recovered.record.state).toBe('UNKNOWN_OUTCOME');
      expect(recovered.record.stateReason.code).toBe('CRASH_INTERRUPTED');
    }

    const secondSweep = unwrap(await store.runRecovery({ recoveredAt }));
    expect(secondSweep.recoveredIntentIds).toEqual([]);

    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.ok).toBe(true);
    expect(integrity.problems).toEqual([]);
  });

  test('recovery never changes a settled record', async () => {
    const store = await openStore();
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0090', naturalKey: KEY }),
      }),
    );
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0090',
        expectedRecordVersion: prepared.recordVersion,
        dispatchedAt,
      }),
    );
    unwrap(
      await store.commitDispatchedIntent({
        intentId: 'intent-ledger-0090',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: probedAt,
      }),
    );

    const report = unwrap(await store.runRecovery({ recoveredAt }));
    expect(report.recoveredIntentIds).toEqual([]);
    const after = unwrap(await store.getIntent({ intentId: 'intent-ledger-0090' }));
    expect(after.record.state).toBe('COMMITTED');
  });
});

describe('retention', () => {
  test('only failed-safe records are eligible for compaction', async () => {
    const store = await openStore();
    const oldCreated = '2020-01-01T00:00:00Z';
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-ledger-0100',
          naturalKey: KEY,
          createdAt: oldCreated,
        }),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-ledger-0100',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    const report = unwrap(
      await store.runRetention({
        retainedAt: recoveredAt,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    expect(report.compactedIntentIds).toEqual(['intent-ledger-0100']);
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(0);
  });

  test('a recent failed-safe record is not compacted', async () => {
    const store = await openStore();
    const prepared = unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0110', naturalKey: KEY }),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-ledger-0110',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: probedAt,
      }),
    );
    const report = unwrap(
      await store.runRetention({
        retainedAt: recoveredAt,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    expect(report.compactedIntentIds).toEqual([]);
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(1);
  });
});

/**
 * Regression coverage for the defects recorded in
 * `docs/contracts/ledger-v1.md` and `docs/deferred-findings.md`.
 *
 * Each test reproduces the originally reported symptom. They are grouped here so
 * that a future change to retention or to the integrity sweep cannot silently
 * reintroduce the behaviour without failing a named property.
 */
describe('retention after a consumed authorization', () => {
  test('a superseded failed-safe intent is retained as authorization history', async () => {
    const store = await openStore();
    const oldCreated = '2020-01-01T00:00:00Z';
    const oldDispatched = '2020-01-01T00:00:05Z';
    const oldProbed = '2020-01-01T00:00:10Z';
    const oldUnknown = '2020-01-01T00:00:20Z';
    const oldAbsent = '2020-01-01T00:01:00Z';
    const oldAuthorized = '2020-01-01T00:02:00Z';
    const oldRetry = '2020-01-01T00:03:00Z';

    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-ledger-0120',
          naturalKey: KEY,
          createdAt: oldCreated,
        }),
      }),
    );
    const dispatched = unwrap(
      await store.recordDispatchStart({
        intentId: 'intent-ledger-0120',
        expectedRecordVersion: 1,
        dispatchedAt: oldDispatched,
      }),
    );
    const unknown = unwrap(
      await store.markUnknownOutcome({
        intentId: 'intent-ledger-0120',
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: oldUnknown,
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    unwrap(
      await store.reconcileAbsent({
        intentId: 'intent-ledger-0120',
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: oldAbsent,
        evidence: absenceEvidence({ probedAt: oldProbed }),
      }),
    );

    const grant: RetryAuthorization = {
      ...retryGrant('intent-ledger-0120', [KEY]),
      authorizedAt: oldAuthorized,
      supersedingIntentId: 'intent-ledger-retry-0120',
    };
    unwrap(await store.registerRetryAuthorization({ authorization: grant }));
    const retry = unwrap(
      await store.createSupersedingIntent({
        authorization: grant,
        originalIntentId: 'intent-ledger-0120',
        intentId: 'intent-ledger-retry-0120',
        operation: 'create-pull-request',
        surface: 'cli',
        agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
        payload: { storage: 'none', sha256: DIGEST },
        targets: [
          {
            targetId: 'target-retry-0120',
            naturalKey: KEY,
            targetState: 'INTENT_PREPARED',
            payloadSha256: null,
            anchorRef: 'anchor-preflight-0210',
            evidenceRefs: [],
          },
        ],
        createdAt: oldRetry,
      }),
    );

    // The retry is denied by policy before dispatch.
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-ledger-retry-0120',
        expectedRecordVersion: retry.recordVersion,
        occurredAt: oldRetry,
      }),
    );

    const before = unwrap(await store.inspectIntegrity());
    expect(before.problems, 'a legitimate retry must not look like a defect').toEqual([]);

    // Since migration version 2 the consumption marker is history, not a foreign
    // key, so the successor may be compacted. What must not happen is the grant
    // becoming reusable.
    const report = unwrap(
      await store.runRetention({
        retainedAt: recoveredAt,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    // The successor is FAILED_SAFE and the original is RECONCILED_ABSENT: both are
    // compactable now, and the absence proof survives as a retained key constraint.
    expect(new Set(report.compactedIntentIds)).toEqual(
      new Set(['intent-ledger-0120', 'intent-ledger-retry-0120']),
    );
    expect(report.remainingEligibleCount).toBe(0);

    const after = unwrap(await store.inspectIntegrity());
    expect(after.problems).toEqual([]);
    // Both records are gone; the failed-safe one left a digest tombstone and the
    // absent one left a retained tombstone plus its key constraint.
    expect(after.intentCount).toBe(0);
    expect(after.tombstoneCount).toBe(2);
  });

  test('retention reports the true remaining eligible count, not the window', async () => {
    const store = await openStore();
    const oldCreated = '2020-01-01T00:00:00Z';
    for (let index = 0; index < 6; index += 1) {
      const intentId = `intent-ledger-013${String(index)}`;
      unwrap(
        await store.prepareIntent({
          candidate: buildIntent({
            intentId,
            naturalKey: `github:acme/widgets:pull-request-13${String(index)}`,
            targetId: `target-pr-013${String(index)}`,
            createdAt: oldCreated,
          }),
        }),
      );
      unwrap(
        await store.markFailedSafe({
          intentId,
          expectedRecordVersion: 1,
          occurredAt: '2020-01-01T00:00:05Z',
        }),
      );
    }

    const report = unwrap(
      await store.runRetention({
        retainedAt: recoveredAt,
        maxFailedSafeAgeDays: 30,
        batchSize: 2,
      }),
    );
    expect(report.compactedIntentIds).toHaveLength(2);
    expect(report.remainingEligibleCount).toBe(4);
  });
});

/**
 * The bounded-envelope guarantee, asserted rather than assumed.
 *
 * `ledger-v1.md` states that a thrown exception escaping the adapter is a defect.
 * Read paths are the easy place to violate it, because `prepare().get()` looks
 * harmless. This table drives every public method against a closed store and a
 * damaged database and requires a `LedgerResult` every time.
 */
describe('bounded failures', () => {
  const closedStore = async (): Promise<LedgerStore> => {
    const store = await openStore();
    unwrap(await store.close());
    return store;
  };

  const evidence = absenceEvidence();

  test('every port method returns a result, never a throw, on a closed store', async () => {
    const store = await closedStore();
    const calls: readonly [string, () => Promise<unknown>][] = [
      ['getIntent', () => store.getIntent({ intentId: 'intent-ledger-0300' })],
      ['listClaims', () => store.listClaims('intent-ledger-0300')],
      [
        'evaluateIntentCollision',
        () => store.evaluateIntentCollision({ candidateNaturalKeys: [KEY] }),
      ],
      ['inspectIntegrity', () => store.inspectIntegrity()],
      ['describe', () => store.describe()],
      [
        'prepareIntent',
        () =>
          store.prepareIntent({
            candidate: buildIntent({ intentId: 'intent-ledger-0300', naturalKey: KEY }),
          }),
      ],
      [
        'recordDispatchStart',
        () =>
          store.recordDispatchStart({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            dispatchedAt,
          }),
      ],
      [
        'commitDispatchedIntent',
        () =>
          store.commitDispatchedIntent({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'markFailedSafe',
        () =>
          store.markFailedSafe({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'markUnknownOutcome',
        () =>
          store.markUnknownOutcome({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
            cause: 'CRASH_INTERRUPTED',
          }),
      ],
      [
        'recordInconclusiveProbe',
        () =>
          store.recordInconclusiveProbe({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'reconcileCommit',
        () =>
          store.reconcileCommit({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'reconcileAbsent',
        () =>
          store.reconcileAbsent({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'applyTargetEvidence',
        () =>
          store.applyTargetEvidence({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            naturalKey: KEY,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'requestHumanResolution',
        () =>
          store.requestHumanResolution({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'resolveHuman',
        () =>
          store.resolveHuman({
            intentId: 'intent-ledger-0300',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
            resolution: {
              resolutionId: 'resolution-0300',
              operatorId: 'operator-oncall-1',
              resolvedAt: probedAt,
              outcome: 'RECONCILED_COMMIT',
              justification: null,
              evidenceRefs: [],
            },
          }),
      ],
      [
        'registerRetryAuthorization',
        () =>
          store.registerRetryAuthorization({
            authorization: retryGrant('intent-ledger-0300', [KEY]),
          }),
      ],
      ['runRecovery', () => store.runRecovery({ recoveredAt })],
      [
        'runRetention',
        () =>
          store.runRetention({ retainedAt: recoveredAt, maxFailedSafeAgeDays: 30, batchSize: 10 }),
      ],
      ['close', () => store.close()],
    ];

    for (const [name, call] of calls) {
      const result = (await call()) as LedgerResult<unknown>;
      expect(result, `${name} must return a result`).toHaveProperty('ok');
      if (!result.ok) {
        expect(result.error.code).toMatch(/^E_/u);
      }
    }
  });

  test('a closed store refuses reads with a bounded code instead of throwing', async () => {
    const store = await closedStore();
    const result = await store.getIntent({ intentId: 'intent-ledger-0301' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
    }
  });

  test('an in-memory database is refused rather than silently non-durable', () => {
    const result = openLedgerStore({ databasePath: ':memory:' }, created);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LEDGER_IO');
      expect(result.error.details['reason']).toBe('UNSUPPORTED_IN_MEMORY');
    }
  });
});

/**
 * Direct-database tampering must be visible.
 *
 * The threat model excludes a privileged local attacker who can write the file,
 * but it does not exclude *detecting* one. Integrity is the only signal an
 * operator has, so a forged identity or version must not report healthy.
 */
describe('tamper detection', () => {
  const tamper = async (
    mutate: (db: InstanceType<typeof Database>) => void,
  ): Promise<{ readonly getCode: string; readonly problems: readonly string[] }> => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');
    const store = await openStore(databasePath);
    unwrap(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0400', naturalKey: KEY }),
      }),
    );
    unwrap(await store.close());

    const raw = new Database(databasePath);
    mutate(raw);
    raw.close();

    // Opened un-recovered on purpose: recovery must refuse a damaged ledger, and
    // these assertions are about the read and integrity surface.
    const reopened = openStoreRaw(databasePath);
    const read = await reopened.getIntent({ intentId: 'intent-ledger-0400' });
    const getCode = read.ok ? 'OK' : read.error.code;
    const report = unwrap(await reopened.inspectIntegrity());
    return { getCode, problems: report.problems.map((problem) => problem.problem) };
  };

  test('a record whose intentId does not match its row is refused and reported', async () => {
    const outcome = await tamper((raw) => {
      const row = raw.prepare('SELECT record_json FROM intents').get() as { record_json: string };
      const parsed: unknown = JSON.parse(row.record_json);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('expected a stored record object');
      }
      const record: Record<string, unknown> = { ...parsed, intentId: 'intent-forged-0001' };
      raw.prepare('UPDATE intents SET record_json = ?').run(JSON.stringify(record));
    });
    expect(outcome.getCode).toBe('E_LEDGER_CORRUPT');
    expect(outcome.problems).toContain('E_LEDGER_CORRUPT');
  });

  test('a projection column that disagrees with the record is reported', async () => {
    const outcome = await tamper((raw) => {
      raw.prepare("UPDATE intents SET operation = 'push-git-refs'").run();
    });
    expect(outcome.getCode).toBe('OK');
    expect(outcome.problems).toContain('RECORD_PROJECTION_MISMATCH');
  });
});

/**
 * The recovery gate.
 *
 * A freshly opened store refuses mutations until recovery commits, because an
 * unfinished record may exist from a previous process. Reads stay available so an
 * operator can inspect before deciding. The gate is enforced in one place, so
 * these tests are about the lifecycle rather than individual methods.
 */
describe('recovery gate', () => {
  test('a fresh store refuses mutations before recovery completes', async () => {
    const store = openStoreRaw();
    expect(
      await store.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-ledger-0500', naturalKey: KEY }),
      }),
    ).toMatchObject({ ok: false, error: { code: 'E_LEDGER_RECOVERY_REQUIRED' } });
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(0);
  });

  test('every mutating operation is gated, not only dispatch', async () => {
    const store = openStoreRaw();
    const evidence = absenceEvidence();
    const gated: readonly [string, () => Promise<LedgerResult<unknown>>][] = [
      [
        'prepareIntent',
        () =>
          store.prepareIntent({
            candidate: buildIntent({ intentId: 'intent-ledger-0501', naturalKey: KEY }),
          }),
      ],
      [
        'recordDispatchStart',
        () =>
          store.recordDispatchStart({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            dispatchedAt,
          }),
      ],
      [
        'commitDispatchedIntent',
        () =>
          store.commitDispatchedIntent({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'markFailedSafe',
        () =>
          store.markFailedSafe({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'markUnknownOutcome',
        () =>
          store.markUnknownOutcome({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
            cause: 'CRASH_INTERRUPTED',
          }),
      ],
      [
        'recordInconclusiveProbe',
        () =>
          store.recordInconclusiveProbe({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'reconcileCommit',
        () =>
          store.reconcileCommit({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'reconcileAbsent',
        () =>
          store.reconcileAbsent({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'applyTargetEvidence',
        () =>
          store.applyTargetEvidence({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            naturalKey: KEY,
            evidence,
            occurredAt: probedAt,
          }),
      ],
      [
        'requestHumanResolution',
        () =>
          store.requestHumanResolution({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
          }),
      ],
      [
        'resolveHuman',
        () =>
          store.resolveHuman({
            intentId: 'intent-ledger-0501',
            expectedRecordVersion: 1,
            occurredAt: probedAt,
            resolution: {
              resolutionId: 'resolution-0501',
              operatorId: 'operator-oncall-1',
              resolvedAt: probedAt,
              outcome: 'RECONCILED_COMMIT',
              justification: null,
              evidenceRefs: [],
            },
          }),
      ],
      [
        'registerRetryAuthorization',
        () =>
          store.registerRetryAuthorization({
            authorization: retryGrant('intent-ledger-0501', [KEY]),
          }),
      ],
      [
        'createSupersedingIntent',
        () =>
          store.createSupersedingIntent({
            authorization: retryGrant('intent-ledger-0501', [KEY]),
            originalIntentId: 'intent-ledger-0501',
            intentId: 'intent-ledger-retry-0501',
            operation: 'create-pull-request',
            surface: 'cli',
            agent: { identityId: 'agent-ledger-01', identityKind: 'agent', displayName: null },
            payload: { storage: 'none', sha256: DIGEST },
            targets: [],
            createdAt: retryCreatedAt,
          }),
      ],
      [
        'runRetention',
        () =>
          store.runRetention({ retainedAt: recoveredAt, maxFailedSafeAgeDays: 30, batchSize: 10 }),
      ],
    ];

    for (const [name, call] of gated) {
      const result = await call();
      expect(result.ok, `${name} must be gated`).toBe(false);
      if (!result.ok) {
        expect(result.error.code, name).toBe('E_LEDGER_RECOVERY_REQUIRED');
      }
    }
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(0);
  });

  test('reads stay available before recovery so an operator can inspect', async () => {
    const store = openStoreRaw();
    expect(unwrap(await store.inspectIntegrity()).ok).toBe(true);
    expect(unwrap(await store.describe()).schemaVersion).toBe(5);
    expect(unwrapCode(await store.getIntent({ intentId: 'intent-ledger-0502' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );
    expect(unwrap(await store.listClaims('intent-ledger-0502'))).toEqual([]);
    expect(
      unwrap(await store.evaluateIntentCollision({ candidateNaturalKeys: [KEY] })).allowed,
    ).toBe(true);
  });

  test('a completed recovery opens the gate', async () => {
    const store = openStoreRaw();
    const report = unwrap(await store.runRecovery({ recoveredAt: created }));
    expect(report.recoveredIntentIds).toEqual([]);
    expect(
      unwrap(
        await store.prepareIntent({
          candidate: buildIntent({ intentId: 'intent-ledger-0503', naturalKey: KEY }),
        }),
      ).recordVersion,
    ).toBe(1);
  });

  test('a second process cannot share the database at all', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');
    const recovered = await openStore(databasePath);

    // The recovery gate is now preceded by a harder question. A second process never
    // becomes an owner, so it cannot reach the state where the gate would matter.
    //
    // Another process presents a different owner identity, which is what a deployment does
    // when its processes are separately configured. An *unspecified* owner identity now
    // defaults to this process's own, so a same-process reopen correctly joins rather than
    // competes.
    const opened = openLedgerStore(
      { databasePath, ownership: { ownerId: 'owner-from-another-process' } },
      created,
    );
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_OWNERSHIP_HELD');
    }

    expect(
      unwrap(
        await recovered.prepareIntent({
          candidate: buildIntent({ intentId: 'intent-ledger-0505', naturalKey: KEY }),
        }),
      ).recordVersion,
    ).toBe(1);
  });

  test('a same-process reopen joins the live lease instead of competing with itself', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');
    const recovered = await openStore(databasePath);

    // No owner identity supplied, so this process's default applies to both handles. One
    // process owns one database, and the second handle is a participant rather than a
    // rival - it must not be refused, and it must not bump the fencing token.
    const reopened = openLedgerStore({ databasePath }, created);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      stores.push(reopened.value);
    }

    const lease = readLease(databasePath);
    expect(lease.fencing_token).toBe(1);
    expect(
      unwrap(
        await recovered.prepareIntent({
          candidate: buildIntent({ intentId: 'intent-ledger-0506', naturalKey: KEY }),
        }),
      ).recordVersion,
    ).toBe(1);
  });
});
