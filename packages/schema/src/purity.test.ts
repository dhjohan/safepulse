/**
 * Purity guard for the schema root export.
 *
 * `AGENTS.md` forbids Node I/O, time, randomness, network, process, filesystem,
 * and environment access in `packages/schema/src` production source. That rule was
 * previously enforced only by review. The ledger package already proved the guard
 * is cheap, so it is duplicated here rather than assumed.
 *
 * The walk starts at `index.ts` and follows relative imports, so it checks what is
 * actually reachable from the published entrypoint instead of every file in the
 * directory. Test files are outside the graph because the root never imports them.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const rootEntry = join(sourceDirectory, 'index.ts');

/** Packages that inherently touch the host; the schema may never import them. */
const FORBIDDEN_SPECIFIERS = [
  '@safepulse/ledger',
  '@safepulse/fingerprint',
  '@safepulse/core',
  '@safepulse/daemon',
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

/**
 * Removes comments before scanning for forbidden behaviour.
 *
 * Without this the guard is unusable: prose such as "can depend on it from any
 * process" would fail the build. Only full-line `//` comments and block comments
 * are removed, so a `https://` string literal is left intact.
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

describe('schema root purity', () => {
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

  test('the root import graph is non-trivial', () => {
    const relative = scanRootGraph().files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative).toContain('index.ts');
    expect(relative).toContain('transitions.ts');
    expect(relative).toContain('records.ts');
  });

  test('the root import graph stays inside the package', () => {
    const relative = scanRootGraph().files.map((file) => file.slice(sourceDirectory.length + 1));
    expect(relative.filter((file) => file.startsWith('..'))).toEqual([]);
  });
});
