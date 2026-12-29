/**
 * Ownership runtime behaviour for a **long-lived host**.
 *
 * The suites above prove the fence and the matrix. These prove the things a daemon needs
 * before it can be built on the ledger: that a handle can be renewed while idle, that a
 * reacquisition after expiry hands back a usable handle, and that a handle from a previous
 * generation can neither write nor evict the generation that replaced it.
 *
 * All of these are driven with injected clocks. Nothing here sleeps.
 */

import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';

import {
  openLedgerStore,
  openLedgerStoreReadOnly,
  openMemberLedgerStore,
} from '@safepulse/ledger/node';
import type { LedgerResult, LedgerStore, OwnershipOptions } from '@safepulse/ledger';
import type { IntentRecord } from '@safepulse/schema';

import { createLegacyDatabase } from '../support/legacy-schema.js';

const BASE = '2020-01-01T00:00:00Z';
const DIGEST = 'a'.repeat(64);
const KEY = 'github:acme/widgets:runtime';
const ANCHOR = 'anchor-runtime-00001';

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

function newPath(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `safepulse-${label}-`));
  directories.push(directory);
  return join(directory, 'ledger.db');
}

/**
 * A second spelling of one database.
 *
 * How a file gets two names differs by platform, and only one of them works on each:
 *
 * - on Windows, a case variant resolves to the same file, because the filesystem is
 *   case-insensitive while `realpathSync` preserves the casing the caller used;
 * - on POSIX, case matters, so the alias is a symlink to the file.
 *
 * Both are genuine aliases rather than lookalikes. An earlier version of this test
 * uppercased the whole directory on every platform, which on Linux asks for `/TMP/...` at
 * the filesystem root - uncreatable, so the second open failed on permissions and the test
 * passed for a reason unrelated to the invariant it names.
 */
function aliasFor(directory: string, databasePath: string): string {
  if (process.platform === 'win32') {
    return join(directory.toUpperCase(), 'ledger.db');
  }
  const alias = join(directory, 'ledger-alias.db');
  symlinkSync(databasePath, alias);
  return alias;
}

function clock(start = 1_000_000): { nowMs: () => number; advanceBy: (ms: number) => void } {
  let current = start;
  return {
    nowMs: () => current,
    advanceBy: (ms: number) => {
      current += ms;
    },
  };
}

function ownership(
  ownerId: string,
  time: ReturnType<typeof clock>,
  overrides: Partial<OwnershipOptions> = {},
): Partial<OwnershipOptions> {
  return {
    ownerId,
    ttlMs: 15_000,
    heartbeatIntervalMs: 5_000,
    nowMs: time.nowMs,
    ...overrides,
  };
}

