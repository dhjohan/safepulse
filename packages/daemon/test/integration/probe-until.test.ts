/**
 * Focused tests for the load-tolerant probe helper (#77). The helper must
 * retry only while a probe reports 'inconclusive', must never re-roll a
 * conclusive result, and must never turn a deadline-expired 'inconclusive'
 * into an answer the caller could mistake for evidence.
 */

import { Socket } from 'node:net';

import { describe, expect, test } from 'vitest';

import type { DaemonIpcEndpoint } from '@safepulse/daemon/node-ipc';

import { probeUntilConclusive } from '../support/probe-until.js';

type Outcome = 'connect' | 'inconclusive' | 'absent';

const ENDPOINT: DaemonIpcEndpoint = {
  platform: 'win32',
  role: 'agent',
  instance: 'probe-until-test',
  path: '\\\\.\\pipe\\safepulse-probe-until-test',
};

function connectYielding(outcomes: readonly Outcome[]): {
  readonly connect: (path: string) => Socket;
  readonly calls: () => number;
} {
  let calls = 0;
  const connect = (): Socket => {
    const outcome = outcomes[Math.min(calls, outcomes.length - 1)] ?? 'connect';
    calls += 1;
    const socket = new Socket();
    queueMicrotask(() => {
      if (outcome === 'connect') {
        socket.emit('connect');
        return;
      }
      const code = outcome === 'inconclusive' ? 'EACCES' : 'ENOENT';
      socket.emit('error', Object.assign(new Error('injected probe outcome'), { code }));
    });
    return socket;
  };
  return { connect, calls: () => calls };
}

describe('probeUntilConclusive', () => {
  test('retries an inconclusive probe until it becomes conclusive', async () => {
    const seam = connectYielding(['inconclusive', 'connect']);
    const status = await probeUntilConclusive(ENDPOINT, { connect: seam.connect }, 2_000);
    expect(status).toBe('live');
    expect(seam.calls()).toBe(2);
  });

  test('never re-rolls a conclusive result', async () => {
    const seam = connectYielding(['absent', 'connect']);
    const status = await probeUntilConclusive(ENDPOINT, { connect: seam.connect }, 2_000);
    expect(status).toBe('absent');
    expect(seam.calls()).toBe(1);
  });

  test('returns inconclusive unchanged when the deadline expires', async () => {
    const seam = connectYielding(['inconclusive']);
    const status = await probeUntilConclusive(ENDPOINT, { connect: seam.connect }, 0);
    expect(status).toBe('inconclusive');
    expect(seam.calls()).toBe(1);
  });
});
