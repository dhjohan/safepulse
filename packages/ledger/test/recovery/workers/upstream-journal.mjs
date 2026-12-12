/**
 * Upstream journal for the simulated adapter.
 *
 * The ledger and the "upstream service" are separate durability domains on
 * purpose. Without a separate record of what really happened, a crash test cannot
 * tell "recovery correctly refused to guess" from "recovery happened to guess
 * right", and a test could pass while the implementation fabricated an outcome.
 *
 * Every append is fsynced before the caller reports its checkpoint, so a crash
 * after a journal entry means the evidence genuinely reached the disk.
 */

import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';

export const JOURNAL_EVENTS = [
  'INVOCATION_STARTED',
  'MUTATION_LANDED',
  'DEFINITE_RESPONSE_OBSERVED',
  'AMBIGUOUS_RESPONSE_OBSERVED',
];

/**
 * Appends one event durably.
 *
 * Only the event kind and the scenario label are recorded: no payload, no
 * credentials, and nothing that could leak through a failure message.
 */
export function appendEvent(journalPath, event, scenario) {
  if (!JOURNAL_EVENTS.includes(event)) {
    throw new Error(`unknown journal event: ${event}`);
  }
  const descriptor = openSync(journalPath, 'a');
  try {
    writeSync(descriptor, `${JSON.stringify({ event, scenario })}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Reads the journal. A missing file is an empty journal, which is meaningful. */
export function readJournal(journalPath) {
  let text;
  try {
    text = readFileSync(journalPath, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}