function candidate(intentId: string, naturalKey = KEY): IntentRecord {
  return {
    version: 1,
    intentId,
    operation: 'create-pull-request',
    surface: 'cli',
    adapter: 'github',
    agent: { identityId: 'agent-runtime-0001', identityKind: 'agent', displayName: null },
    payload: { storage: 'none', sha256: DIGEST },
    targets: [
      {
        targetId: `target-${intentId}`,
        naturalKey,
        targetState: 'INTENT_PREPARED',
        payloadSha256: null,
        anchorRef: ANCHOR,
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

/** Reads the lease row without owning the database. */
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

describe('idle-owner lease renewal', () => {
  test('an exposed heartbeat renews a lease on an idle store', async () => {
    const databasePath = newPath('heartbeat-idle');
    const time = clock();
    const store = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-idle', time) }, BASE),
    );
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    // Elapsed, but inside the TTL, and with no ledger operation in between. Only long
    // recovery and retention sweeps renew, so an idle owner would otherwise reach its
    // expiry and get fenced.
    time.advanceBy(10_000);
    unwrap(await store.heartbeat());

    // Renewed from the moment of renewal, not stacked on the old expiry: the lease is
    // extended to a full TTL from now, which is what keeps an idle owner inside the window.
    expect(readLease(databasePath).expires_at_ms).toBe(time.nowMs() + 15_000);
    expect(time.nowMs()).toBeLessThan(readLease(databasePath).expires_at_ms);
    // And the store is still the working owner.
    expect(
      unwrap(await store.prepareIntent({ candidate: candidate('intent-after-heartbeat') }))
        .recordVersion,
    ).toBe(1);

    // Renewing an already-expired lease is refused rather than granted: reaching back for
    // a lease this process let lapse is exactly the takeover the fence exists to prevent.
    time.advanceBy(20_000);
    expect(code(await store.heartbeat())).toBe('E_LEDGER_OWNERSHIP_LOST');
  }, 30_000);

  test('a heartbeat on a handle that cannot renew fails instead of reporting success', async () => {
    const databasePath = newPath('heartbeat-misuse');
    const time = clock();
    const owner = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-misuse', time) }, BASE),
    );
    unwrap(await owner.runRecovery({ recoveredAt: BASE }));

    const descriptor = unwrap(await owner.describeMember());
    const member = unwrap(openMemberLedgerStore(descriptor, { nowMs: time.nowMs }));
    stores.push(member);

    // A member silently returning success would let a host believe it renewed a lease it
    // has no authority over.
    expect(code(await member.heartbeat())).not.toBe('OK');

    unwrap(await owner.close());
    const reader = unwrap(openLedgerStoreReadOnly({ databasePath }));
    stores.push(reader);
    expect(code(await reader.heartbeat())).not.toBe('OK');
  }, 30_000);

  test('a configured heartbeat cadence reaches long-sweep renewal', async () => {
    const databasePath = newPath('heartbeat-cadence');
    const time = clock();
    // A one-second heartbeat against a 5-second TTL: the default 5-second cadence would
    // let a long sweep outlive the lease.
    const store = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: ownership('owner-cadence', time, {
            ttlMs: 5_000,
            heartbeatIntervalMs: 1_000,
          }),
        },
        BASE,
      ),
    );
    stores.push(store);

    const before = readLease(databasePath);
    time.advanceBy(3_000);
    unwrap(await store.heartbeat());

    // Renewed to a full TTL from the moment of renewal, on the configured cadence, so a
    // sweep spanning more than one interval has its lease extended in time to survive it.
    expect(readLease(databasePath).expires_at_ms).toBe(time.nowMs() + 5_000);
    expect(readLease(databasePath).fencing_token).toBe(before.fencing_token);
  }, 30_000);

  test('a heartbeat after ownership is lost cannot renew, even if the clock rewinds', async () => {
    const databasePath = newPath('heartbeat-lost');
    const time = clock();
    const store = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-heartbeat-lost', time) }, BASE),
    );
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    // Let the lease lapse: renewal cannot succeed once it has expired.
    time.advanceBy(20_000);
    expect(code(await store.heartbeat())).toBe('E_LEDGER_OWNERSHIP_LOST');

    // The clock moving backwards must not make the lost lease renewable again. That first
    // failure latched ownershipLost; without the latch, a rewound clock would let the
    // stale token renew a lease the row would accept again.
    time.advanceBy(-20_000);
    expect(code(await store.heartbeat())).toBe('E_LEDGER_OWNERSHIP_LOST');
  }, 30_000);
});

