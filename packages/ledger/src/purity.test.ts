/**
 * Purity guard for the ledger root export.
 *
 * The invariant is about the *root export*, not about every file in `src`: the
 * SQLite adapter lives in `src/node/` and legitimately imports Node. So this
 * test walks the import graph starting at `src/index.ts` and fails if that graph
 * ever reaches a Node built-in, the SQLite driver, or the adapter modules.
 *
 * A file-by-file scan would have to name an allowlist, and an allowlist is
 * exactly what a later change could quietly widen.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const rootEntry = join(sourceDirectory, 'index.ts');

const FORBIDDEN_SPECIFIERS = [
  'better-sqlite3',
  '@safepulse/daemon',
  '@safepulse/fingerprint',
  '@safepulse/core',
];
const FORBIDDEN_SOURCE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bprocess\b/u, 'process access'],
  [/\bglobalThis\.(?:process|fetch|crypto|Buffer)\b/u, 'global host access'],
  [/\bDate\.now\b/u, 'clock read'],
  [/\bnew Date\(/u, 'clock read'],
  [/\bMath\.random\b/u, 'randomness'],
  [/\bcrypto\.(?:randomUUID|getRandomValues)\b/u, 'randomness'],
  [/\bfetch\(/u, 'network access'],
  [/\bset(?:Timeout|Interval)\b/u, 'timer'],
  [/\bconsole\./u, 'console output'],
  [/\bBuffer\./u, 'Node Buffer'],
  [/\brequire\(/u, 'CommonJS require'],
];

interface GraphScan {
  readonly files: readonly string[];
  readonly problems: readonly string[];
}

/**
 * Removes comments before scanning for forbidden behaviour.
 *
 * Without this the guard is unusable: prose such as "this process" fails a rule about
 * `process` access. The same fix was applied to the schema and fingerprint guards and
 * never brought back here.
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}

const IMPORT_SPECIFIER = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/gu;

function importSpecifiers(text: string): readonly string[] {
  return [...text.matchAll(IMPORT_SPECIFIER)]
    .map((match) => match[1])
    .filter((specifier): specifier is string => specifier !== undefined);
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  // Compiled ESM specifiers end in `.js`; the source file is `.ts`.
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

    for (const specifier of importSpecifiers(stripComments(text))) {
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

describe('ledger root purity', () => {
  test('the import scanner recognizes side-effect, dynamic, and re-export imports', () => {
    expect(importSpecifiers("import 'node:fs';")).toEqual(['node:fs']);
    expect(importSpecifiers("await import('node:crypto')")).toEqual(['node:crypto']);
    expect(importSpecifiers(stripComments("// import 'node:fs'\nconst value = 1;"))).toEqual([]);
    expect(importSpecifiers(stripComments("import /* builtin */ 'node:fs';"))).toEqual(['node:fs']);
    expect(importSpecifiers("export { value } from '@safepulse/core';")).toEqual([
      '@safepulse/core',
    ]);
  });

  test('the root import graph reaches no Node built-in or SQLite driver', () => {
    const { problems } = scanRootGraph();
    expect(problems, problems.join('; ')).toEqual([]);
  });

  test('the root import graph does not reach the node adapter', () => {
    const { files } = scanRootGraph();
    const relative = files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative.filter((file) => file.includes('node'))).toEqual([]);
  });

  test('the root import graph is non-trivial', () => {
    const { files } = scanRootGraph();
    const relative = files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative).toContain('index.ts');
    expect(relative).toContain('ports.ts');
    expect(relative).toContain('errors.ts');
    expect(relative).toContain('dispatch-protocol.ts');
  });

  test('the adapter is reachable only from its own entrypoint', () => {
    const adapterEntry = join(sourceDirectory, 'node-store.ts');
    const text = readFileSync(adapterEntry, 'utf8');
    // The adapter entry is allowed to exist; it must simply stay outside the
    // root graph, which the previous test asserts.
    expect(text).toContain('./node/sqlite-store.js');
  });
});
