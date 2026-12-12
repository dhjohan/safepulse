/**
 * Parent-side reader for the simulated upstream journal.
 *
 * The writer lives in the workers as plain `.mjs`, because the workers are plain
 * JavaScript child processes. The reader is TypeScript so the assertions cannot
 * decay to `any`: this is the evidence the crash tests reason about, and an
 * untyped assertion here would make a whole scenario meaningless.
 */

import { readFileSync } from 'node:fs';

export const JOURNAL_EVENT_KINDS = [
  'INVOCATION_STARTED',
  'MUTATION_LANDED',
  'DEFINITE_RESPONSE_OBSERVED',
  'AMBIGUOUS_RESPONSE_OBSERVED',
] as const;

export type JournalEventKind = (typeof JOURNAL_EVENT_KINDS)[number];

export interface JournalEntry {
  readonly event: JournalEventKind;
  readonly scenario: string;
}

/**
 * Reads the journal.
 *
 * A missing file is an empty journal, which is a meaningful answer: it means no
 * invocation was ever recorded, not that the file could not be read.
 */
export function readJournal(journalPath: string): readonly JournalEntry[] {
  let text: string;
  try {
    text = readFileSync(journalPath, 'utf8');
  } catch (error) {
    // Only a missing file means "no invocation was recorded". Any other read
    // failure must fail the test: silently reporting an empty journal would make a
    // crash scenario pass by accident.
    if (typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT') {
      return [];
    }
    throw error instanceof Error ? error : new Error('the upstream journal could not be read');
  }
  const entries: JournalEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('the upstream journal contains a non-object entry');
    }
    const event: unknown = Reflect.get(parsed, 'event');
    const scenario: unknown = Reflect.get(parsed, 'scenario');
    if (typeof event !== 'string' || typeof scenario !== 'string') {
      throw new Error('the upstream journal contains a malformed entry');
    }
    if (!JOURNAL_EVENT_KINDS.some((kind) => kind === event)) {
      throw new Error('the upstream journal contains an unknown event kind');
    }
    entries.push({ event: event as JournalEventKind, scenario });
  }
  return entries;
}

/** Event kinds in order, for readable assertions. */
export function eventKinds(entries: readonly JournalEntry[]): readonly string[] {
  return entries.map((entry) => entry.event);
}