describe('reacquisition after lease expiry', () => {
  test('reopening after expiry hands back a handle with the current token', async () => {
    const databasePath = newPath('reacquire-reopen');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-reacquire', time) }, BASE),
    );

    time.advanceBy(20_000);
    const second = openLedgerStore(
      { databasePath, ownership: ownership('owner-reacquire', time) },
      BASE,
    );

    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const reopened = second.value;
    stores.push(reopened);
    const token = readLease(databasePath).fencing_token;

    // The expired handle is closed before the new one is used, which is the order a
    // host actually performs when it replaces a lost lease.
    unwrap(await first.close());

    // The handle must inherit the token the database actually holds. Returning the
    // previous generation's token produced a store that opened "successfully" and then
    // refused every operation.
    expect(unwrap(await reopened.runRecovery({ recoveredAt: BASE })).recoveredIntentIds).toEqual(
      [],
    );
    expect(
      unwrap(await reopened.prepareIntent({ candidate: candidate('intent-reacquired') }))
        .recordVersion,
    ).toBe(1);
    expect(readLease(databasePath).fencing_token).toBe(token);
  }, 30_000);

  test('a stale handle stays fenced and cannot evict the new lease', async () => {
    const databasePath = newPath('reacquire-stale');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale', time) }, BASE),
    );
    unwrap(await first.runRecovery({ recoveredAt: BASE }));
    const stolen = readLease(databasePath).fencing_token;

    time.advanceBy(20_000);
    const second = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale', time) }, BASE),
    );
    stores.push(second);
    unwrap(await second.runRecovery({ recoveredAt: BASE }));
    const fresh = readLease(databasePath).fencing_token;
    expect(fresh).toBe(stolen + 1);

    // The previous generation must not write.
    expect(code(await first.prepareIntent({ candidate: candidate('intent-stale') }))).toBe(
      'E_LEDGER_OWNERSHIP_LOST',
    );

    // And its close must not release the lease the live handle depends on: the row keeps
    // its owner and token.
    unwrap(await first.close());
    const after = readLease(databasePath);
    expect(after.owner_id).toBe('owner-stale');
    expect(after.fencing_token).toBe(fresh);
    expect(
      code(await second.prepareIntent({ candidate: candidate('intent-after-stale-close') })),
    ).toBe('OK');
  }, 30_000);

  test('a stale close cannot evict the live entry a later handle joins', async () => {
    const databasePath = newPath('reacquire-stale-close');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale-close', time) }, BASE),
    );
    const second = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale-close', time) }, BASE),
    );
    stores.push(first, second);

    time.advanceBy(20_000);
    const third = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale-close', time) }, BASE),
    );
    stores.push(third);
    unwrap(await third.runRecovery({ recoveredAt: BASE }));
    const liveToken = readLease(databasePath).fencing_token;

    // Closing both handles from the finished generation must not evict the registry entry
    // the live handle owns.
    unwrap(await first.close());
    unwrap(await second.close());
    const afterStaleCloses = readLease(databasePath);
    expect(afterStaleCloses.owner_id).toBe('owner-stale-close');
    expect(afterStaleCloses.fencing_token).toBe(liveToken);

    // A later open must join that entry instead of starting a fresh one with the same
    // live token, and closing the pre-join handle must not release the lease they share.
    const fourth = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stale-close', time) }, BASE),
    );
    stores.push(fourth);
    unwrap(await fourth.runRecovery({ recoveredAt: BASE }));

    unwrap(await third.close());
    const afterThirdClose = readLease(databasePath);
    expect(afterThirdClose.owner_id).toBe('owner-stale-close');
    expect(afterThirdClose.fencing_token).toBe(liveToken);
    expect(
      code(await fourth.prepareIntent({ candidate: candidate('intent-after-stale-close') })),
    ).toBe('OK');

    // Only the last live close releases the lease.
    unwrap(await fourth.close());
    expect(readLease(databasePath).owner_id).toBeNull();
  }, 30_000);

  test('a lease lost to another process fences this one and cannot be renewed back', async () => {
    const databasePath = newPath('reacquire-takeover');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-victim', time) }, BASE),
    );
    stores.push(first);
    unwrap(await first.runRecovery({ recoveredAt: BASE }));

    // Same process key is not possible here: a different owner is a different process
    // from the fence's point of view.
    time.advanceBy(20_000);
    const intruder = new Database(databasePath);
    intruder
      .prepare(
        `UPDATE ledger_ownership
         SET owner_id = ?, process_key = ?, fencing_token = ?, expires_at_ms = ?
         WHERE id = 1`,
      )
      .run('owner-intruder', 'process-intruder', 4_000, time.nowMs() + 60_000);
    intruder.close();

    // Renewal must not silently take the lease back.
    expect(code(await first.heartbeat())).toBe('E_LEDGER_OWNERSHIP_LOST');
    expect(code(await first.prepareIntent({ candidate: candidate('intent-victim') }))).toBe(
      'E_LEDGER_OWNERSHIP_LOST',
    );
  }, 30_000);
});

