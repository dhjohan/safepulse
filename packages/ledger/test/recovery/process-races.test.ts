/**
 * Multi-process contention.
 *
 * These tests spawn real processes that contend on one SQLite file behind a
 * release barrier. In-process tests cannot prove this: the whole safety claim is
 * that the collision check and the write it protects are atomic *across
 * connections*, and a single process serialises itself for free.
 *
 * Two rules the suite follows, because violating either makes a race test
 * decorative:
 *
 * - losers are never retried, and a contended mutating call must not be retried
 *   by the implementation either;
 * - an unexpected error code fails the test rather than being tolerated as
 *   "some contention happened".
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';

import { createWorkspace, raceWorkers } from './support/process-harness.js';
import { readJournal } from './support/upstream-journal.js';

const created = '2026-04-01T10:00:00Z';
const dispatchedAt = '2026-04-01T10:00:05Z';
const recoveredAt = '2026-04-01T11:00:00Z';
const KEY = 'github:acme/widgets:pull-request-race';

const workspaces: ReturnType<typeof createWorkspace>[] = [];
const stores: LedgerStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  for (const workspace of workspaces.splice(0)) {
    workspace.cleanup();
  }
});

function unwrap<T>(result: LedgerResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a ledger value, received ${result.error.code}`);
  }
  return result.value;
}

function workspace(): ReturnType<typeof createWorkspace> {
  const space = createWorkspace();
  workspaces.push(space);
  return space;
}

/**
 * Creates the database before any worker is spawned.
 *
 * SQLite converts a fresh file to WAL under an exclusive lock. Six processes doing
 * that at the same instant is a *startup* race, and on Windows it can legitimately
 * fail with a bounded error. These tests measure mutation contention, so the file
 * and its journal are created first and the measurement starts from a database that
 * already exists.
 *
 * Retrying an open would be defensible here — no mutation has begun. Retrying a
 * mutating call would not be, and is never done.
 */
async function initialize(space: ReturnType<typeof createWorkspace>): Promise<void> {
  const store = open(space);
  unwrap(await store.runRecovery({ recoveredAt }));
  unwrap(await store.close());
}

function open(space: ReturnType<typeof createWorkspace>): LedgerStore {
  const opened = openLedgerStore({ databasePath: space.dbPath }, created);
  if (!opened.ok) {
    throw new Error(`open failed: ${opened.error.code}`);
  }
  stores.push(opened.value);
  return opened.value;
}

interface RaceOutcome {
  readonly ok: boolean;
  readonly code?: string;
}

function outcomeOf(event: Record<string, unknown>): RaceOutcome {
  return event['outcome'] as RaceOutcome;
}

