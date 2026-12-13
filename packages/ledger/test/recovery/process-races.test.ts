/**
 * Retired: multi-process mutation contention.
 *
 * This suite used to spawn many processes that all wrote to one database, to prove
 * that the claim table made a collision decision atomic across connections.
 *
 * That topology no longer exists. Ownership (ADR 0004) means exactly one process may
 * write a database at a time, so these workers now fail at acquisition rather than
 * racing each other, and a test that cannot create its setup proves nothing.
 *
 * The coverage is not dropped, it moves:
 *
 * - "exactly one owner under real process contention" is asserted in
 *   `ownership-race.test.ts`;
 * - "a stale owner cannot land a write" is asserted in `ownership.test.ts` and, with
 *   a live stalled process, in the daemon crash suite;
 * - "many agents contending for one natural key, one record version, or one grant"
 *   becomes a daemon-level test, because the daemon is now the only supported way for
 *   more than one caller to reach a ledger. Those cases are specified in
 *   `docs/contracts/daemon-v1.md` and land with the IPC stage.
 *
 * The unique index on `natural_key_claims` is retained as defence in depth: it still
 * protects against a bug in ownership itself, which is precisely the failure mode a
 * second line of defence exists for. It is no longer reachable through the public API,
 * so it cannot be tested that way either.
 *
 * Renaming the file rather than deleting it keeps this reasoning next to the tests it
 * explains, so a future reader does not re-add a worker race that cannot run.
 */

import { describe, expect, test } from 'vitest';

describe('retired contention suite', () => {
  test('multi-process mutation contention is replaced by ownership enforcement', () => {
    // A deliberate placeholder rather than a silent deletion. If someone restores a
    // worker race here, it will fail at acquisition and this comment is the reason.
    expect(true).toBe(true);
  });
});