describe('process-scoped defaults', () => {
  test('two default opens in one process share one lease and one token', async () => {
    const databasePath = newPath('default-owner');
    const time = clock();

    // No owner identifier: a fresh value per call would make the second open look like a
    // second owner and be refused.
    const first = unwrap(openLedgerStore({ databasePath, ownership: { nowMs: time.nowMs } }, BASE));
    const second = openLedgerStore({ databasePath, ownership: { nowMs: time.nowMs } }, BASE);
    stores.push(first);

    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const joined = second.value;
    stores.push(joined);
    const lease = readLease(databasePath);
    expect(lease.fencing_token).toBe(1);

    // Neither close releases, because the other still holds.
    unwrap(await first.close());
    expect(readLease(databasePath).owner_id).toBe(lease.owner_id);
  }, 30_000);

  test('a stepping clock cannot churn a joined open or bump the token', async () => {
    const databasePath = newPath('stepping-clock');
    const time = clock(1_000_000);
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-stepping', time) }, BASE),
    );
    stores.push(first);
    unwrap(await first.runRecovery({ recoveredAt: BASE }));
    // The first open at 1_000_000 takes token 1 with expiry 1_015_000.
    expect(readLease(databasePath).fencing_token).toBe(1);

    // An open used to sample the clock three times (bootstrap, joined-expiry,
    // acquisition). A clock stepping past the expiry between those reads made the
    // decisions disagree: the joined entry was replaced and the token bumped against a
    // lease the row still named as this process's live one. One sample per open makes
    // them agree by construction.
    let reads = 0;
    const stepping = (): number => {
      reads += 1;
      if (reads === 1) {
        return 1_010_000; // inside the live lease: bootstrap keeps it
      }
      if (reads === 2) {
        return 1_015_000; // at expiry: the old joined check failed here
      }
      return 1_020_000; // past expiry: the old acquisition reacquired here
    };
    const second = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: {
            ownerId: 'owner-stepping',
            ttlMs: 15_000,
            heartbeatIntervalMs: 5_000,
            nowMs: stepping,
          },
        },
        BASE,
      ),
    );
    stores.push(second);

    // Joining, not churning: the token the row held must still be the token it holds.
    expect(readLease(databasePath).fencing_token).toBe(1);

    // The joined handle shares the lease: closing it must not release, and the last
    // close must release.
    unwrap(await second.close());
    expect(readLease(databasePath).owner_id).toBe('owner-stepping');
    expect(readLease(databasePath).fencing_token).toBe(1);
    unwrap(await first.close());
    expect(readLease(databasePath).owner_id).toBeNull();
  }, 30_000);

  test('shared ownership holds until the last holder closes', async () => {
    const databasePath = newPath('default-owner-release');
    const time = clock();
    const first = unwrap(openLedgerStore({ databasePath, ownership: { nowMs: time.nowMs } }, BASE));
    const second = unwrap(
      openLedgerStore({ databasePath, ownership: { nowMs: time.nowMs } }, BASE),
    );
    stores.push(second);

    unwrap(await first.close());
    unwrap(await second.close());

    // Only the last close releases.
    const released = readLease(databasePath);
    expect(released.owner_id).toBeNull();
    expect(released.fencing_token).toBe(1);
  }, 30_000);

  test('the process key is not derived from a guessable timestamp', () => {
    const databasePath = newPath('process-key-entropy');
    const time = clock();
    const store = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-entropy', time) }, BASE),
    );
    stores.push(store);

    const processKey = readLease(databasePath).process_key ?? '';
    // The key must carry far more state than a millisecond timestamp plus a 32-bit value,
    // or two processes with the same owner id could collide on it.
    expect(processKey.length).toBeGreaterThan(32);
    expect(processKey).not.toMatch(/^process-\d+$/u);
  }, 30_000);
});

