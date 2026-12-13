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

  test('a failed joined open leaves the original owner usable', async () => {
    const databasePath = newPath('joined-open-failure');
    const time = clock();
    const first = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-joined', time) }, BASE),
    );
    stores.push(first);
    unwrap(await first.runRecovery({ recoveredAt: BASE }));
    const lease = readLease(databasePath);

    // Force the second open to fail after bootstrap: an unsupported schema recorded by a
    // newer build stops the open between bootstrap and acquisition.
    const marker = new Database(databasePath);
    marker
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(99, BASE);
    marker.close();

    const failed = openLedgerStore(
      { databasePath, ownership: ownership('owner-joined', time) },
      BASE,
    );
    expect(failed.ok).toBe(false);
    expect(failed.ok ? 'OK' : failed.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');

    // The second open joined a lease the first handle still owns. Cleanup that releases
    // the bootstrap lease would evict the live owner.
    expect(readLease(databasePath).fencing_token).toBe(lease.fencing_token);
    expect(readLease(databasePath).expires_at_ms).toBe(lease.expires_at_ms);
    expect(
      code(await first.prepareIntent({ candidate: candidate('intent-after-join-fail') })),
    ).toBe('OK');
  }, 30_000);

  test('a failed newly-acquired open does release the lease it took', async () => {
    const databasePath = newPath('acquired-open-failure');
    const time = clock();
    const released = unwrap(
      openLedgerStore({ databasePath, ownership: ownership('owner-acquired', time) }, BASE),
    );
    unwrap(await released.close());
    const before = readLease(databasePath);

    // Stop the next open between bootstrap and acquisition: an unknown recorded version is
    // exactly that kind of failure.
    const marker = new Database(databasePath);
    marker
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(99, BASE);
    marker.close();

    // A different owner, so this open is a *new acquisition* rather than a join. The
    // contrast with the joined case is the point: there, cleanup must leave the live
    // owner's lease alone; here, the lease this open took must not be left dangling, or the
    // database becomes unopenable until the lease expires.
    const failed = openLedgerStore(
      { databasePath, ownership: ownership('owner-acquired-two', time) },
      BASE,
    );
    expect(failed.ok).toBe(false);
    expect(failed.ok ? 'OK' : failed.error.code).toBe('E_LEDGER_UNSUPPORTED_SCHEMA');
    expect(readLease(databasePath).owner_id).toBeNull();
    expect(readLease(databasePath).fencing_token).toBe(before.fencing_token);

    // And the database is openable again once the cause is gone.
    const cleared = new Database(databasePath);
    cleared.prepare('DELETE FROM schema_migrations WHERE version = ?').run(99);
    cleared.close();

    const recovered = openLedgerStore(
      { databasePath, ownership: ownership('owner-acquired-three', time) },
      BASE,
    );
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      stores.push(recovered.value);
      // Releasing then reacquiring advances the token rather than reusing it.
      expect(readLease(databasePath).fencing_token).toBe(before.fencing_token + 1);
    }
  }, 30_000);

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
