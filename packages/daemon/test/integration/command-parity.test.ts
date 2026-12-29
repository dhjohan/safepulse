/**
 * Command and compatibility parity for the acceptance surface (E2 Step 5).
 *
 * Every operation the facades expose is exercised against the real ledger in a state where
 * the same request succeeds in READY + HEALTHY, so a later refusal cannot pass merely
 * because the ledger would have rejected the request anyway. This suite proves:
 *
 * - success results and representative `E_LEDGER_*` errors are identical to the direct
 *   ledger's (the oracle test), never reshaped by the coordinator;
 * - every new-work operation refused by the admission matrix is refused before storage while
 *   QUIESCING; idempotent operations are proved absent directly, and the remainder are proved
 *   by the same request succeeding as a first-time operation after `resume`;
 * - the two facades expose exactly the surfaces ADR 0007 (as amended by ADR 0008) promises:
 *   no lifecycle or administration on the agent facade, no agent mutation path on the
 *   operator facade, shared reads and health on both, `start`/`close` host-only.
 *
 * Dispatch/settlement/recovery identity semantics stay in their dedicated suites; this file
 * is the conformance layer over the whole command surface.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { openLedgerStore } from '@safepulse/ledger/node';
import type { SupersedingIntentCommandRequest } from '@safepulse/ledger';

import type { AgentCoordinator, OperatorCoordinator } from '@safepulse/daemon/node';

import {
  absenceEvidence,
  buildIntent,
  commitEvidence,
  createDaemonFixture,
  inconclusiveEvidence,
  ISO,
  prepareAndDispatch,
  prepareToReconciledAbsent,
  prepareToUnknown,
  retryGrant,
  unwrap as unwrapDirect,
  type DaemonFixture,
} from '../support/fixture.js';

let fixture: DaemonFixture | null = null;

afterEach(async () => {
  if (fixture) {
    await fixture.cleanup();
    fixture = null;
  }
});

async function startedFixture(): Promise<DaemonFixture> {
  fixture = createDaemonFixture();
  const started = await fixture.coordinator.start();
  if (!started.ok) {
    throw new Error(`fixture could not start the coordinator: ${started.error.code}`);
  }
  return fixture;
}

function keyFor(suffix: string): string {
  return `github:acme/widgets:pull-request-${suffix}`;
}

function unwrapCoordinator<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: { readonly code: string } },
): T {
  if (!result.ok) {
    throw new Error(`expected a coordinator value, received ${result.error.code}`);
  }
  return result.value;
}

async function currentVersion(agent: AgentCoordinator, intentId: string): Promise<number> {
  const read = await agent.getIntent({ intentId });
  return unwrapCoordinator(read).recordVersion;
}

async function currentState(agent: AgentCoordinator, intentId: string): Promise<string> {
  const read = await agent.getIntent({ intentId });
  return unwrapCoordinator(read).record.state;
}

async function flush(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function supersedingRequest(options: {
  readonly grant: ReturnType<typeof retryGrant>;
  readonly originalIntentId: string;
  readonly intentId: string;
  readonly naturalKey: string;
}): SupersedingIntentCommandRequest {
  return {
    authorization: options.grant,
    originalIntentId: options.originalIntentId,
    intentId: options.intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    agent: { identityId: 'agent-daemon-01', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: 'a'.repeat(64) },
    targets: [
      {
        targetId: `target-${options.intentId}`,
        naturalKey: options.naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: 'anchor-preflight-0002',
        evidenceRefs: [],
      },
    ],
    createdAt: ISO.retryCreated,
  };
}

describe('direct-ledger oracle', () => {
  test('prepare and settlement results and errors match the direct ledger exactly', async () => {
    const fx = await startedFixture();
    const { agent } = fx;

    const candidateOptions = { intentId: 'intent-cp-oracle-0001', naturalKey: keyFor('oracle') };
    const prepared = unwrapCoordinator(
      await agent.prepareIntent({ candidate: buildIntent(candidateOptions) }),
    );
    const dispatched = unwrapCoordinator(
      await agent.recordDispatchStart(
        {
          intentId: candidateOptions.intentId,
          expectedRecordVersion: prepared.recordVersion,
          dispatchedAt: ISO.dispatched,
        },
        { requestId: 'request-oracle' },
      ),
    );

    // The same sequence against a direct store in its own database.
    const directDirectory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-oracle-'));
    const directPath = join(directDirectory, 'ledger.db');
    const opened = openLedgerStore({ databasePath: directPath }, ISO.created);
    if (!opened.ok) {
      throw new Error(`direct store could not open: ${opened.error.code}`);
    }
    const store = opened.value;
    try {
      const recovered = await store.runRecovery({ recoveredAt: ISO.created });
      if (!recovered.ok) {
        throw new Error(`direct recovery failed: ${recovered.error.code}`);
      }
      const directPreparedResult = await store.prepareIntent({
        candidate: buildIntent(candidateOptions),
      });
      if (!directPreparedResult.ok) {
        throw new Error(`direct prepare failed: ${directPreparedResult.error.code}`);
      }
      expect(prepared).toEqual(directPreparedResult.value);

      const directDispatchedResult = await store.recordDispatchStart({
        intentId: candidateOptions.intentId,
        expectedRecordVersion: directPreparedResult.value.recordVersion,
        dispatchedAt: ISO.dispatched,
      });
      if (!directDispatchedResult.ok) {
        throw new Error(`direct dispatch failed: ${directDispatchedResult.error.code}`);
      }
      expect(dispatched).toEqual(directDispatchedResult.value);

      // A stale settlement fails identically on both surfaces, envelope included.
      const directError = await store.commitDispatchedIntent({
        intentId: candidateOptions.intentId,
        expectedRecordVersion: dispatched.recordVersion + 100,
        occurredAt: ISO.reconciled,
      });
      const coordinatorError = await agent.commitDispatchedIntent({
        intentId: candidateOptions.intentId,
        expectedRecordVersion: dispatched.recordVersion + 100,
        occurredAt: ISO.reconciled,
      });
      expect(directError.ok).toBe(false);
      expect(coordinatorError.ok).toBe(false);
      if (!directError.ok && !coordinatorError.ok) {
        expect(coordinatorError.error).toEqual(directError.error);
        expect(coordinatorError.error.code).toBe('E_LEDGER_CONFLICT');
      }
      // The failed settlement settled nothing on the coordinator either.
      expect(agent.status().outstandingCount).toBe(1);
    } finally {
      await store.close();
      rmSync(directDirectory, { recursive: true, force: true });
    }
  });
});

describe('agent command success paths', () => {
  test('prepareIntent round-trips and getIntent reads it back', async () => {
    const fx = await startedFixture();
    const prepared = unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0001', naturalKey: keyFor('0001') }),
      }),
    );
    expect(prepared.recordVersion).toBe(1);
    expect(prepared.record.state).toBe('INTENT_PREPARED');

    const read = unwrapCoordinator(await fx.agent.getIntent({ intentId: 'intent-cp-0001' }));
    expect(read.record.targets[0]?.naturalKey).toBe(keyFor('0001'));
  });

  test('recordDispatchStart records exactly one outstanding entry', async () => {
    const fx = await startedFixture();
    await prepareAndDispatch(fx.agent, { intentId: 'intent-cp-0002', naturalKey: keyFor('0002') });
    expect(fx.agent.status().outstandingCount).toBe(1);
  });

  test('commitDispatchedIntent settles the outstanding entry', async () => {
    const fx = await startedFixture();
    const dispatched = await prepareAndDispatch(fx.agent, {
      intentId: 'intent-cp-0003',
      naturalKey: keyFor('0003'),
    });
    const committed = unwrapCoordinator(
      await fx.agent.commitDispatchedIntent({
        intentId: dispatched.intentId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    expect(committed.record.state).toBe('COMMITTED');
    expect(fx.agent.status().outstandingCount).toBe(0);
  });

  test('markUnknownOutcome settles the outstanding entry as unknown', async () => {
    const fx = await startedFixture();
    const dispatched = await prepareAndDispatch(fx.agent, {
      intentId: 'intent-cp-0004',
      naturalKey: keyFor('0004'),
    });
    const unknown = unwrapCoordinator(
      await fx.agent.markUnknownOutcome({
        intentId: dispatched.intentId,
        expectedRecordVersion: dispatched.recordVersion,
        occurredAt: ISO.unknown,
        cause: 'COMMAND_FAILED_NONZERO',
      }),
    );
    expect(unknown.record.state).toBe('UNKNOWN_OUTCOME');
    expect(fx.agent.status().outstandingCount).toBe(0);
  });

  test('markFailedSafe settles a never-dispatched intent', async () => {
    const fx = await startedFixture();
    const prepared = unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0005', naturalKey: keyFor('0005') }),
      }),
    );
    const failedSafe = unwrapCoordinator(
      await fx.agent.markFailedSafe({
        intentId: 'intent-cp-0005',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    expect(failedSafe.record.state).toBe('FAILED_SAFE');
    expect(fx.agent.status().outstandingCount).toBe(0);
  });

  test('recordInconclusiveProbe appends evidence without settling the outcome', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0006',
      naturalKey: keyFor('0006'),
    });
    const probed = unwrapCoordinator(
      await fx.agent.recordInconclusiveProbe({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        evidence: inconclusiveEvidence(),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(probed.record.state).toBe('UNKNOWN_OUTCOME');
    expect(probed.record.evidence).toHaveLength(1);
    expect(probed.record.evidence[0]?.kind).toBe('inconclusive');
  });

  test('reconcileCommit records commit evidence', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0007',
      naturalKey: keyFor('0007'),
    });
    const reconciled = unwrapCoordinator(
      await fx.agent.reconcileCommit({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        evidence: commitEvidence(),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(reconciled.record.state).toBe('RECONCILED_COMMIT');
  });

  test('reconcileAbsent records absence evidence', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0008',
      naturalKey: keyFor('0008'),
    });
    const reconciled = unwrapCoordinator(
      await fx.agent.reconcileAbsent({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        evidence: absenceEvidence(),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(reconciled.record.state).toBe('RECONCILED_ABSENT');
  });

  test('applyTargetEvidence settles the single target', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0009',
      naturalKey: keyFor('0009'),
    });
    const settled = unwrapCoordinator(
      await fx.agent.applyTargetEvidence({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        naturalKey: keyFor('0009'),
        evidence: absenceEvidence(),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(settled.record.state).toBe('RECONCILED_ABSENT');
    expect(settled.record.targets[0]?.targetState).toBe('RECONCILED_ABSENT');
  });

  test('evaluateIntentCollision reports free and blocked keys', async () => {
    const fx = await startedFixture();
    const free = unwrapCoordinator(
      await fx.agent.evaluateIntentCollision({ candidateNaturalKeys: [keyFor('free')] }),
    );
    expect(free.allowed).toBe(true);
    expect(free.blockers).toEqual([]);

    unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0010', naturalKey: keyFor('0010') }),
      }),
    );
    const blocked = unwrapCoordinator(
      await fx.agent.evaluateIntentCollision({ candidateNaturalKeys: [keyFor('0010')] }),
    );
    expect(blocked.allowed).toBe(false);
    // An UNRESOLVED claim blocks with the state of the target it shadows: a prepared
    // record blocked a candidate as prepared, not as an unknown outcome.
    expect(blocked.blockers[0]).toMatchObject({
      naturalKey: keyFor('0010'),
      intentId: 'intent-cp-0010',
      state: 'INTENT_PREPARED',
      code: 'E_INTENT_COLLISION_UNKNOWN_OUTCOME',
    });
  });

  test('listClaims reports the unresolved claim of a prepared intent', async () => {
    const fx = await startedFixture();
    unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0011', naturalKey: keyFor('0011') }),
      }),
    );
    const claims = unwrapCoordinator(await fx.agent.listClaims('intent-cp-0011'));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.disposition).toBe('UNRESOLVED');
    expect(claims[0]?.naturalKey).toBe(keyFor('0011'));
  });

  test('heartbeat succeeds on both facades while READY and HEALTHY', async () => {
    const fx = await startedFixture();
    const fromAgent = unwrapCoordinator(await fx.agent.heartbeat());
    expect(fromAgent.lifecycle).toBe('READY');
    expect(fromAgent.health).toBe('HEALTHY');
    const fromOperator = unwrapCoordinator(await fx.operator.heartbeat());
    expect(fromOperator.lifecycle).toBe('READY');
    expect(fx.agent.status()).toMatchObject({ lifecycle: 'READY', health: 'HEALTHY' });
  });
});

describe('operator command success paths', () => {
  test('requestHumanResolution escalates an unknown intent', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0020',
      naturalKey: keyFor('0020'),
    });
    const escalated = unwrapCoordinator(
      await fx.operator.requestHumanResolution({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: ISO.humanRequested,
      }),
    );
    expect(escalated.record.state).toBe('NEEDS_HUMAN_RESOLUTION');
  });

  test('resolveHuman records the operator decision after escalation', async () => {
    const fx = await startedFixture();
    const unknown = await prepareToUnknown(fx.agent, {
      intentId: 'intent-cp-0021',
      naturalKey: keyFor('0021'),
    });
    const escalated = unwrapCoordinator(
      await fx.operator.requestHumanResolution({
        intentId: unknown.intentId,
        expectedRecordVersion: unknown.recordVersion,
        occurredAt: ISO.humanRequested,
      }),
    );
    const resolved = unwrapCoordinator(
      await fx.operator.resolveHuman({
        intentId: unknown.intentId,
        expectedRecordVersion: escalated.recordVersion,
        occurredAt: ISO.resolved,
        resolution: {
          resolutionId: 'resolution-cp-0021',
          operatorId: 'operator-oncall-1',
          resolvedAt: ISO.resolved,
          outcome: 'RECONCILED_COMMIT',
          justification: 'operator confirmed the pull request exists upstream',
          evidenceRefs: [],
        },
      }),
    );
    // A unanimous commit outcome derives RECONCILED_COMMIT; HUMAN_RESOLVED is reserved
    // for the mixed-outcome aggregate override.
    expect(resolved.record.state).toBe('RECONCILED_COMMIT');
  });

  test('registerRetryAuthorization persists an unconsumed grant', async () => {
    const fx = await startedFixture();
    const absent = await prepareToReconciledAbsent(fx.agent, {
      intentId: 'intent-cp-0022',
      naturalKey: keyFor('0022'),
    });
    const grant = retryGrant({
      authorizationId: 'retry-auth-cp-0022',
      originalIntentId: absent.intentId,
      supersedingIntentId: 'intent-cp-retry-0022',
      naturalKeys: [keyFor('0022')],
    });
    const registered = unwrapCoordinator(
      await fx.operator.registerRetryAuthorization({ authorization: grant }),
    );
    expect(registered.consumedByIntentId).toBeNull();
    expect(registered.authorization.authorizationId).toBe('retry-auth-cp-0022');
  });

  test('an unbound grant is refused with the complete ledger error unchanged', async () => {
    const fx = await startedFixture();
    const intentId = 'intent-cp-0023';
    const naturalKey = keyFor('0023');
    await prepareToReconciledAbsent(fx.agent, { intentId, naturalKey });

    const directDirectory = mkdtempSync(join(tmpdir(), 'safepulse-ledger-grant-error-'));
    const directPath = join(directDirectory, 'ledger.db');
    const opened = openLedgerStore({ databasePath: directPath }, ISO.created);
    if (!opened.ok) {
      throw new Error(`direct store could not open: ${opened.error.code}`);
    }
    const direct = opened.value;
    try {
      const directRecovered = await direct.runRecovery({ recoveredAt: ISO.created });
      if (!directRecovered.ok) {
        throw new Error(`direct recovery failed: ${directRecovered.error.code}`);
      }
      const directPrepared = unwrapDirect(
        await direct.prepareIntent({ candidate: buildIntent({ intentId, naturalKey }) }),
      );
      const directDispatched = unwrapDirect(
        await direct.recordDispatchStart({
          intentId,
          expectedRecordVersion: directPrepared.recordVersion,
          dispatchedAt: ISO.dispatched,
        }),
      );
      const directUnknown = unwrapDirect(
        await direct.markUnknownOutcome({
          intentId,
          expectedRecordVersion: directDispatched.recordVersion,
          occurredAt: ISO.unknown,
          cause: 'COMMAND_FAILED_NONZERO',
        }),
      );
      unwrapDirect(
        await direct.reconcileAbsent({
          intentId,
          expectedRecordVersion: directUnknown.recordVersion,
          evidence: absenceEvidence(),
          occurredAt: ISO.reconciled,
        }),
      );

      const unbound = {
        ...retryGrant({
          authorizationId: 'retry-auth-cp-0023',
          originalIntentId: intentId,
          supersedingIntentId: 'intent-cp-retry-0023',
          naturalKeys: [naturalKey],
        }),
        supersedingIntentId: null,
      };
      const directRefused = await direct.registerRetryAuthorization({ authorization: unbound });
      const coordinatorRefused = await fx.operator.registerRetryAuthorization({
        authorization: unbound,
      });
      expect(directRefused.ok).toBe(false);
      expect(coordinatorRefused.ok).toBe(false);
      if (!directRefused.ok && !coordinatorRefused.ok) {
        expect(coordinatorRefused.error).toEqual(directRefused.error);
        expect(coordinatorRefused.error.code).toBe('E_RETRY_NOT_AUTHORIZED');
      }
    } finally {
      await direct.close();
      rmSync(directDirectory, { recursive: true, force: true });
    }
  });

  test('createSupersedingIntent consumes the grant and moves the claim', async () => {
    const fx = await startedFixture();
    const absent = await prepareToReconciledAbsent(fx.agent, {
      intentId: 'intent-cp-0024',
      naturalKey: keyFor('0024'),
    });
    const grant = retryGrant({
      authorizationId: 'retry-auth-cp-0024',
      originalIntentId: absent.intentId,
      supersedingIntentId: 'intent-cp-retry-0024',
      naturalKeys: [keyFor('0024')],
    });
    unwrapCoordinator(await fx.operator.registerRetryAuthorization({ authorization: grant }));
    const superseding = unwrapCoordinator(
      await fx.operator.createSupersedingIntent(
        supersedingRequest({
          grant,
          originalIntentId: absent.intentId,
          intentId: 'intent-cp-retry-0024',
          naturalKey: keyFor('0024'),
        }),
      ),
    );
    expect(superseding.record.state).toBe('INTENT_PREPARED');
    expect(superseding.record.supersedesIntentId).toBe(absent.intentId);

    const claims = unwrapCoordinator(await fx.operator.listClaims('intent-cp-retry-0024'));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.naturalKey).toBe(keyFor('0024'));
  });

  test('runRecovery after a drained quiescence promotes the prepared intent', async () => {
    const fx = await startedFixture();
    unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0025', naturalKey: keyFor('0025') }),
      }),
    );
    const quiesced = unwrapCoordinator(await fx.operator.quiesce(100));
    expect(quiesced.lifecycle).toBe('QUIESCING');

    const report = unwrapCoordinator(await fx.operator.runRecovery({ recoveredAt: ISO.recovered }));
    expect(report.recoveredIntentIds).toContain('intent-cp-0025');
    expect(await currentState(fx.agent, 'intent-cp-0025')).toBe('UNKNOWN_OUTCOME');
  });

  test('runRetention compacts an old failed-safe record', async () => {
    const fx = await startedFixture();
    const prepared = unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-cp-0026',
          naturalKey: keyFor('0026'),
          createdAt: '2020-01-01T00:00:00Z',
        }),
      }),
    );
    unwrapCoordinator(
      await fx.agent.markFailedSafe({
        intentId: 'intent-cp-0026',
        expectedRecordVersion: prepared.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );
    const report = unwrapCoordinator(
      await fx.operator.runRetention({
        retainedAt: ISO.recovered,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    expect(report.compactedIntentIds).toContain('intent-cp-0026');
    const integrity = unwrapCoordinator(await fx.operator.inspectIntegrity());
    expect(integrity.intentCount).toBe(0);
    expect(integrity.ok).toBe(true);
  });

  test('inspectIntegrity and describe report the live ledger', async () => {
    const fx = await startedFixture();
    unwrapCoordinator(
      await fx.agent.prepareIntent({
        candidate: buildIntent({ intentId: 'intent-cp-0027', naturalKey: keyFor('0027') }),
      }),
    );
    const integrity = unwrapCoordinator(await fx.operator.inspectIntegrity());
    expect(integrity.ok).toBe(true);
    expect(integrity.intentCount).toBe(1);
    expect(integrity.problems).toEqual([]);

    const info = unwrapCoordinator(await fx.operator.describe());
    expect(info.engine).toBe('better-sqlite3');
    expect(info.schemaVersion).toBe(5);
    expect(info.dispatchProtocolVersion).toBe(1);
  });

  test('operator reads stay available while degraded with an open store', async () => {
    const fx = await startedFixture();
    const dispatched = await prepareAndDispatch(fx.agent, {
      intentId: 'intent-cp-0028',
      naturalKey: keyFor('0028'),
    });
    fx.acquireCompetitor();
    fx.scheduler.tick();
    await flush();
    expect(fx.operator.status().health).toBe('DEGRADED');

    const read = unwrapCoordinator(await fx.operator.getIntent({ intentId: dispatched.intentId }));
    expect(read.record.state).toBe('DISPATCHED');
    const claims = unwrapCoordinator(await fx.operator.listClaims(dispatched.intentId));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.disposition).toBe('UNRESOLVED');
  });
});

describe('quiescence refusal parity', () => {
  test('every refused new-work operation leaves no write while QUIESCING', async () => {
    const fx = await startedFixture();
    const { agent, operator } = fx;

    // One intent per command, each in the state where its command succeeds in READY.
    const dispatchTarget = unwrapCoordinator(
      await agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-cp-q-dispatch',
          naturalKey: keyFor('q-dispatch'),
        }),
      }),
    );
    const failsafeTarget = unwrapCoordinator(
      await agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-cp-q-failsafe',
          naturalKey: keyFor('q-failsafe'),
        }),
      }),
    );
    const inconclusiveTarget = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-inconclusive',
      naturalKey: keyFor('q-inconclusive'),
    });
    const commitTarget = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-commit',
      naturalKey: keyFor('q-commit'),
    });
    const absentTarget = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-absent',
      naturalKey: keyFor('q-absent'),
    });
    const targetEvidenceTarget = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-target',
      naturalKey: keyFor('q-target'),
    });
    const humanRequestTarget = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-humanreq',
      naturalKey: keyFor('q-humanreq'),
    });
    const humanPending = await prepareToUnknown(agent, {
      intentId: 'intent-cp-q-human',
      naturalKey: keyFor('q-human'),
    });
    unwrapCoordinator(
      await operator.requestHumanResolution({
        intentId: humanPending.intentId,
        expectedRecordVersion: humanPending.recordVersion,
        occurredAt: ISO.humanRequested,
      }),
    );
    const grantRegistrationTarget = await prepareToReconciledAbsent(agent, {
      intentId: 'intent-cp-q-grantreg',
      naturalKey: keyFor('q-grantreg'),
      evidenceId: 'evidence-absence-q-grantreg',
    });
    const supersedeTarget = await prepareToReconciledAbsent(agent, {
      intentId: 'intent-cp-q-supersede',
      naturalKey: keyFor('q-supersede'),
      evidenceId: 'evidence-absence-q-supersede',
    });
    const grantForRegistration = retryGrant({
      authorizationId: 'retry-auth-cp-q-grantreg',
      originalIntentId: grantRegistrationTarget.intentId,
      supersedingIntentId: 'intent-cp-q-retry-reg',
      naturalKeys: [keyFor('q-grantreg')],
    });
    const grantForSupersede = retryGrant({
      authorizationId: 'retry-auth-cp-q-supersede',
      originalIntentId: supersedeTarget.intentId,
      supersedingIntentId: 'intent-cp-q-retry-sup',
      naturalKeys: [keyFor('q-supersede')],
    });
    unwrapCoordinator(
      await operator.registerRetryAuthorization({ authorization: grantForSupersede }),
    );
    const retentionTarget = unwrapCoordinator(
      await agent.prepareIntent({
        candidate: buildIntent({
          intentId: 'intent-cp-q-retention',
          naturalKey: keyFor('q-retention'),
          createdAt: '2020-01-01T00:00:00Z',
        }),
      }),
    );
    unwrapCoordinator(
      await agent.markFailedSafe({
        intentId: retentionTarget.record.intentId,
        expectedRecordVersion: retentionTarget.recordVersion,
        occurredAt: '2020-01-01T00:00:05Z',
      }),
    );

    // Nothing is outstanding: quiescence drains immediately and stays QUIESCING.
    const quiesced = unwrapCoordinator(await operator.quiesce(100));
    expect(quiesced.lifecycle).toBe('QUIESCING');
    expect(quiesced.outstandingCount).toBe(0);

    const expectRefused = (
      label: string,
      result: { readonly ok: boolean; readonly error?: { readonly code: string } },
    ): void => {
      expect(result.ok, label).toBe(false);
      expect(result.error?.code, label).toBe('E_DAEMON_NOT_READY');
    };

    const newCandidate = buildIntent({
      intentId: 'intent-cp-q-new',
      naturalKey: keyFor('q-new'),
    });
    expectRefused('prepareIntent', await agent.prepareIntent({ candidate: newCandidate }));
    // An identical prepare is idempotent, so success after resume would not prove the
    // refusal wrote nothing. Reads stay admitted while QUIESCING, so prove absence directly.
    const absentDuringQuiescence = await agent.getIntent({ intentId: newCandidate.intentId });
    expect(absentDuringQuiescence.ok).toBe(false);
    if (!absentDuringQuiescence.ok) {
      expect(absentDuringQuiescence.error.code).toBe('E_LEDGER_NOT_FOUND');
    }
    expectRefused(
      'recordDispatchStart',
      await agent.recordDispatchStart(
        {
          intentId: dispatchTarget.record.intentId,
          expectedRecordVersion: dispatchTarget.recordVersion,
          dispatchedAt: ISO.dispatched,
        },
        { requestId: 'request-cp-q-dispatch' },
      ),
    );
    expectRefused(
      'markFailedSafe',
      await agent.markFailedSafe({
        intentId: failsafeTarget.record.intentId,
        expectedRecordVersion: failsafeTarget.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    expectRefused(
      'recordInconclusiveProbe',
      await agent.recordInconclusiveProbe({
        intentId: inconclusiveTarget.intentId,
        expectedRecordVersion: inconclusiveTarget.recordVersion,
        evidence: inconclusiveEvidence('evidence-inconclusive-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expectRefused(
      'reconcileCommit',
      await agent.reconcileCommit({
        intentId: commitTarget.intentId,
        expectedRecordVersion: commitTarget.recordVersion,
        evidence: commitEvidence('evidence-commit-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expectRefused(
      'reconcileAbsent',
      await agent.reconcileAbsent({
        intentId: absentTarget.intentId,
        expectedRecordVersion: absentTarget.recordVersion,
        evidence: absenceEvidence('evidence-absence-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expectRefused(
      'applyTargetEvidence',
      await agent.applyTargetEvidence({
        intentId: targetEvidenceTarget.intentId,
        expectedRecordVersion: targetEvidenceTarget.recordVersion,
        naturalKey: keyFor('q-target'),
        evidence: absenceEvidence('evidence-absence-q-target'),
        occurredAt: ISO.reconciled,
      }),
    );
    expectRefused(
      'evaluateIntentCollision',
      await agent.evaluateIntentCollision({ candidateNaturalKeys: [keyFor('q-free')] }),
    );
    expectRefused(
      'requestHumanResolution',
      await operator.requestHumanResolution({
        intentId: humanRequestTarget.intentId,
        expectedRecordVersion: humanRequestTarget.recordVersion,
        occurredAt: ISO.humanRequested,
      }),
    );
    expectRefused(
      'resolveHuman',
      await operator.resolveHuman({
        intentId: humanPending.intentId,
        expectedRecordVersion: await currentVersion(agent, humanPending.intentId),
        occurredAt: ISO.resolved,
        resolution: {
          resolutionId: 'resolution-cp-q-human',
          operatorId: 'operator-oncall-1',
          resolvedAt: ISO.resolved,
          outcome: 'RECONCILED_COMMIT',
          justification: 'operator confirmed upstream',
          evidenceRefs: [],
        },
      }),
    );
    expectRefused(
      'registerRetryAuthorization',
      await operator.registerRetryAuthorization({ authorization: grantForRegistration }),
    );
    expectRefused(
      'createSupersedingIntent',
      await operator.createSupersedingIntent(
        supersedingRequest({
          grant: grantForSupersede,
          originalIntentId: supersedeTarget.intentId,
          intentId: 'intent-cp-q-retry-sup',
          naturalKey: keyFor('q-supersede'),
        }),
      ),
    );
    expectRefused(
      'runRetention',
      await operator.runRetention({
        retainedAt: ISO.recovered,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );

    // Spot-check that nothing landed: reads are admitted while QUIESCING.
    expect(await currentState(agent, dispatchTarget.record.intentId)).toBe('INTENT_PREPARED');
    expect(await currentState(agent, inconclusiveTarget.intentId)).toBe('UNKNOWN_OUTCOME');
    const integrityWhileQuiescing = unwrapCoordinator(await operator.inspectIntegrity());
    expect(integrityWhileQuiescing.problems).toEqual([]);

    const resumed = unwrapCoordinator(await operator.resume());
    expect(resumed.lifecycle).toBe('READY');

    // The identical requests now succeed as first-time operations, proving both that they
    // were valid all along and that the refusals wrote nothing.
    unwrapCoordinator(await agent.prepareIntent({ candidate: newCandidate }));
    unwrapCoordinator(
      await agent.markFailedSafe({
        intentId: failsafeTarget.record.intentId,
        expectedRecordVersion: failsafeTarget.recordVersion,
        occurredAt: ISO.reconciled,
      }),
    );
    expect(await currentState(agent, failsafeTarget.record.intentId)).toBe('FAILED_SAFE');

    const probed = unwrapCoordinator(
      await agent.recordInconclusiveProbe({
        intentId: inconclusiveTarget.intentId,
        expectedRecordVersion: inconclusiveTarget.recordVersion,
        evidence: inconclusiveEvidence('evidence-inconclusive-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(probed.record.state).toBe('UNKNOWN_OUTCOME');

    const committed = unwrapCoordinator(
      await agent.reconcileCommit({
        intentId: commitTarget.intentId,
        expectedRecordVersion: commitTarget.recordVersion,
        evidence: commitEvidence('evidence-commit-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(committed.record.state).toBe('RECONCILED_COMMIT');

    const absent = unwrapCoordinator(
      await agent.reconcileAbsent({
        intentId: absentTarget.intentId,
        expectedRecordVersion: absentTarget.recordVersion,
        evidence: absenceEvidence('evidence-absence-q'),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(absent.record.state).toBe('RECONCILED_ABSENT');

    const targetSettled = unwrapCoordinator(
      await agent.applyTargetEvidence({
        intentId: targetEvidenceTarget.intentId,
        expectedRecordVersion: targetEvidenceTarget.recordVersion,
        naturalKey: keyFor('q-target'),
        evidence: absenceEvidence('evidence-absence-q-target'),
        occurredAt: ISO.reconciled,
      }),
    );
    expect(targetSettled.record.state).toBe('RECONCILED_ABSENT');

    const free = unwrapCoordinator(
      await agent.evaluateIntentCollision({ candidateNaturalKeys: [keyFor('q-free')] }),
    );
    expect(free.allowed).toBe(true);

    const escalated = unwrapCoordinator(
      await operator.requestHumanResolution({
        intentId: humanRequestTarget.intentId,
        expectedRecordVersion: humanRequestTarget.recordVersion,
        occurredAt: ISO.humanRequested,
      }),
    );
    expect(escalated.record.state).toBe('NEEDS_HUMAN_RESOLUTION');

    const resolved = unwrapCoordinator(
      await operator.resolveHuman({
        intentId: humanPending.intentId,
        expectedRecordVersion: await currentVersion(agent, humanPending.intentId),
        occurredAt: ISO.resolved,
        resolution: {
          resolutionId: 'resolution-cp-q-human',
          operatorId: 'operator-oncall-1',
          resolvedAt: ISO.resolved,
          outcome: 'RECONCILED_COMMIT',
          justification: 'operator confirmed upstream',
          evidenceRefs: [],
        },
      }),
    );
    expect(resolved.record.state).toBe('RECONCILED_COMMIT');

    // A repeated identical grant is idempotent, so success after resume would not prove the
    // refusal wrote nothing. Supersession with an unregistered grant is a direct absence
    // proof through the public API.
    const unregisteredSuperseding = await operator.createSupersedingIntent(
      supersedingRequest({
        grant: grantForRegistration,
        originalIntentId: grantRegistrationTarget.intentId,
        intentId: 'intent-cp-q-retry-reg',
        naturalKey: keyFor('q-grantreg'),
      }),
    );
    expect(unregisteredSuperseding.ok).toBe(false);
    if (!unregisteredSuperseding.ok) {
      expect(unregisteredSuperseding.error.code).toBe('E_LEDGER_NOT_FOUND');
    }

    unwrapCoordinator(
      await operator.registerRetryAuthorization({ authorization: grantForRegistration }),
    );
    const registeredSuperseding = unwrapCoordinator(
      await operator.createSupersedingIntent(
        supersedingRequest({
          grant: grantForRegistration,
          originalIntentId: grantRegistrationTarget.intentId,
          intentId: 'intent-cp-q-retry-reg',
          naturalKey: keyFor('q-grantreg'),
        }),
      ),
    );
    expect(registeredSuperseding.record.state).toBe('INTENT_PREPARED');

    const superseding = unwrapCoordinator(
      await operator.createSupersedingIntent(
        supersedingRequest({
          grant: grantForSupersede,
          originalIntentId: supersedeTarget.intentId,
          intentId: 'intent-cp-q-retry-sup',
          naturalKey: keyFor('q-supersede'),
        }),
      ),
    );
    expect(superseding.record.state).toBe('INTENT_PREPARED');

    const retention = unwrapCoordinator(
      await operator.runRetention({
        retainedAt: ISO.recovered,
        maxFailedSafeAgeDays: 30,
        batchSize: 10,
      }),
    );
    expect(retention.compactedIntentIds).toContain(retentionTarget.record.intentId);

    // Dispatch start is exercised last because it leaves an outstanding entry behind.
    unwrapCoordinator(
      await agent.recordDispatchStart(
        {
          intentId: dispatchTarget.record.intentId,
          expectedRecordVersion: dispatchTarget.recordVersion,
          dispatchedAt: ISO.dispatched,
        },
        { requestId: 'request-cp-q-dispatch' },
      ),
    );
    expect(agent.status().outstandingCount).toBe(1);
  });
});

describe('facade surfaces', () => {
  test('the runtime facades expose exactly the contracted methods', async () => {
    const fx = await startedFixture();

    expect(Object.keys(fx.agent).sort()).toEqual(
      [
        'applyTargetEvidence',
        'commitDispatchedIntent',
        'evaluateIntentCollision',
        'getIntent',
        'heartbeat',
        'listClaims',
        'markFailedSafe',
        'markUnknownOutcome',
        'prepareIntent',
        'recordDispatchStart',
        'recordInconclusiveProbe',
        'reconcileAbsent',
        'reconcileCommit',
        'status',
      ].sort(),
    );
    expect(Object.keys(fx.operator).sort()).toEqual(
      [
        'createSupersedingIntent',
        'describe',
        'getIntent',
        'heartbeat',
        'inspectIntegrity',
        'listClaims',
        'quiesce',
        'reacquire',
        'registerRetryAuthorization',
        'requestHumanResolution',
        'resolveHuman',
        'resume',
        'runRecovery',
        'runRetention',
        'shutdown',
        'status',
      ].sort(),
    );
    expect(Object.keys(fx.coordinator).sort()).toEqual(
      ['agent', 'close', 'operator', 'start', 'status'].sort(),
    );

    expect(fx.agent).not.toHaveProperty('quiesce');
    expect(fx.agent).not.toHaveProperty('resume');
    expect(fx.agent).not.toHaveProperty('reacquire');
    expect(fx.agent).not.toHaveProperty('shutdown');
    expect(fx.agent).not.toHaveProperty('resolveHuman');
    expect(fx.agent).not.toHaveProperty('runRetention');
    expect(fx.operator).not.toHaveProperty('prepareIntent');
    expect(fx.operator).not.toHaveProperty('recordDispatchStart');
    expect(fx.operator).not.toHaveProperty('start');
    expect(fx.operator).not.toHaveProperty('close');
  });
});

/** Compile-time pin: the declared facade key sets cannot drift from the runtime ones. */
type AgentKeysExact = [keyof AgentCoordinator] extends [AgentExpectedKeys]
  ? [AgentExpectedKeys] extends [keyof AgentCoordinator]
    ? true
    : never
  : never;