describe('database identity and joined-open cleanup', () => {
  test('an aliased path cannot produce an independent release', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'safepulse-alias-'));
    directories.push(directory);
    const databasePath = join(directory, 'ledger.db');
    const time = clock();

    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-alias', time) }, BASE),
    );
    unwrap(await first.runRecovery({ recoveredAt: BASE }));
    const alias = aliasFor(directory, databasePath);
    expect(alias).not.toBe(databasePath);

    // The same file through a different spelling. If the registry treats these as two
    // databases, each holds its own reference count, and closing one releases the lease
    // the other is still using.
    const second = openLedgerStore(
      { databasePath: alias, ownership: ownership('owner-alias', time) },
      BASE,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) {
      stores.push(first);
      return;
    }
    const aliased = second.value;
    stores.push(aliased);
    // Recovery is per store instance, so the joined handle has its own gate to clear
    // before it can mutate. That is the documented behaviour, not a leak in the fix.
    unwrap(await aliased.runRecovery({ recoveredAt: BASE }));
    unwrap(await first.close());
    const after = readLease(databasePath);
    expect(after.owner_id).toBe('owner-alias');
    expect(code(await aliased.prepareIntent({ candidate: candidate('intent-alias') }))).toBe('OK');
  }, 30_000);

  test('a joined open refused before bootstrap leaves the original owner usable', async () => {
    const databasePath = newPath('joined-open-refusal');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-joined', time) }, BASE),
    );
    stores.push(first);
    unwrap(await first.runRecovery({ recoveredAt: BASE }));
    const lease = readLease(databasePath);

    // A newer schema is refused before the journal switch, before the compatibility step, and
    // before bootstrap. The second open never reaches the lease, so this asserts that an
    // early refusal does not disturb a live owner - not the cleanup path.
    const marker = new Database(databasePath);
    marker
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(99, BASE);
    marker.close();

    const refused = openLedgerStore(
      { databasePath, ownership: ownership('owner-joined', time) },
      BASE,
    );
    expect(refused.ok ? 'OK' : refused.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');

    expect(readLease(databasePath).fencing_token).toBe(lease.fencing_token);
    expect(readLease(databasePath).expires_at_ms).toBe(lease.expires_at_ms);
    expect(
      code(await first.prepareIntent({ candidate: candidate('intent-after-join-fail') })),
    ).toBe('OK');
  }, 30_000);

  test('a newly-acquired open that fails after bootstrap releases the lease it took', async () => {
    const databasePath = newPath('acquired-open-failure');
    const time = clock();

    // A version-3 database: the ownership table does not exist yet, so bootstrap creates it
    // and acquires the lease. Migrations 4 and 5 are still pending, which is what makes this
    // a genuine post-bootstrap failure rather than a refusal that never reached the lease.
    createLegacyDatabase(databasePath, 3);
    const blocking = new Database(databasePath);
    blocking.exec(
      `CREATE TRIGGER block_migration_four BEFORE INSERT ON schema_migrations
       WHEN NEW.version = 4
       BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END`,
    );
    blocking.close();

    const failed = openLedgerStore(
      { databasePath, ownership: ownership('owner-acquired', time) },
      BASE,
    );

    // The point of the fixture: bootstrap succeeded, so the failure happens in the region
    // where cleanup matters.
    expect(failed.ok).toBe(false);
    expect(readLease(databasePath).owner_id).toBeNull();
    expect(readLease(databasePath).fencing_token).toBe(1);

    // With the cause removed the database opens, and the token advances rather than being
    // reused, so the abandoned acquisition left no free token behind.
    const cleared = new Database(databasePath);
    cleared.exec('DROP TRIGGER block_migration_four');
    cleared.close();

    const recovered = openLedgerStore(
      { databasePath, ownership: ownership('owner-acquired-two', time) },
      BASE,
    );
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      stores.push(recovered.value);
      expect(readLease(databasePath).fencing_token).toBe(2);
      // Recovery is gated per store instance, so the reopened handle sweeps before writing.
      unwrap(await recovered.value.runRecovery({ recoveredAt: BASE }));
      expect(
        unwrap(
          await recovered.value.prepareIntent({ candidate: candidate('intent-after-cleanup') }),
        ).recordVersion,
      ).toBe(1);
    }
  }, 60_000);

  test('a read-only store keeps working while a writable owner runs', async () => {
    const databasePath = newPath('readonly-holder');
    const time = clock();
    const owner = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-ro-holder', time) }, BASE),
    );
    stores.push(owner);
    unwrap(await owner.runRecovery({ recoveredAt: BASE }));
    unwrap(await owner.prepareIntent({ candidate: candidate('intent-ro-holder') }));

    const reader = unwrap(openLedgerStoreReadOnly({ databasePath }));
    stores.push(reader);
    expect(unwrap(await reader.getIntent({ intentId: 'intent-ro-holder' })).record.state).toBe(
      'INTENT_PREPARED',
    );

    // Reads never disturb the lease.
    expect(readLease(databasePath).fencing_token).toBe(1);
    expect(existsSync(databasePath)).toBe(true);
  }, 30_000);
});

