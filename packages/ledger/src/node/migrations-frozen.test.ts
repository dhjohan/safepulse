/**
 * Shipped migrations are frozen.
 *
 * A migration that has been merged is a historical fact, not a draft. Editing one in
 * place makes a single version number describe two different shapes, which silently
 * removes the one thing an older build relies on: the ability to tell whether it
 * understands a database. That defect was shipped once already, and it was only found by
 * building the previous commit and opening a database with it.
 *
 * This test exists so the next occurrence is a red test rather than a review miss. The
 * digests below are of the **merged** definitions. Updating one is a deliberate act that
 * requires a new migration version instead, which is exactly the friction intended.
 */

import { createHash } from 'node:crypto';

import { describe, expect, test } from 'vitest';

import { LEDGER_MIGRATIONS, SUPPORTED_SCHEMA_VERSION } from './migrations.js';

/**
 * SHA-256 of each frozen migration's statements, in order.
 *
 * Statements are joined with a NUL separator so that moving text between statements
 * changes the digest rather than cancelling out.
 */
const FROZEN = new Map<number, string>([
  [1, 'a9e5dec4fecceabeebec76f3ecbe9eb76aa1c7fa713d40bfbf03cab5b40c514d'],
  [2, '5c0ca08ff560d642141f2f546a5cced49598f3953c361cf09f22b80cf6ec84c1'],
  [3, '166b60b3947d8c345428f198e9fad95d18715fa6d18d0047c22c093edd0ac8b7'],
  [4, '9cc08d8c8eb4975115e9d139d75fb39764195545351f9fa143fd16d01bc9b36c'],
]);

/**
 * The highest frozen version.
 *
 * Versions above this are free to change from their first merge until the next one, so
 * the freeze list is extended when a migration has actually shipped.
 */
const HIGHEST_FROZEN = 4;

function digestOf(version: number): string {
  const migration = LEDGER_MIGRATIONS.find((entry) => entry.version === version);
  expect(migration, `migration ${String(version)} is missing`).toBeDefined();
  const hash = createHash('sha256');
  for (const statement of migration?.statements ?? []) {
    hash.update(statement.replace(/\s+/gu, ' ').trim());
    hash.update('\u0000');
  }
  if (migration?.apply !== undefined) {
    hash.update('has-apply');
  }
  return hash.digest('hex');
}

describe('frozen migrations', () => {
  test('every shipped migration still matches its merged definition', () => {
    for (const [version, expected] of FROZEN) {
      expect(digestOf(version), `migration ${String(version)} was edited in place`).toBe(expected);
    }
  });

  test('process identity is not part of the version-4 shape', () => {
    const v4 = LEDGER_MIGRATIONS.find((entry) => entry.version === 4);
    const statements = (v4?.statements ?? []).join('\n');

    // The regression that motivated version 5. Asserted on the text rather than only on
    // the digest so the failure says what went wrong.
    expect(statements).not.toContain('process_key');
    expect(v4?.apply).toBeUndefined();
  });

  test('the schema version follows the newest migration', () => {
    expect(SUPPORTED_SCHEMA_VERSION).toBe(LEDGER_MIGRATIONS.length);
    expect(SUPPORTED_SCHEMA_VERSION).toBeGreaterThan(HIGHEST_FROZEN);
  });

  test('migration versions are contiguous and unique', () => {
    const versions = LEDGER_MIGRATIONS.map((entry) => entry.version);
    expect(versions).toEqual(Array.from({ length: versions.length }, (_, index) => index + 1));
  });
});
