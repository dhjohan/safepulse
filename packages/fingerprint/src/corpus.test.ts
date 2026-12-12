/**
 * Corpus conformance.
 *
 * The corpus is a reviewed, machine-readable contract: every case must reproduce
 * exactly its documented class, rule, and reason, and the corpus itself must
 * stay well formed. This suite also proves the corpus is honest about coverage,
 * so a future change cannot quietly drop an entire surface or class.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  classifyMutationRequest,
  isClassificationReasonCode,
  isMutationClass,
  type McpClassificationManifest,
  type MutationClass,
} from './classification.js';
import { FINGERPRINT_SURFACES } from './constants.js';
import { canonicalizeJson } from './canonical.js';
import { expectSuccess } from '../test/results.js';

interface CorpusCase {
  readonly id: string;
  readonly surface: string;
  readonly payload: unknown;
  readonly mcpManifest?: McpClassificationManifest;
  readonly expectedClass: MutationClass;
  readonly expectedRuleId: string;
  readonly expectedReason: string;
  readonly rationale: string;
}

interface CorpusDocument {
  readonly schemaVersion: number;
  readonly description: string;
  readonly caseCount: number;
  readonly cases: readonly CorpusCase[];
}

const corpusPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'test',
  'corpus',
  'mutation-classification-v1.json',
);

function loadCorpus(): CorpusDocument {
  const parsed: unknown = JSON.parse(readFileSync(corpusPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('corpus document must be a JSON object');
  }
  return parsed as CorpusDocument;
}

const corpus = loadCorpus();

describe('corpus integrity', () => {
  test('declares schema version 1', () => {
    expect(corpus.schemaVersion).toBe(1);
  });

  test('records at least 100 cases', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(100);
  });

  test('the declared case count matches the actual length', () => {
    expect(corpus.caseCount).toBe(corpus.cases.length);
  });

  test('every case has a unique identifier', () => {
    const ids = corpus.cases.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('every case has a non-empty rationale', () => {
    for (const entry of corpus.cases) {
      expect(entry.rationale.length, `case ${entry.id} needs a rationale`).toBeGreaterThan(0);
    }
  });

  test('every case documents a supported surface', () => {
    for (const entry of corpus.cases) {
      expect(
        FINGERPRINT_SURFACES.includes(entry.surface as never),
        `case ${entry.id} has an unsupported surface`,
      ).toBe(true);
    }
  });

  test('every case documents a supported class and reason code', () => {
    for (const entry of corpus.cases) {
      expect(isMutationClass(entry.expectedClass), `case ${entry.id}`).toBe(true);
      expect(isClassificationReasonCode(entry.expectedReason), `case ${entry.id}`).toBe(true);
    }
  });

  test('every surface has representation', () => {
    const surfaces = new Set(corpus.cases.map((entry) => entry.surface));
    expect(surfaces.has('cli')).toBe(true);
    expect(surfaces.has('http')).toBe(true);
    expect(surfaces.has('mcp')).toBe(true);
  });

  test('every class has representation', () => {
    const classes = new Set(corpus.cases.map((entry) => entry.expectedClass));
    expect(classes.has('read-only')).toBe(true);
    expect(classes.has('local-mutating')).toBe(true);
    expect(classes.has('external-mutating')).toBe(true);
    expect(classes.has('ambiguous')).toBe(true);
  });

  test('at least a quarter of the corpus is ambiguous', () => {
    const ambiguous = corpus.cases.filter((entry) => entry.expectedClass === 'ambiguous').length;
    expect(ambiguous / corpus.cases.length).toBeGreaterThanOrEqual(0.25);
  });

  test('every allow rule has at least one negative near miss', () => {
    const ambiguousCases = corpus.cases.filter((entry) => entry.expectedClass === 'ambiguous');
    for (const entry of corpus.cases) {
      if (entry.expectedClass === 'ambiguous') {
        continue;
      }
      const subject = ruleSubject(entry.expectedRuleId);
      const covered = ambiguousCases.some((candidate) => {
        if (candidate.surface !== entry.surface) {
          return false;
        }
        const candidateSubject = ruleSubject(candidate.expectedRuleId);
        // Fallthrough rules carry no subject, so compare payload subjects.
        if (candidate.expectedRuleId === 'fallback.unknown') {
          return payloadSubject(candidate) === subject;
        }
        return candidateSubject === subject;
      });
      expect(
        covered,
        `rule ${entry.expectedRuleId} has no negative near miss on surface ${entry.surface}`,
      ).toBe(true);
    }
  });

  /** Executable, host, or server a rule identifier belongs to. */
  function ruleSubject(ruleId: string): string {
    const parts = ruleId.split('.');
    if (ruleId.startsWith('http.')) {
      // `http.<host>.<method>.<class>`, and a host itself contains dots.
      return parts.slice(1, -2).join('.');
    }
    return parts[1] ?? ruleId;
  }

  /** Executable, host, or server referenced by an ambiguous case payload. */
  function payloadSubject(entry: CorpusCase): string | null {
    const payload = entry.payload as Record<string, unknown> | null;
    if (typeof payload !== 'object' || payload === null) {
      return null;
    }
    if (entry.surface === 'cli') {
      const executable = payload['executable'];
      return typeof executable === 'string' ? executableKey(executable) : null;
    }
    if (entry.surface === 'http') {
      const url = payload['url'];
      return typeof url === 'string' ? hostOf(url) : null;
    }
    const server = payload['server'];
    return typeof server === 'string' ? server : null;
  }

  test('no corpus case expectation references an unmodelled rule for a successful match', () => {
    for (const entry of corpus.cases) {
      if (entry.expectedClass === 'ambiguous') {
        expect(entry.expectedRuleId).toBe('fallback.unknown');
      } else {
        expect(entry.expectedRuleId).not.toBe('fallback.unknown');
      }
    }
  });
});

function executableKey(executable: string): string {
  const lower = executable.toLowerCase();
  for (const suffix of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (lower.endsWith(suffix)) {
      return lower.slice(0, -suffix.length);
    }
  }
  return lower;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

describe('corpus classification', () => {
  test('every case reproduces its documented class, rule, and reason', () => {
    for (const entry of corpus.cases) {
      const result = classifyMutationRequest(entry.surface, entry.payload, entry.mcpManifest);
      const classification = expectSuccess(result);
      expect(classification.mutationClass, `case ${entry.id} class`).toBe(entry.expectedClass);
      expect(classification.ruleId, `case ${entry.id} rule`).toBe(entry.expectedRuleId);
      expect(classification.reasonCode, `case ${entry.id} reason`).toBe(entry.expectedReason);
      expect(classification.classificationVersion).toBe(1);
      expect(classification.surface).toBe(entry.surface);
    }
  });

  test('no classification result contains payload material', () => {
    for (const entry of corpus.cases) {
      const result = classifyMutationRequest(entry.surface, entry.payload, entry.mcpManifest);
      const classification = expectSuccess(result);
      const canonical = expectSuccess(canonicalizeJson(classification));
      // The result carries only classification metadata, so it must be far
      // smaller than any real payload and contain no argv, url, or parameter.
      expect(canonical).not.toContain('--');
      if (entry.surface === 'http' && typeof entry.payload === 'object' && entry.payload !== null) {
        const url = (entry.payload as Record<string, unknown>)['url'];
        if (typeof url === 'string') {
          expect(canonical).not.toContain(url);
        }
      }
    }
  });

  test('classification never throws for any corpus case', () => {
    for (const entry of corpus.cases) {
      expect(() =>
        classifyMutationRequest(entry.surface, entry.payload, entry.mcpManifest),
      ).not.toThrow();
    }
  });
});
