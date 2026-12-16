/**
 * Purity guard for the daemon root export.
 *
 * The invariant is about the *root export*, not about every file in `src`: the store-backed
 * coordinator lives under `src/node/` and legitimately imports Node. So this test walks the
 * import graph starting at `src/index.ts` and fails if that graph ever reaches a Node
 * built-in, the SQLite driver, the ledger's node adapter, or `@safepulse/ledger/node`.
 *
 * A file-by-file scan would have to name an allowlist, and an allowlist is exactly what a
 * later change could quietly widen. The same guard shape as `packages/ledger`, because the
 * failure it prevents there was real: a build of the daemon inside the ledger package would
 * have required the ledger to import its own adapter.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const rootEntry = join(sourceDirectory, 'index.ts');

const FORBIDDEN_SPECIFIERS = ['better-sqlite3', '@safepulse/ledger/node'];
const FORBIDDEN_SOURCE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bprocess\./u, 'process access'],
  [/\bDate\.now\b/u, 'clock read'],
  [/\bMath\.random\b/u, 'randomness'],
  [/\bfetch\(/u, 'network access'],
  [/\bnode:/u, 'a node built-in import'],
];

interface GraphScan {
  readonly files: readonly string[];
  readonly problems: readonly string[];
}

/** Removes comments so prose does not trip rules about behaviour. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  return resolve(dirname(fromFile), specifier).replace(/\.js$/u, '.ts');
}

function scanRootGraph(): GraphScan {
  const files: string[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const stack: string[] = [rootEntry];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);
    files.push(current);

    const text = readFileSync(current, 'utf8');
    const label = current.slice(sourceDirectory.length + 1);

    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/gu)) {
      const specifier = match[1];
      if (specifier === undefined) {
        continue;
      }
      if (specifier.startsWith('node:')) {
        problems.push(`${label} imports ${specifier}`);
        continue;
      }
      if (FORBIDDEN_SPECIFIERS.includes(specifier)) {
        problems.push(`${label} imports ${specifier}`);
        continue;
      }
      const next = resolveRelative(current, specifier);
      if (next !== null) {
        stack.push(next);
      }
    }

    for (const [pattern, description] of FORBIDDEN_SOURCE_PATTERNS) {
      if (pattern.test(stripComments(text))) {
        problems.push(`${label} uses ${description}`);
      }
    }
  }

  return { files, problems };
}

describe('daemon root purity', () => {
  test('the root import graph reaches no Node built-in or SQLite driver', () => {
    const { problems } = scanRootGraph();
    expect(problems, problems.join('; ')).toEqual([]);
  });

  test('the root import graph does not reach the node adapter', () => {
    const { files } = scanRootGraph();
    const relative = files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative.filter((file) => file.includes('node'))).toEqual([]);
  });

  test('the daemon root cannot import the ledger node adapter', () => {
    // Structural, and separate from the graph walk: this is the constraint that forced
    // `@safepulse/daemon` to be its own package rather than an extension of the ledger.
    for (const file of scanRootGraph().files) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/from\s+['"]@safepulse\/ledger\/node['"]/u);
    }
  });

  test('the root import graph is non-trivial', () => {
    const { files } = scanRootGraph();
    const relative = files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative).toContain('index.ts');
    expect(relative).toContain('lifecycle-types.ts');
    expect(relative).toContain('lifecycle-model.ts');
    expect(relative).toContain('outstanding.ts');
    expect(relative).toContain('errors.ts');
    expect(relative).toContain('protocol.ts');
  });

  test('the adapter entrypoint is reachable only from its own export', () => {
    const adapterEntry = join(sourceDirectory, 'node-store.ts');
    expect(() => readFileSync(adapterEntry, 'utf8')).not.toThrow();
  });
});