type AgentExpectedKeys =
  | 'applyTargetEvidence'
  | 'commitDispatchedIntent'
  | 'evaluateIntentCollision'
  | 'getIntent'
  | 'heartbeat'
  | 'listClaims'
  | 'markFailedSafe'
  | 'markUnknownOutcome'
  | 'prepareIntent'
  | 'recordDispatchStart'
  | 'recordInconclusiveProbe'
  | 'reconcileAbsent'
  | 'reconcileCommit'
  | 'status';

type OperatorKeysExact = [keyof OperatorCoordinator] extends [OperatorExpectedKeys]
  ? [OperatorExpectedKeys] extends [keyof OperatorCoordinator]
    ? true
    : never
  : never;
type OperatorExpectedKeys =
  | 'createSupersedingIntent'
  | 'describe'
  | 'getIntent'
  | 'heartbeat'
  | 'inspectIntegrity'
  | 'listClaims'
  | 'quiesce'
  | 'reacquire'
  | 'registerRetryAuthorization'
  | 'requestHumanResolution'
  | 'resolveHuman'
  | 'resume'
  | 'runRecovery'
  | 'runRetention'
  | 'shutdown'
  | 'status';

const agentKeysExact: AgentKeysExact = true;
const operatorKeysExact: OperatorKeysExact = true;

describe('facade key types', () => {
  test('the declared facade surfaces match the contracted key sets', () => {
    expect(agentKeysExact).toBe(true);
    expect(operatorKeysExact).toBe(true);
  });
});
