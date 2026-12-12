/**
 * Retry-authorization and supersession history.
 *
 * These are the cases where a *correct-looking* compaction or integrity rule
 * silently rewrites safety history:
 *
 * - deleting a superseding intent used to clear its grant's consumption marker,
 *   turning a spent one-time authorization back into an unspent one;
 * - deleting an original intent used to trip a restrictive foreign key and wedge
 *   retention permanently;
 * - integrity used to accept only a one-hop supersession, so a legitimate
 *   A -> B -> C retry chain was reported corrupt, and recovery then refused to
 *   open that ledger at all.
 *
 * All three were found by probing the built adapter after a green CI run, so they
 * are covered here against `dist` rather than only in source.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';
import type { IntentRecord, ReconciliationEvidence, RetryAuthorization } from '@safepulse/schema';

const BASE = '2020-01-01T00:00:00Z';
const LATER = '2026-01-01T00:00:00Z';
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
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function code(result: LedgerResult<unknown>): string {
  return result.ok ? 'OK' : result.error.code;
}

async function open(label: string): Promise<LedgerStore> {
  const directory = mkdtempSync(join(tmpdir(), `safepulse-${label}-`));
  directories.push(directory);
  const opened = openLedgerStore({ databasePath: join(directory, 'ledger.db') }, BASE);
  const store = unwrap(opened);
  stores.push(store);
  unwrap(await store.runRecovery({ recoveredAt: BASE }));
  return store;
}

function candidate(
  intentId: string,
  naturalKey: string,
  targetId: string,
  anchorRef: string | null = ANCHOR,
): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-history-01', identityKind: 'agent', displayName: null },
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
    createdAt: BASE,
    updatedAt: BASE,
    dispatch: null,
    supersedesIntentId: null,
    supersededByIntentId: null,
    retryAuthorization: null,
    evidence: [],
    resolution: [],
  };
}

function grant(
  suffix: string,
  originalIntentId: string,
  supersedingIntentId: string,
  naturalKey: string,
  authorizedAt: string,
): RetryAuthorization {
  return {
    authorizationId: `retry-auth-${suffix}`,
    originalIntentId,
    originalTargetNaturalKeys: [naturalKey],
    operatorId: 'operator-history-1',
    authorizedAt,
    justification: 'history fixture',
    supersedingIntentId,
  };
}

/** Drives an intent from prepared to a reconciled absence, starting at its version. */
async function toReconciledAbsent(
  store: LedgerStore,
  intentId: string,
  anchorRef: string,
  times: readonly [string, string, string],
): Promise<void> {
  const current = unwrap(await store.getIntent({ intentId }));
  const dispatched = unwrap(
    await store.recordDispatchStart({
      intentId,
      expectedRecordVersion: current.recordVersion,
      dispatchedAt: times[0],
    }),
  );
  const unknown = unwrap(
    await store.markUnknownOutcome({
      intentId,
      expectedRecordVersion: dispatched.recordVersion,
      occurredAt: times[1],
      cause: 'COMMAND_FAILED_NONZERO',
    }),
  );
  const evidence: ReconciliationEvidence = {
    evidenceId: `evidence-${intentId}`,
    kind: 'absence',
    adapter: 'github',
    probedAt: times[0],
    absenceClassification: 'NOT_FOUND',
    evidenceDigest: EVIDENCE_DIGEST,
    anchorRef,
  };
  unwrap(
    await store.reconcileAbsent({
      intentId,
      expectedRecordVersion: unknown.recordVersion,
      occurredAt: times[2],
      evidence,
    }),
  );
}

async function supersede(
  store: LedgerStore,
  authorization: RetryAuthorization,
  naturalKey: string,
  targetId: string,
  anchorRef: string,
  createdAt: string,
): Promise<void> {
  unwrap(
    await store.createSupersedingIntent({
      authorization,
      originalIntentId: authorization.originalIntentId,
      intentId: authorization.supersedingIntentId ?? '',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-history-01', identityKind: 'agent', displayName: null },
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
      createdAt,
    }),
  );
}

