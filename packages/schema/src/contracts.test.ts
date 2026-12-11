/**
 * Generated contract byte equality.
 *
 * The committed JSON artifacts are generated output. This suite rebuilds them
 * in memory from the live schemas and constants and requires the serialized
 * bytes to match the committed files exactly, so drift is impossible to miss.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

import {
  CONTRACT_DOCUMENTS,
  buildIntentV1JsonSchema,
  buildTransitionV1JsonSchema,
  serializeContractDocument,
} from './json-schema.js';
import { INTENT_STATES, LEGAL_TRANSITIONS, TERMINAL_INTENT_STATES } from './constants.js';

const contractsDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', 'contracts');

function committedDocument(fileName: string): string {
  return readFileSync(join(contractsDirectory, fileName), 'utf8');
}

function readExtension(document: string, key: string): unknown {
  const parsed: unknown = JSON.parse(document);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('a contract document must be a JSON object');
  }
  const extension = (parsed as Record<string, unknown>)['x-safepulse'];
  if (typeof extension !== 'object' || extension === null) {
    throw new Error('the transition document must carry its matrix');
  }
  return (extension as Record<string, unknown>)[key];
}

describe('generated contract artifacts', () => {
  test('the intent contract matches the committed artifact byte for byte', () => {
    const expected = serializeContractDocument(buildIntentV1JsonSchema());
    assert.equal(committedDocument('intent-v1.schema.json'), expected);
  });

  test('the transition contract matches the committed artifact byte for byte', () => {
    const expected = serializeContractDocument(buildTransitionV1JsonSchema());
    assert.equal(committedDocument('transition-v1.schema.json'), expected);
  });

  test('every registered document is covered by an artifact', () => {
    expect(CONTRACT_DOCUMENTS.map((document) => document.fileName)).toEqual([
      'intent-v1.schema.json',
      'transition-v1.schema.json',
    ]);
  });

  test('the artifacts are valid JSON objects', () => {
    for (const document of CONTRACT_DOCUMENTS) {
      const parsed: unknown = JSON.parse(committedDocument(document.fileName));
      assert.equal(typeof parsed, 'object');
      assert.notEqual(parsed, null);
      assert.equal((parsed as Record<string, unknown>)['title'] !== undefined, true);
    }
  });

  test('the transition artifact carries the frozen matrix', () => {
    expect(
      readExtension(committedDocument('transition-v1.schema.json'), 'legalTransitions'),
    ).toEqual({ ...LEGAL_TRANSITIONS });
    expect(readExtension(committedDocument('transition-v1.schema.json'), 'states')).toEqual([
      ...INTENT_STATES,
    ]);
  });

  test('the transition artifact lists the terminal states', () => {
    expect(readExtension(committedDocument('transition-v1.schema.json'), 'terminalStates')).toEqual(
      [...TERMINAL_INTENT_STATES],
    );
  });

  test('the artifacts end with exactly one trailing newline', () => {
    for (const document of CONTRACT_DOCUMENTS) {
      const raw = committedDocument(document.fileName);
      assert.equal(raw.endsWith('\n'), true);
      assert.equal(raw.endsWith('\n\n'), false);
    }
  });
});
