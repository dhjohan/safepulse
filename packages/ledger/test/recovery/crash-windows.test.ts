/**
 * Unacknowledged crash windows.
 *
 * These are the windows the original matrix claimed but did not create. A worker
 * that announces `READY` and is then killed has already told the parent the call
 * returned, so that is an *acknowledged* crash. Here the worker kills itself after
 * the durable write and says nothing at all, which is the only way to prove that a
 * committed write survives when nobody learned about it.
 *
 * The assertion order matters: `sawAnnouncement` must be false first, otherwise the
 * test would pass on a scenario it never created.
 */

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore } from '@safepulse/ledger';

import {
  createWorkspace,
  runToAbruptExit,
  runToCompletion,
  runUntilCheckpointThenKill,
} from './support/process-harness.js';
import { eventKinds, readJournal } from './support/upstream-journal.js';

const created = '2026-03-01T10:00:00Z';
const dispatchedAt = '2026-03-01T10:00:05Z';
const settledAt = '2026-03-01T10:00:10Z';
const recoveredAt = '2026-03-01T11:00:00Z';

const INTENT_ID = 'intent-crash-0001';
const TARGET_ID = 'target-crash-0001';
const KEY = 'github:acme/widgets:pull-request-crash';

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

function code(result: LedgerResult<unknown>): string {
  return result.ok ? 'OK' : result.error.code;
}

function workspace(): ReturnType<typeof createWorkspace> {
  const created_ = createWorkspace();
  workspaces.push(created_);
  return created_;
}

function crashConfig(
  space: ReturnType<typeof createWorkspace>,
  checkpoint: string,
): Record<string, unknown> {
  return {
    dbPath: space.dbPath,
    journalPath: space.journalPath,
    checkpoint,
    intentId: INTENT_ID,
    targetId: TARGET_ID,
    naturalKey: KEY,
    createdAt: created,
    dispatchedAt,
    settledAt,
    recoveredAt,
  };
}

/**
 * Opens the database the crashed process left behind, without recovering it.
 *
 * A killed owner leaves an unexpired lease, so takeover is refused until that lease
 * expires - which is the intended behaviour, not an inconvenience. Rather than waiting,
 * the parent supplies a clock past the expiry, which is exactly what a real successor
 * observes after the TTL and keeps these tests fast and deterministic.
 */
function reopen(space: ReturnType<typeof createWorkspace>): LedgerStore {
  const opened = openLedgerStore(
    {
      databasePath: space.dbPath,
      ownership: {
        ownerId: 'owner-recovery-parent',
        ttlMs: 15_000,
        heartbeatIntervalMs: 5_000,
        nowMs: () => Date.now() + 120_000,
      },
    },
    created,
  );
  if (!opened.ok) {
    throw new Error(`reopen failed: ${opened.error.code}`);
  }
  stores.push(opened.value);
  return opened.value;
}