/**
 * Coherence between a renewal and the process-local registry.
 *
 * A recovery or retention sweep renews the lease inside its own transaction. The registry
 * only learns the new expiry once that transaction commits, so for a window the row and the
 * local bookkeeping disagree - and the row is right.
 *
 * Everything here was found by driving a sweep through its renewal deadline with an injected
 * clock and then opening a second handle. Reading the code did not reveal it; both versions
 * look reasonable in isolation.
 */
describe('renewal during a long sweep', () => {
  /** Advances the clock on every read, so a sweep crosses its renewal deadline. */
  function sweepingClock(
    start: number,
    stepMs: number,
  ): {
    nowMs: () => number;
    advanceBy: (ms: number) => void;
    setAdvancing: (advancing: boolean) => void;
  } {
    let current = start;
    let advancing = false;
    return {
      nowMs: () => {
        if (advancing) {
          current += stepMs;
        }
        return current;
      },
      advanceBy: (ms: number) => {
        current += ms;
      },
      setAdvancing: (value: boolean) => {
        advancing = value;
      },
    };
  }

  async function seedSweep(databasePath: string, time: ReturnType<typeof sweepingClock>) {
    const store = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: {
            ownerId: 'owner-sweep',
            ttlMs: 15_000,
            heartbeatIntervalMs: 5_000,
            nowMs: time.nowMs,
          },
        },
        BASE,
      ),
    );
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));
    for (const index of [1, 2, 3]) {
      unwrap(
        await store.prepareIntent({
          candidate: candidate(
            `intent-sweep-000${String(index)}`,
            `github:acme/widgets:sweep${String(index)}`,
          ),
        }),
      );
    }
    return store;
  }

  test('a sweep renewal keeps this process the owner for later opens', async () => {
    const databasePath = newPath('sweep-coherence');
    const time = sweepingClock(1_000_000, 2_000);
    const store = await seedSweep(databasePath, time);
    const before = readLease(databasePath);

    time.setAdvancing(true);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));
    time.setAdvancing(false);
    const afterSweep = readLease(databasePath);

    // The sweep renewed the lease, so the row expiry moved past the original one.
    expect(afterSweep.expires_at_ms).toBeGreaterThan(before.expires_at_ms);
    expect(afterSweep.fencing_token).toBe(before.fencing_token);

    // Past the original expiry, still inside the renewed one. This is the window where the
    // registry's stale value used to decide the lease looked expired.
    time.advanceBy(4_000);
    const second = openLedgerStore(
      {
        databasePath,
        ownership: {
          ownerId: 'owner-sweep',
          ttlMs: 15_000,
          heartbeatIntervalMs: 5_000,
          nowMs: time.nowMs,
        },
      },
      BASE,
    );

    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    stores.push(second.value);

    // Joining, not reacquiring: the token must not move.
    expect(readLease(databasePath).fencing_token).toBe(before.fencing_token);

    // And closing the second handle must not release a lease the first still needs. This is
    // the failure the probe found: the first handle was fenced after an unrelated close.
    unwrap(await second.value.close());
    expect(readLease(databasePath).owner_id).toBe('owner-sweep');
    expect(
      unwrap(
        await store.prepareIntent({
          candidate: candidate('intent-sweep-after', 'github:acme/widgets:sweep-after'),
        }),
      ).recordVersion,
    ).toBe(1);
  }, 60_000);

  test('a rolled-back sweep fails closed and leaves the row to its new owner', async () => {
    const databasePath = newPath('sweep-rollback');
    const time = sweepingClock(1_000_000, 2_000);
    const store = await seedSweep(databasePath, time);
    const before = readLease(databasePath);

    // A second process takes the lease while this one is mid-sweep, so the sweep's renewal
    // succeeds at the row and then fails the pre-commit fence, rolling the whole transaction
    // back - including the renewal.
    const intruder = new Database(databasePath);
    intruder
      .prepare(
        `UPDATE ledger_ownership
         SET owner_id = ?, process_key = ?, fencing_token = ?, expires_at_ms = ?
         WHERE id = 1`,
      )
      .run('owner-intruder', 'process-intruder', 9_000, time.nowMs() + 600_000);
    intruder.close();

    const swept = await store.runRecovery({ recoveredAt: BASE });
    expect(swept.ok).toBe(false);

    // This process has lost the lease, so it must say so rather than retry a token it no
    // longer holds.
    //
    // What this test does *not* establish on its own is that the rolled-back renewal was
    // never published to the process registry: the row belongs to another owner either way,
    // so the failure looks the same. That property belongs to the commit boundary and is
    // pinned directly in `src/transaction.test.ts`, where publishing a rolled-back write is
    // observable. Claiming it here would be an assertion that passes for the wrong reason.
    expect(code(await store.heartbeat())).toBe('E_LEDGER_OWNERSHIP_LOST');
    const after = readLease(databasePath);
    expect(after.owner_id).toBe('owner-intruder');
    expect(after.fencing_token).toBe(9_000);
    expect(after.expires_at_ms).toBeGreaterThan(before.expires_at_ms);
  }, 60_000);

  test('a committed sweep renewal is publishable by the following heartbeat', async () => {
    const databasePath = newPath('sweep-then-heartbeat');
    const time = sweepingClock(1_000_000, 2_000);
    const store = await seedSweep(databasePath, time);

    time.setAdvancing(true);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));
    time.setAdvancing(false);

    // The renewal is durable, so an ordinary heartbeat must renew from it rather than fail.
    expect(code(await store.heartbeat())).toBe('OK');
    expect(readLease(databasePath).owner_id).toBe('owner-sweep');
  }, 60_000);
});

