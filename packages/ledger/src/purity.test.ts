/**
 * Purity guard for the ledger root export.
 *
 * The ledger contract is pure by design: it describes storage semantics without
 * touching storage. The SQLite engine and filesystem live behind a separate
 * entrypoint, so a Node import here would silently move a trust boundary.
 *
 * This test reads the production sources and fails on any Node capability.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));

function productionSourceFiles(): readonly string[] {
  return readdirSync(sourceDirectory)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map((file) => join(sourceDirectory, file));
}

describe('ledger root purity', () => {
  test('production sources import no Node built-in', () => {
    for (const file of productionSourceFiles()) {
      const text = readFileSync(file, 'utf8');
      expect(text, `${file} must not import a Node built-in`).not.toMatch(/from\s+['"]node:/);
      expect(text, `${file} must not use require`).not.toMatch(/\brequire\(/);
    }
  });

  test('production sources use no filesystem, process, clock, or randomness', () => {
    for (const file of productionSourceFiles()) {
      const text = readFileSync(file, 'utf8');
      for (const forbidden of [
        /\bprocess\./,
        /\bDate\.now\b/,
        /new Date\(/,
        /\bMath\.random\b/,
        /\bcrypto\./,
        /\bfetch\(/,
      ]) {
        expect(text, `${file} must not use ${String(forbidden)}`).not.toMatch(forbidden);
      }
    }
  });

  test('the guard actually sees the production files', () => {
    const files = productionSourceFiles().map((file) => file.split(/[\\/]/).pop());
    expect(files).toContain('index.ts');
    expect(files).toContain('ports.ts');
    expect(files).not.toContain('ports.test.ts');
  });
});
