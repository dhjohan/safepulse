import { describe, expect, test } from 'vitest';

import { daemonOk, type DaemonResult } from './errors.js';
import {
  DAEMON_IPC_MAX_FRAME_BYTES,
  DaemonIpcFrameDecoder,
  encodeDaemonIpcFrame,
} from './node-ipc-framing.js';

function unwrap<T>(result: DaemonResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}`);
  }
  return result.value;
}

function errorCode<T>(result: DaemonResult<T>): string {
  return result.ok ? 'OK' : result.error.code;
}

/** Deterministic PRNG so chunk splits are seeded, never timing-based. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function frameBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

describe('IPC frame decoder', () => {
  test('decodes multiple frames from one chunk', () => {
    const decoder = new DaemonIpcFrameDecoder();
    const chunk = Buffer.concat([frameBytes({ a: 1 }), frameBytes({ b: [2, 3] }), frameBytes('x')]);
    expect(unwrap(decoder.push(chunk))).toEqual([{ a: 1 }, { b: [2, 3] }, 'x']);
    expect(decoder.bufferedBytes).toBe(0);
  });

  test('accepts CRLF terminators', () => {
    const decoder = new DaemonIpcFrameDecoder();
    expect(unwrap(decoder.push(Buffer.from('{"a":1}\r\n', 'utf8')))).toEqual([{ a: 1 }]);
  });

  test('reassembles frames across seeded arbitrary chunk splits', () => {
    const values = [
      { v: 1, id: 'request-0001', operation: 'getIntent', args: { intentId: 'intent-0001' } },
      { nested: { text: 'héllo—wörld', list: [1, 2, 3] } },
      [true, null, 4.5],
    ];
    const wire = Buffer.concat(values.map(frameBytes));
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = mulberry32(seed);
      const decoder = new DaemonIpcFrameDecoder();
      const received: unknown[] = [];
      let offset = 0;
      while (offset < wire.length) {
        const size = 1 + Math.floor(random() * 9);
        const piece = wire.subarray(offset, offset + size);
        received.push(...unwrap(decoder.push(piece)));
        offset += size;
      }
      expect(received, `seed ${String(seed)}`).toEqual(values);
      expect(decoder.finish().ok).toBe(true);
    }
  });

  test('accepts a frame of exactly the byte limit and rejects one byte more', () => {
    const prefix = '{"d":"';
    const suffix = '"}';
    const fill = DAEMON_IPC_MAX_FRAME_BYTES - Buffer.byteLength(`${prefix}${suffix}`, 'utf8');
    const exact = `${prefix}${'x'.repeat(fill)}${suffix}`;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(DAEMON_IPC_MAX_FRAME_BYTES);

    const accepted = new DaemonIpcFrameDecoder();
    const parsed = unwrap(accepted.push(Buffer.from(`${exact}\n`, 'utf8')));
    expect(parsed).toHaveLength(1);

    const rejected = new DaemonIpcFrameDecoder();
    const over = `${prefix}${'x'.repeat(fill + 1)}${suffix}`;
    const result = rejected.push(Buffer.from(`${over}\n`, 'utf8'));
    expect(errorCode(result)).toBe('E_DAEMON_PROTOCOL');
    if (!result.ok) {
      expect(result.error.details['field']).toBe('oversized');
    }
  });

  test('fails a peer that never sends a newline instead of buffering forever', () => {
    const decoder = new DaemonIpcFrameDecoder();
    const flood = Buffer.alloc(DAEMON_IPC_MAX_FRAME_BYTES + 2, 0x61);
    const result = decoder.push(flood);
    expect(errorCode(result)).toBe('E_DAEMON_PROTOCOL');
    expect(decoder.failed).toBe(true);
    expect(decoder.bufferedBytes).toBe(0);
  });

  test('rejects invalid UTF-8, empty lines, and malformed JSON', () => {
    const invalidUtf8 = new DaemonIpcFrameDecoder();
    expect(errorCode(invalidUtf8.push(Buffer.from([0xff, 0x0a])))).toBe('E_DAEMON_PROTOCOL');

    const emptyLine = new DaemonIpcFrameDecoder();
    expect(errorCode(emptyLine.push(Buffer.from('\n', 'utf8')))).toBe('E_DAEMON_PROTOCOL');

    const malformed = new DaemonIpcFrameDecoder();
    expect(errorCode(malformed.push(Buffer.from('{nope}\n', 'utf8')))).toBe('E_DAEMON_PROTOCOL');
  });

  test('rejects duplicate keys at any depth, including escaped spellings', () => {
    const cases = [
      '{"a":1,"a":2}',
      '{"outer":{"a":1,"a":2}}',
      '{"a":1,"\\u0061":2}',
      '{"list":[{"k":1,"k":2}]}',
    ];
    for (const text of cases) {
      const decoder = new DaemonIpcFrameDecoder();
      expect(errorCode(decoder.push(Buffer.from(`${text}\n`, 'utf8'))), text).toBe(
        'E_DAEMON_PROTOCOL',
      );
    }
    const distinctObjects = new DaemonIpcFrameDecoder();
    expect(distinctObjects.push(Buffer.from('{"a":{"a":1},"b":[{"a":2}]}\n', 'utf8')).ok).toBe(
      true,
    );
  });

  test('finish reports an incomplete trailing frame', () => {
    const decoder = new DaemonIpcFrameDecoder();
    unwrap(decoder.push(Buffer.from('{"a":1}', 'utf8')));
    expect(errorCode(decoder.finish())).toBe('E_DAEMON_PROTOCOL');
    expect(unwrap(new DaemonIpcFrameDecoder().finish())).toEqual([]);
  });

  test('a framing failure latches', () => {
    const decoder = new DaemonIpcFrameDecoder();
    expect(errorCode(decoder.push(Buffer.from('\n', 'utf8')))).toBe('E_DAEMON_PROTOCOL');
    expect(errorCode(decoder.push(frameBytes({ ok: true })))).toBe('E_DAEMON_PROTOCOL');
  });

  test('custom limits and invalid-limit configuration are bounded', () => {
    const small = new DaemonIpcFrameDecoder({ maxFrameBytes: 4 });
    expect(errorCode(small.push(Buffer.from('12345\n', 'utf8')))).toBe('E_DAEMON_PROTOCOL');

    const invalid = new DaemonIpcFrameDecoder({ maxFrameBytes: 0 });
    expect(errorCode(invalid.push(frameBytes({ a: 1 })))).toBe('E_DAEMON_PROTOCOL');
  });
});

describe('IPC frame encoder', () => {
  test('round-trips through the decoder', () => {
    const encoded = unwrap(encodeDaemonIpcFrame({ v: 1, id: 'request-0001' }));
    expect(encoded.endsWith('\n')).toBe(true);
    const decoder = new DaemonIpcFrameDecoder();
    expect(unwrap(decoder.push(Buffer.from(encoded, 'utf8')))).toEqual([
      { v: 1, id: 'request-0001' },
    ]);
  });

  test('rejects unserializable values as protocol failures', () => {
    expect(errorCode(encodeDaemonIpcFrame(undefined))).toBe('E_DAEMON_PROTOCOL');
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(errorCode(encodeDaemonIpcFrame(circular))).toBe('E_DAEMON_PROTOCOL');
    expect(daemonOk(undefined).ok).toBe(true);
  });
});