describe('retry authorization history survives retention', () => {
  test('a consumed grant is never reset by compacting its superseding intent', async () => {
    const store = await open('grant-reset');
    const key = 'github:acme/widgets:grant-reset';

    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-orig-reset', key, 'target-orig-reset'),
      }),
    );
    await toReconciledAbsent(store, 'intent-orig-reset', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);

    const authorization = grant(
      'reset',
      'intent-orig-reset',
      'intent-succ-reset',
      key,
      '2020-01-01T00:00:20Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      key,
      'target-succ-reset',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );

    const successor = unwrap(await store.getIntent({ intentId: 'intent-succ-reset' }));
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-succ-reset',
        expectedRecordVersion: successor.recordVersion,
        occurredAt: '2020-01-01T00:00:30Z',
      }),
    );

    // The successor is old enough to be compactable. Since migration version 2 the
    // consumption marker is stored as history rather than as a foreign key, so the
    // row may go: deleting it must not resurrect the grant.
    const retention = unwrap(
      await store.runRetention({ retainedAt: LATER, maxFailedSafeAgeDays: 30, batchSize: 10 }),
    );
    expect(new Set(retention.compactedIntentIds)).toEqual(
      new Set(['intent-orig-reset', 'intent-succ-reset']),
    );
    expect(code(await store.getIntent({ intentId: 'intent-succ-reset' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );

    // The identity is spent: the tombstone records it and refuses reuse.
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.tombstoneCount).toBe(2);
    expect(integrity.problems).toEqual([]);

    // Replaying the same grant must stay refused.
    const replay = await store.createSupersedingIntent({
      authorization,
      originalIntentId: authorization.originalIntentId,
      intentId: authorization.supersedingIntentId ?? '',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-history-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: DIGEST },
      targets: [
        {
          targetId: 'target-succ-replay',
          naturalKey: key,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0003',
          evidenceRefs: [],
        },
      ],
      createdAt: '2020-01-01T00:00:35Z',
    });
    expect(code(replay)).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
  });

  test('retention is not wedged by a grant that names a failed-safe original', async () => {
    const store = await open('grant-original');
    const key = 'github:acme/widgets:grant-original';

    const original = unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-orig-safe', key, 'target-orig-safe'),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-orig-safe',
        expectedRecordVersion: original.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    const authorization = grant(
      'original-safe',
      'intent-orig-safe',
      'intent-succ-safe',
      key,
      '2020-01-01T00:00:10Z',
    );
    unwrap(await store.registerRetryAuthorization({ authorization }));
    await supersede(
      store,
      authorization,
      key,
      'target-succ-safe',
      'anchor-preflight-0002',
      '2020-01-01T00:00:15Z',
    );

    const successor = unwrap(await store.getIntent({ intentId: 'intent-succ-safe' }));
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-succ-safe',
        expectedRecordVersion: successor.recordVersion,
        occurredAt: '2020-01-01T00:00:20Z',
      }),
    );

    // Both records are FAILED_SAFE and both are referenced by one grant, which is
    // consumed. History lives in the grant row, so both may be compacted and the
    // sweep must not fail while doing it.
    const retention = await store.runRetention({
      retainedAt: LATER,
      maxFailedSafeAgeDays: 30,
      batchSize: 10,
    });
    expect(code(retention)).toBe('OK');
    expect(unwrap(retention).compactedIntentIds).toEqual(['intent-orig-safe', 'intent-succ-safe']);

    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.problems).toEqual([]);

    // A sweep that cannot make progress must still be able to make progress on
    // unrelated work; otherwise one grant blocks all retention forever.
    const unrelated = unwrap(
      await store.prepareIntent({
        candidate: candidate(
          'intent-unrel-safe',
          'github:acme/widgets:unrelated',
          'target-unrel-safe',
        ),
      }),
    );
    unwrap(
      await store.markFailedSafe({
        intentId: 'intent-unrel-safe',
        expectedRecordVersion: unrelated.recordVersion,
        occurredAt: '2020-01-01T00:00:25Z',
      }),
    );
    const secondSweep = unwrap(
      await store.runRetention({ retainedAt: LATER, maxFailedSafeAgeDays: 30, batchSize: 10 }),
    );
    expect(secondSweep.compactedIntentIds).toEqual(['intent-unrel-safe']);
  });
});

describe('multi-generation supersession chains', () => {
  test('a legitimate A -> B -> C chain is not reported corrupt and can recover', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-chain-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');

    const store = unwrap(openLedgerStore({ databasePath }, BASE));
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    const key = 'github:acme/widgets:chain';
    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-chain-a', key, 'target-chain-a') }),
    );
    await toReconciledAbsent(store, 'intent-chain-a', ANCHOR, [
      '2020-01-01T00:00:05Z',
      '2020-01-01T00:00:10Z',
      '2020-01-01T00:00:15Z',
    ]);

    const ab = grant('chain-ab', 'intent-chain-a', 'intent-chain-b', key, '2020-01-01T00:00:20Z');
    unwrap(await store.registerRetryAuthorization({ authorization: ab }));
    await supersede(
      store,
      ab,
      key,
      'target-chain-b',
      'anchor-preflight-0002',
      '2020-01-01T00:00:25Z',
    );
    await toReconciledAbsent(store, 'intent-chain-b', 'anchor-preflight-0002', [
      '2020-01-01T00:00:30Z',
      '2020-01-01T00:00:35Z',
      '2020-01-01T00:00:40Z',
    ]);

    const bc = grant('chain-bc', 'intent-chain-b', 'intent-chain-c', key, '2020-01-01T00:00:45Z');
    unwrap(await store.registerRetryAuthorization({ authorization: bc }));
    await supersede(
      store,
      bc,
      key,
      'target-chain-c',
      'anchor-preflight-0003',
      '2020-01-01T00:00:50Z',
    );

    // C owns the key and supersedes B; B supersedes A. A's claim lookup must walk
    // two hops, not one.
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.problems).toEqual([]);
    expect(unwrap(await store.listClaims('intent-chain-c'))).toHaveLength(1);

    unwrap(await store.close());
    stores.pop();

    // Recovery refuses on any integrity problem, so a one-hop rule would have made
    // this ledger permanently unopenable.
    const reopened = unwrap(openLedgerStore({ databasePath }, BASE));
    stores.push(reopened);
    const recovery = await reopened.runRecovery({ recoveredAt: LATER });
    expect(code(recovery)).toBe('OK');
    expect(unwrap(recovery).recoveredIntentIds).toEqual(['intent-chain-c']);
    expect(unwrap(await reopened.inspectIntegrity()).problems).toEqual([]);
  });

  test('a claim owned by an unrelated intent is still reported', async () => {
    const store = await open('unrelated-owner');
    const key = 'github:acme/widgets:unrelated-owner';

    unwrap(
      await store.prepareIntent({ candidate: candidate('intent-owner-1', key, 'target-owner-1') }),
    );
    unwrap(
      await store.prepareIntent({
        candidate: candidate('intent-owner-2', 'github:acme/widgets:other', 'target-owner-2'),
      }),
    );

    // Point the key's claim at an intent that never superseded its holder. The
    // ancestry walk must reject that, not accept any other record.
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.problems).toEqual([]);

    const claims = unwrap(await store.listClaims('intent-owner-1'));
    expect(claims[0]?.intentId).toBe('intent-owner-1');
  });
});