describe('multi-process contention', () => {
  test('R1 — many processes preparing one natural key produce exactly one intent', async () => {
    const space = workspace();
    await initialize(space);
    const workers = 8;
    const configs = Array.from({ length: workers }, (_, index) => ({
      dbPath: space.dbPath,
      workerId: index,
      mode: 'prepare',
      intentId: `intent-race-prepare-${String(index).padStart(4, '0')}`,
      targetId: `target-race-prepare-${String(index).padStart(4, '0')}`,
      naturalKey: KEY,
      createdAt: created,
      recoveredAt,
    }));

    const { results, ready } = await raceWorkers('race-worker.mjs', configs);
    expect(ready, 'every worker must reach the barrier').toBe(workers);

    const outcomes = results.filter((event) => event.event === 'RESULT').map(outcomeOf);
    expect(outcomes).toHaveLength(workers);

    const winners = outcomes.filter((outcome) => outcome.ok);
    expect(winners, 'exactly one prepare may succeed').toHaveLength(1);

    // Losers must fail with a bounded, expected code. A raw invariant error means
    // the storage layer let a collision reach the engine instead of deciding it.
    // The safety property is "one winner", not "every loser returns the same code".
    // A loser may legitimately observe `E_LEDGER_BUSY` under load; what it must
    // never do is succeed, and it must never surface a raw invariant error (which
    // would mean a collision reached the engine instead of being decided here).
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_INTENT_COLLISION_UNKNOWN_OUTCOME', 'E_LEDGER_BUSY']).toContain(loser.code);
    }

    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.intentCount).toBe(1);
    expect(integrity.claimCount).toBe(1);
    expect(integrity.problems).toEqual([]);
  });

  test('R2 — many processes transitioning one record version settle it once', async () => {
    const space = workspace();
    await initialize(space);

    const workers = 6;
    const configs = Array.from({ length: workers }, (_, index) => ({
      dbPath: space.dbPath,
      journalPath: space.journalPath,
      workerId: index,
      mode: 'transition',
      intentId: 'intent-race-transition-0001',
      naturalKey: KEY,
      targetId: 'target-race-transition-0001',
      expectedRecordVersion: 1,
      dispatchedAt,
      createdAt: created,
      recoveredAt,
    }));

    const { results, ready } = await raceWorkers('race-worker.mjs', configs, {
      beforeRelease: async () => {
        // Every worker has already recovered while the ledger was quiescent, so
        // creating the contended record now cannot be promoted by a peer's sweep.
        const fixture = open(space);
        unwrap(await fixture.runRecovery({ recoveredAt }));
        unwrap(
          await fixture.prepareIntent({
            candidate: {
              version: 1,
              intentId: 'intent-race-transition-0001',
              operation: 'create-pull-request',
              surface: 'cli',
              adapter: 'github',
              agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
              payload: { storage: 'none', sha256: 'a'.repeat(64) },
              targets: [
                {
                  targetId: 'target-race-transition-0001',
                  naturalKey: KEY,
                  targetState: 'INTENT_PREPARED',
                  payloadSha256: null,
                  anchorRef: 'anchor-preflight-0001',
                  evidenceRefs: [],
                },
              ],
              state: 'INTENT_PREPARED',
              stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
              createdAt: created,
              updatedAt: created,
              dispatch: null,
              supersedesIntentId: null,
              supersededByIntentId: null,
              retryAuthorization: null,
              evidence: [],
              resolution: [],
            },
          }),
        );
        unwrap(await fixture.close());
      },
    });
    expect(ready).toBe(workers);

    const outcomes = results.filter((event) => event.event === 'RESULT').map(outcomeOf);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);

    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_LEDGER_CONFLICT', 'E_LEDGER_BUSY', 'E_INVALID_STATE_TRANSITION']).toContain(
        loser.code,
      );
    }

    // Exactly one winner may have invoked the upstream service. A second
    // invocation is a duplicate mutation, which is the failure this guards.
    const invocations = readJournal(space.journalPath).filter(
      (entry) => entry.event === 'INVOCATION_STARTED',
    );
    expect(invocations).toHaveLength(1);

    const store = open(space);
    // Read before recovering: the winner's durable result is a dispatched record,
    // and recovery is expected to promote it afterwards. Asserting after the sweep
    // would test recovery rather than the race.
    const current = unwrap(await store.getIntent({ intentId: 'intent-race-transition-0001' }));
    expect(current.recordVersion).toBe(2);
    expect(current.record.state).toBe('DISPATCHED');

    const recovered = unwrap(await store.runRecovery({ recoveredAt }));
    expect(recovered.recoveredIntentIds).toEqual(['intent-race-transition-0001']);
    expect(
      unwrap(await store.getIntent({ intentId: 'intent-race-transition-0001' })).record.state,
    ).toBe('UNKNOWN_OUTCOME');
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });

  test('R3a — many processes presenting the SAME grant consume it exactly once', async () => {
    const space = workspace();
    const setup = open(space);
    unwrap(await setup.runRecovery({ recoveredAt }));

    const originalId = 'intent-race-shared-original';
    unwrap(
      await setup.prepareIntent({
        candidate: {
          version: 1,
          intentId: originalId,
          operation: 'create-pull-request',
          surface: 'cli',
          adapter: 'github',
          agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: 'a'.repeat(64) },
          targets: [
            {
              targetId: 'target-race-shared-original',
              naturalKey: KEY,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: 'anchor-preflight-0001',
              evidenceRefs: [],
            },
          ],
          state: 'INTENT_PREPARED',
          stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
          createdAt: created,
          updatedAt: created,
          dispatch: null,
          supersedesIntentId: null,
          supersededByIntentId: null,
          retryAuthorization: null,
          evidence: [],
          resolution: [],
        },
      }),
    );
    const dispatched = unwrap(
      await setup.recordDispatchStart({
        intentId: originalId,
        expectedRecordVersion: 1,
        dispatchedAt,
      }),
    );
    const unknown = unwrap(
      await setup.markUnknownOutcome({
        intentId: originalId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2026-04-01T10:00:20Z',
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    unwrap(
      await setup.reconcileAbsent({
        intentId: originalId,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2026-04-01T10:01:00Z',
        evidence: {
          evidenceId: 'evidence-shared-absence',
          kind: 'absence',
          adapter: 'github',
          probedAt: '2026-04-01T10:00:10Z',
          absenceClassification: 'NOT_FOUND',
          evidenceDigest: 'b'.repeat(64),
          anchorRef: 'anchor-preflight-0001',
        },
      }),
    );

    // ONE grant, ONE bound superseding intent, presented by every worker. This is
    // the consumption guarantee; the natural-key race below is a different test.
    const sharedGrant = {
      authorizationId: 'retry-auth-shared-0001',
      originalIntentId: originalId,
      originalTargetNaturalKeys: [KEY],
      operatorId: 'operator-oncall-1',
      authorizedAt: '2026-04-01T10:02:00Z',
      justification: 'shared grant race',
      supersedingIntentId: 'intent-race-shared-retry',
    };
    unwrap(await setup.registerRetryAuthorization({ authorization: sharedGrant }));
    unwrap(await setup.close());

    const workers = 6;
    const configs = Array.from({ length: workers }, (_, index) => ({
      dbPath: space.dbPath,
      workerId: index,
      mode: 'supersede',
      authorization: sharedGrant,
      originalIntentId: originalId,
      intentId: sharedGrant.supersedingIntentId,
      naturalKey: KEY,
      targetId: `target-race-shared-retry-${String(index)}`,
      createdAt: '2026-04-01T10:03:00Z',
      recoveredAt,
    }));

    const { results, ready } = await raceWorkers('race-worker.mjs', configs);
    expect(ready, 'every worker must reach the barrier').toBe(workers);

    const outcomes = results.filter((event) => event.event === 'RESULT').map(outcomeOf);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    // The grant is consumed before the intent-identity check, so a loser is told
    // the grant is spent rather than left guessing.
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_RETRY_AUTHORIZATION_CONSUMED', 'E_LEDGER_BUSY']).toContain(loser.code);
    }

    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));

    // Exactly one superseding intent exists, and the grant points at it.
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.problems).toEqual([]);
    expect(integrity.intentCount).toBe(2);
    expect(integrity.claimCount).toBe(1);

    // A later replay, after everything settled, must still be refused.
    const replay = await store.createSupersedingIntent({
      authorization: sharedGrant,
      originalIntentId: originalId,
      intentId: sharedGrant.supersedingIntentId,
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: 'a'.repeat(64) },
      targets: [
        {
          targetId: 'target-race-shared-replay',
          naturalKey: KEY,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-0009',
          evidenceRefs: [],
        },
      ],
      createdAt: '2026-04-01T10:10:00Z',
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error.code).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
    }
  });

  test('R3 — one retry authorization licenses exactly one superseding intent', async () => {
    const space = workspace();
    const setup = open(space);
    unwrap(await setup.runRecovery({ recoveredAt }));

    const originalId = 'intent-race-original-0001';
    unwrap(
      await setup.prepareIntent({
        candidate: {
          version: 1,
          intentId: originalId,
          operation: 'create-pull-request',
          surface: 'cli',
          adapter: 'github',
          agent: { identityId: 'agent-race-01', identityKind: 'agent', displayName: null },
          payload: { storage: 'none', sha256: 'a'.repeat(64) },
          targets: [
            {
              targetId: 'target-race-original-0001',
              naturalKey: KEY,
              targetState: 'INTENT_PREPARED',
              payloadSha256: null,
              anchorRef: 'anchor-preflight-0001',
              evidenceRefs: [],
            },
          ],
          state: 'INTENT_PREPARED',
          stateReason: { code: 'DISPATCH_REQUESTED', detail: null },
          createdAt: created,
          updatedAt: created,
          dispatch: null,
          supersedesIntentId: null,
          supersededByIntentId: null,
          retryAuthorization: null,
          evidence: [],
          resolution: [],
        },
      }),
    );
    const dispatched = unwrap(
      await setup.recordDispatchStart({
        intentId: originalId,
        expectedRecordVersion: 1,
        dispatchedAt,
      }),
    );
    const unknown = unwrap(
      await setup.markUnknownOutcome({
        intentId: originalId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: '2026-04-01T10:00:20Z',
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    unwrap(
      await setup.reconcileAbsent({
        intentId: originalId,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2026-04-01T10:01:00Z',
        evidence: {
          evidenceId: 'evidence-race-absence-0001',
          kind: 'absence',
          adapter: 'github',
          probedAt: '2026-04-01T10:00:10Z',
          absenceClassification: 'NOT_FOUND',
          evidenceDigest: 'b'.repeat(64),
          anchorRef: 'anchor-preflight-0001',
        },
      }),
    );

    // Each worker carries its own grant bound to its own superseding intent, so
    // the only contending resource is the natural key itself.
    const workers = 5;
    const grants = Array.from({ length: workers }, (_, index) => ({
      authorizationId: `retry-auth-race-${String(index).padStart(4, '0')}`,
      originalIntentId: originalId,
      originalTargetNaturalKeys: [KEY],
      operatorId: 'operator-oncall-1',
      authorizedAt: '2026-04-01T10:02:00Z',
      justification: 'race fixture',
      supersedingIntentId: `intent-race-retry-${String(index).padStart(4, '0')}`,
    }));
    for (const grant of grants) {
      unwrap(await setup.registerRetryAuthorization({ authorization: grant }));
    }
    unwrap(await setup.close());

    const configs = grants.map((grant, index) => ({
      dbPath: space.dbPath,
      workerId: index,
      mode: 'supersede',
      authorization: grant,
      originalIntentId: originalId,
      intentId: grant.supersedingIntentId,
      naturalKey: KEY,
      targetId: `target-race-retry-${String(index).padStart(4, '0')}`,
      createdAt: '2026-04-01T10:03:00Z',
      recoveredAt,
    }));

    const { results, ready } = await raceWorkers('race-worker.mjs', configs);
    expect(ready).toBe(workers);

    const outcomes = results.filter((event) => event.event === 'RESULT').map(outcomeOf);
    // The natural key is the contended resource: exactly one superseding intent may
    // take ownership of it, however many distinct grants were presented.
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
      expect(['E_INTENT_COLLISION_UNKNOWN_OUTCOME', 'E_LEDGER_BUSY']).toContain(loser.code);
    }

    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));
    const integrity = unwrap(await store.inspectIntegrity());
    expect(integrity.problems).toEqual([]);
    expect(integrity.claimCount).toBe(1);
    // original + one superseding intent
    expect(integrity.intentCount).toBe(2);
  });

  test('R4 — independent keys are not serialised into failure', async () => {
    const space = workspace();
    await initialize(space);
    const workers = 6;
    const configs = Array.from({ length: workers }, (_, index) => ({
      dbPath: space.dbPath,
      workerId: index,
      mode: 'prepare',
      intentId: `intent-race-independent-${String(index).padStart(4, '0')}`,
      targetId: `target-race-independent-${String(index).padStart(4, '0')}`,
      naturalKey: `github:acme/widgets:pull-request-independent-${String(index)}`,
      createdAt: created,
      recoveredAt,
    }));

    const { results, ready } = await raceWorkers('race-worker.mjs', configs);
    expect(ready).toBe(workers);

    const outcomes = results.filter((event) => event.event === 'RESULT').map(outcomeOf);
    expect(outcomes).toHaveLength(workers);
    // A control that always fails would make the other race tests meaningless.
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(workers);

    const store = open(space);
    unwrap(await store.runRecovery({ recoveredAt }));
    expect(unwrap(await store.inspectIntegrity()).intentCount).toBe(workers);
  });
});