describe('clock faults are bounded', () => {
  /** A clock that can be made to throw on demand; a store holds one reference for its whole life. */
  function faultableClock(start = 1_000_000): {
    nowMs: () => number;
    setFault: (fault: boolean) => void;
  } {
    let fault = false;
    const current = start;
    return {
      nowMs: (): number => {
        if (fault) {
          throw new Error('clock fault');
        }
        return current;
      },
      setFault: (value: boolean): void => {
        fault = value;
      },
    };
  }

  test('a heartbeat with a faulting clock returns a bounded failure and does not latch ownership', async () => {
    const databasePath = newPath('clock-heartbeat');
    const time = faultableClock();
    const store = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: {
            ownerId: 'owner-clock',
            ttlMs: 15_000,
            heartbeatIntervalMs: 5_000,
            nowMs: time.nowMs,
          },
        },
        BASE,
      ),
    );
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    time.setFault(true);
    const heartbeat = await store.heartbeat();
    expect(heartbeat.ok).toBe(false);
    if (!heartbeat.ok) {
      expect(heartbeat.error.code).toBe('E_LEDGER_IO');
      expect(heartbeat.error.details['reason']).toBe('CLOCK_FAILURE');
    }

    // A clock fault proves nothing about ownership: it fences this renewal only.
    // A healthy clock can still renew a live lease.
    time.setFault(false);
    expect(code(await store.heartbeat())).toBe('OK');
    expect(readLease(databasePath).owner_id).toBe('owner-clock');
  }, 30_000);

  test('a write with a faulting clock is refused bounded and leaves the store usable', async () => {
    const databasePath = newPath('clock-transaction');
    const time = faultableClock();
    const store = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: {
            ownerId: 'owner-clock-tx',
            ttlMs: 15_000,
            heartbeatIntervalMs: 5_000,
            nowMs: time.nowMs,
          },
        },
        BASE,
      ),
    );
    stores.push(store);
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    time.setFault(true);
    const refused = await store.prepareIntent({ candidate: candidate('intent-clock-fault') });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('E_LEDGER_IO');
      expect(refused.error.details['reason']).toBe('CLOCK_FAILURE');
    }
    expect(code(await store.getIntent({ intentId: 'intent-clock-fault' }))).toBe(
      'E_LEDGER_NOT_FOUND',
    );

    // The fault fenced this operation without latching ownership loss: with a
    // healthy clock the same store writes again.
    time.setFault(false);
    expect(
      unwrap(await store.prepareIntent({ candidate: candidate('intent-clock-ok') })).recordVersion,
    ).toBe(1);
  }, 30_000);

  test('an open with a faulting clock returns a bounded failure', () => {
    const databasePath = newPath('clock-open');
    const time = faultableClock();
    time.setFault(true);
    const opened = openLedgerStore(
      {
        databasePath,
        ownership: {
          ownerId: 'owner-clock-open',
          ttlMs: 15_000,
          heartbeatIntervalMs: 5_000,
          nowMs: time.nowMs,
        },
      },
      BASE,
    );
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.error.code).toBe('E_LEDGER_IO');
      expect(opened.error.details['reason']).toBe('CLOCK_FAILURE');
    }
  }, 30_000);

  test('a member open with a faulting clock returns a bounded failure', async () => {
    const databasePath = newPath('clock-member');
    const time = clock();
    const owner = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-clock-member', time) }, BASE),
    );
    stores.push(owner);
    unwrap(await owner.runRecovery({ recoveredAt: BASE }));
    const descriptor = unwrap(await owner.describeMember());

    const faulting = faultableClock();
    faulting.setFault(true);
    const member = openMemberLedgerStore(descriptor, { nowMs: faulting.nowMs });
    expect(member.ok).toBe(false);
    if (!member.ok) {
      expect(member.error.code).toBe('E_LEDGER_IO');
      expect(member.error.details['reason']).toBe('CLOCK_FAILURE');
    }
  }, 30_000);

  /**
   * A clock that starts counting once armed and faults after `faultAfter` reads.
   * Inside a sweep transaction the start fence is the first clock read, so
   * arming with `faultAfter` 1 leaves the fence healthy and faults the very next
   * read: the sweep's renewal deadline.
   */
  function armedClock(faultAfter: number): {
    nowMs: () => number;
    arm: () => void;
  } {
    let armed = false;
    let calls = 0;
    return {
      nowMs: (): number => {
        if (armed) {
          calls += 1;
          if (calls > faultAfter) {
            throw new Error('clock fault');
          }
        }
        return 1_000_000;
      },
      arm: (): void => {
        armed = true;
        calls = 0;
      },
    };
  }

  test('a faulting clock on the recovery renewal deadline is bounded', async () => {
    const databasePath = newPath('clock-recovery-deadline');
    const time = armedClock(1);
    const store = unwrap(
      openLedgerStore(
        {
          databasePath,
          ownership: {
            ownerId: 'owner-clock-recovery',
            ttlMs: 15_000,
            heartbeatIntervalMs: 5_000,
            nowMs: time.nowMs,
          },
        },
        BASE,
      ),
    );
    stores.push(store);
    // A healthy recovery first establishes the recovery gate.
    unwrap(await store.runRecovery({ recoveredAt: BASE }));

    // Arm the fault, then recover again: the start fence reads the clock once
    // (healthy), then the sweep's renewal-deadline read faults. The fault must
    // surface as a bounded CLOCK_FAILURE, not a generic IO error.
    time.arm();
    const recovered = await store.runRecovery({ recoveredAt: BASE });
    expect(recovered.ok).toBe(false);
    if (!recovered.ok) {
      expect(recovered.error.code).toBe('E_LEDGER_IO');
      expect(recovered.error.details['reason']).toBe('CLOCK_FAILURE');
    }
  }, 30_000);
});