describe('unacknowledged crash windows', () => {
  const cases: readonly {
    name: string;
    checkpoint: string;
    expectedState: string;
    expectedVersion: number;
  }[] = [
    {
      name: 'prepare committed, caller never learned',
      checkpoint: 'AFTER_PREPARE_NO_ACK',
      expectedState: 'UNKNOWN_OUTCOME',
      expectedVersion: 2,
    },
    {
      name: 'dispatch committed, caller never learned',
      checkpoint: 'AFTER_DISPATCH_COMMIT_NO_ACK',
      expectedState: 'UNKNOWN_OUTCOME',
      expectedVersion: 3,
    },
    {
      name: 'settle committed, caller never learned',
      checkpoint: 'AFTER_SETTLE_NO_ACK',
      expectedState: 'COMMITTED',
      expectedVersion: 3,
    },
  ];

  for (const scenario of cases) {
    test(`${scenario.name} still leaves the write on disk`, async () => {
      const space = workspace();
      const outcome = await runToAbruptExit(
        'crash-worker.mjs',
        crashConfig(space, scenario.checkpoint),
      );

      // The whole point: nothing was acknowledged.
      expect(outcome.sawAnnouncement, 'the worker must die without announcing').toBe(false);
      // Windows has no real signals: a self-kill surfaces as a non-zero exit code
      // rather than a terminated-by signal. Either way the point is that the
      // process did not shut down cleanly.
      const diedAbruptly = outcome.signal !== null || outcome.exitCode !== 0;
      expect(
        diedAbruptly,
        `the worker must die abruptly (signal=${String(outcome.signal)}, code=${String(outcome.exitCode)})`,
      ).toBe(true);

      const store = reopen(space);
      const report = unwrap(await store.runRecovery({ recoveredAt }));

      if (scenario.checkpoint === 'AFTER_SETTLE_NO_ACK') {
        expect(report.recoveredIntentIds).toEqual([]);
      } else {
        expect(report.recoveredIntentIds).toEqual([INTENT_ID]);
      }

      const record = unwrap(await store.getIntent({ intentId: INTENT_ID }));
      expect(record.record.state).toBe(scenario.expectedState);
      expect(record.recordVersion).toBe(scenario.expectedVersion);
      expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
    });
  }

  test('C9 — a crash after grant consumption keeps the grant spent', async () => {
    const space = workspace();
    const key = 'github:acme/widgets:grant-c9';
    const config = {
      dbPath: space.dbPath,
      journalPath: space.journalPath,
      checkpoint: 'AFTER_GRANT_CONSUMED',
      originalIntentId: 'intent-c9-original',
      originalTargetId: 'target-c9-original',
      successorIntentId: 'intent-c9-successor',
      successorTargetId: 'target-c9-successor',
      naturalKey: key,
      successorAnchor: 'anchor-preflight-c9',
      createdAt: created,
      dispatchedAt,
      unknownAt: '2026-03-01T10:00:20Z',
      absentAt: '2026-03-01T10:01:00Z',
      authorizedAt: '2026-03-01T10:02:00Z',
      successorCreatedAt: '2026-03-01T10:03:00Z',
      recoveredAt,
    };

    const outcome = await runToAbruptExit('grant-crash-worker.mjs', config);
    expect(outcome.sawAnnouncement, 'the worker must die without announcing').toBe(false);

    const store = reopen(space);
    const report = unwrap(await store.runRecovery({ recoveredAt }));

    // The successor was prepared but never dispatched, so recovery promotes it.
    expect(report.recoveredIntentIds).toEqual(['intent-c9-successor']);
    const successor = unwrap(await store.getIntent({ intentId: 'intent-c9-successor' }));
    expect(successor.record.state).toBe('UNKNOWN_OUTCOME');

    // The original keeps its absence proof and is untouched by recovery.
    const original = unwrap(await store.getIntent({ intentId: 'intent-c9-original' }));
    expect(original.record.state).toBe('RECONCILED_ABSENT');

    // One live owner, and it is the successor.
    const claims = unwrap(await store.listClaims('intent-c9-successor'));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.disposition).toBe('UNRESOLVED');

    // The grant must still be spent: reusing it would let one operator decision
    // authorize repeated dispatches.
    const reuse = await store.createSupersedingIntent({
      authorization: {
        authorizationId: 'retry-auth-c9',
        originalIntentId: 'intent-c9-original',
        originalTargetNaturalKeys: [key],
        operatorId: 'operator-oncall-1',
        authorizedAt: '2026-03-01T10:02:00Z',
        justification: 'crash window C9',
        supersedingIntentId: 'intent-c9-successor',
      },
      originalIntentId: 'intent-c9-original',
      intentId: 'intent-c9-successor',
      operation: 'create-pull-request',
      surface: 'cli',
      agent: { identityId: 'agent-crash-01', identityKind: 'agent', displayName: null },
      payload: { storage: 'none', sha256: 'a'.repeat(64) },
      targets: [
        {
          targetId: 'target-c9-replay',
          naturalKey: key,
          targetState: 'INTENT_PREPARED',
          payloadSha256: null,
          anchorRef: 'anchor-preflight-c9b',
          evidenceRefs: [],
        },
      ],
      createdAt: '2026-03-01T10:05:00Z',
    });
    expect(reuse.ok).toBe(false);
    if (!reuse.ok) {
      expect(reuse.error.code).toBe('E_RETRY_AUTHORIZATION_CONSUMED');
    }

    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});

/**
 * Crash-window matrix.
 *
 * Each scenario kills a real child process at a named point, then inspects the
 * database the process left behind. The assertions are about what the disk holds
 * and what recovery is allowed to conclude — never about what the killed process
 * managed to print.
 *
 * The distinction this file exists to protect:
 *
 *   "no acknowledgement" != "not committed"
 *
 * A worker can commit and die before the parent reads its line, so a missing
 * `READY` is not evidence of an absent write. Only the database is evidence.
 */

describe('crash windows', () => {
  test('C0 — killed before prepare commits leaves nothing behind', async () => {
    const space = workspace();
    const outcome = await runUntilCheckpointThenKill(
      'crash-worker.mjs',
      crashConfig(space, 'BEFORE_PREPARE'),
    );
    expect(outcome.sawCheckpoint).toBe(true);

    const store = reopen(space);
    // The gate is closed on open regardless of what the worker reported.
    expect(
      code(
        await store.prepareIntent({
          candidate: {
            version: 1,
            intentId: 'intent-crash-9999',
            operation: 'create-pull-request',
            surface: 'cli',
            adapter: 'github',
            agent: { identityId: 'agent-crash-01', identityKind: 'agent', displayName: null },
            payload: { storage: 'none', sha256: 'a'.repeat(64) },
            targets: [
              {
                targetId: 'target-crash-9999',
                naturalKey: 'github:acme/widgets:pull-request-crash-9999',
                targetState: 'INTENT_PREPARED',
                payloadSha256: null,
                anchorRef: null,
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
      ),
    ).toBe('E_LEDGER_RECOVERY_REQUIRED');

    const report = unwrap(await store.runRecovery({ recoveredAt }));
    expect(report.recoveredIntentIds).toEqual([]);
    expect(code(await store.getIntent({ intentId: INTENT_ID }))).toBe('E_LEDGER_NOT_FOUND');
    expect(readJournal(space.journalPath)).toEqual([]);
  });

  /**
   * `expectedVersion` is the record version after recovery, so it encodes how many
   * durable transitions the worker committed before it died: version 1 is the
   * prepare, version 2 the dispatch start, and recovery adds exactly one. Deriving
   * it per scenario keeps the assertion honest instead of assuming every crash
   * happened at the same depth.
   */
  const unfinished: readonly {
    name: string;
    checkpoint: string;
    journal: readonly string[];
    expectedVersion: number;
  }[] = [
    {
      name: 'C1 — committed prepared, killed before acknowledgement',
      checkpoint: 'AFTER_PREPARE',
      journal: [],
      expectedVersion: 2,
    },
    {
      name: 'C2 — prepared acknowledged, killed before dispatch start',
      checkpoint: 'BEFORE_DISPATCH',
      journal: [],
      expectedVersion: 2,
    },
    {
      name: 'C3 — dispatch committed, killed before acknowledgement',
      checkpoint: 'AFTER_DISPATCH_COMMIT',
      journal: [],
      expectedVersion: 3,
    },
    {
      name: 'C4 — dispatch acknowledged, killed before invocation',
      checkpoint: 'BEFORE_INVOCATION',
      journal: [],
      expectedVersion: 3,
    },
    {
      name: 'C5 — killed during upstream invocation',
      checkpoint: 'DURING_INVOCATION',
      journal: ['INVOCATION_STARTED'],
      expectedVersion: 3,
    },
    {
      name: 'C6 — mutation landed, killed before ledger settlement',
      checkpoint: 'AFTER_MUTATION_LANDED',
      journal: ['INVOCATION_STARTED', 'MUTATION_LANDED', 'DEFINITE_RESPONSE_OBSERVED'],
      expectedVersion: 3,
    },
  ];

  for (const scenario of unfinished) {
    test(`${scenario.name} recovers to unknown and never fabricates an outcome`, async () => {
      const space = workspace();
      const outcome = await runUntilCheckpointThenKill(
        'crash-worker.mjs',
        crashConfig(space, scenario.checkpoint),
      );
      expect(outcome.sawCheckpoint, 'the worker must reach the checkpoint').toBe(true);

      const before = readJournal(space.journalPath);
      expect(eventKinds(before)).toEqual([...scenario.journal]);

      const store = reopen(space);
      const report = unwrap(await store.runRecovery({ recoveredAt }));

      // Exactly one intent was recovered: the crash left an unfinished record,
      // whatever the worker did or did not get to report.
      expect(report.recoveredIntentIds).toEqual([INTENT_ID]);

      const recovered = unwrap(await store.getIntent({ intentId: INTENT_ID }));
      expect(recovered.record.state).toBe('UNKNOWN_OUTCOME');
      expect(recovered.record.stateReason.code).toBe('CRASH_INTERRUPTED');
      // Exactly one durable recovery transition, not a re-write per sweep.
      expect(recovered.recordVersion).toBe(scenario.expectedVersion);

      // The key stays blocked, so a new attempt cannot silently re-mutate it.
      const claims = unwrap(await store.listClaims(INTENT_ID));
      expect(claims).toHaveLength(1);
      expect(claims[0]?.disposition).toBe('UNRESOLVED');

      // Recovery must not fabricate a commit, an absence, or an invocation.
      const after = readJournal(space.journalPath);
      expect(after).toEqual(before);

      // A second sweep changes nothing.
      const second = unwrap(await store.runRecovery({ recoveredAt }));
      expect(second.recoveredIntentIds).toEqual([]);
      expect(unwrap(await store.getIntent({ intentId: INTENT_ID })).recordVersion).toBe(
        scenario.expectedVersion,
      );

      expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
    });
  }

  test('C7 — settled record survives a crash after the settle committed', async () => {
    const space = workspace();
    const outcome = await runUntilCheckpointThenKill(
      'crash-worker.mjs',
      crashConfig(space, 'AFTER_SETTLE'),
    );
    expect(outcome.sawCheckpoint).toBe(true);

    const store = reopen(space);
    const report = unwrap(await store.runRecovery({ recoveredAt }));
    expect(report.recoveredIntentIds).toEqual([]);

    const settled = unwrap(await store.getIntent({ intentId: INTENT_ID }));
    expect(settled.record.state).toBe('COMMITTED');
    expect(settled.recordVersion).toBe(3);
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });

  test('C8 — a clean acknowledged run needs no recovery', async () => {
    const space = workspace();
    const outcome = await runToCompletion(
      'crash-worker.mjs',
      crashConfig(space, 'AFTER_SETTLE_ACK'),
    );
    expect(outcome.exitCode).toBe(0);
    const acknowledged = outcome.events.find((event) => event.event === 'ACKNOWLEDGED');
    expect(acknowledged?.['state']).toBe('COMMITTED');

    const store = reopen(space);
    const report = unwrap(await store.runRecovery({ recoveredAt }));
    expect(report.recoveredIntentIds).toEqual([]);
    expect(unwrap(await store.getIntent({ intentId: INTENT_ID })).record.state).toBe('COMMITTED');
  });

  test('C6 follow-up — only explicit evidence moves a landed mutation to committed', async () => {
    const space = workspace();
    await runUntilCheckpointThenKill(
      'crash-worker.mjs',
      crashConfig(space, 'AFTER_MUTATION_LANDED'),
    );

    const store = reopen(space);
    unwrap(await store.runRecovery({ recoveredAt }));

    // Recovery refused to guess. A separate, deliberate probe supplies evidence.
    const unknown = unwrap(await store.getIntent({ intentId: INTENT_ID }));
    expect(unknown.record.state).toBe('UNKNOWN_OUTCOME');

    const reconciled = unwrap(
      await store.reconcileCommit({
        intentId: INTENT_ID,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: '2026-03-01T11:05:00Z',
        evidence: {
          evidenceId: 'evidence-commit-0001',
          kind: 'commit',
          adapter: 'github',
          observedAt: '2026-03-01T11:02:00Z',
          evidenceDigest: 'b'.repeat(64),
          upstreamResourceId: null,
          provenance: 'AUTOMATED_PROBE',
          anchorRef: 'anchor-preflight-0001',
        },
      }),
    );
    expect(reconciled.record.state).toBe('RECONCILED_COMMIT');
    expect(unwrap(await store.listClaims(INTENT_ID))[0]?.disposition).toBe('COMMITTED');
    expect(unwrap(await store.inspectIntegrity()).problems).toEqual([]);
  });
});
