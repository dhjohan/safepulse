/**
 * Purity guard for the fingerprint root export.
 *
 * `AGENTS.md` states that the root export of this package must not use Node
 * built-ins, filesystem, process, clock, randomness, network, console, or
 * environment access, and that `@safepulse/fingerprint/node` is the only isolated
 * Node adapter. That rule was previously enforced only by review.
 *
 * `node-digest.ts` legitimately imports `node:crypto`, so this walk starts at
 * `index.ts` instead of scanning the directory: the invariant is about what the
 * root export *reaches*, not about which files exist beside it.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const rootEntry = join(sourceDirectory, 'index.ts');

/** Files that must never be reachable from the pure root export. */
const FORBIDDEN_MODULES = ['node-digest.ts'];

const FORBIDDEN_SPECIFIERS = [
  '@safepulse/ledger',
  '@safepulse/daemon',
  '@safepulse/core',
  '@safepulse/fingerprint/node',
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

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  return resolve(dirname(fromFile), specifier).replace(/\.js$/u, '.ts');
}

/** Removes comments before scanning, so prose cannot fail a behaviour rule. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}

const IMPORT_SPECIFIER = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/gu;

function importSpecifiers(text: string): readonly string[] {
  return [...text.matchAll(IMPORT_SPECIFIER)]
    .map((match) => match[1])
    .filter((specifier): specifier is string => specifier !== undefined);
}

interface GraphScan {
  readonly files: readonly string[];
  readonly problems: readonly string[];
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

    if (FORBIDDEN_MODULES.includes(label)) {
      problems.push(`${label} is reachable from the pure root export`);
    }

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

describe('fingerprint root purity', () => {
  test('the import scanner recognizes side-effect, dynamic, and re-export imports', () => {
    expect(importSpecifiers("import 'node:fs';")).toEqual(['node:fs']);
    expect(importSpecifiers("await import('node:crypto')")).toEqual(['node:crypto']);
    expect(importSpecifiers(stripComments("// import 'node:fs'\nconst value = 1;"))).toEqual([]);
    expect(importSpecifiers(stripComments("import /* builtin */ 'node:fs';"))).toEqual(['node:fs']);
    expect(importSpecifiers("export { value } from '@safepulse/ledger';")).toEqual([
      '@safepulse/ledger',
    ]);
  });

  test('the root import graph reaches no Node built-in or host package', () => {
    const { problems } = scanRootGraph();
    expect(problems, problems.join('; ')).toEqual([]);
  });

  test('the Node digest adapter stays outside the root graph', () => {
    const relative = scanRootGraph().files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative).not.toContain('node-digest.ts');
  });

  test('the root import graph is non-trivial', () => {
    const relative = scanRootGraph().files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative).toContain('index.ts');
    expect(relative).toContain('redaction.ts');
    expect(relative).toContain('classification.ts');
  });
});
