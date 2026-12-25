/**
 * Drain-waiter bookkeeping for backpressured writes.
 *
 * When the peer stops reading, every in-flight `writeFrame` parks on a waiter.
 * A single `drain` must release all of them, and a socket that closes without
 * ever draining must release them too — otherwise responses hang forever and
 * the connection's in-flight count never returns to zero.
 */

import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';

import { describe, expect, test } from 'vitest';

import { encodeDaemonIpcCredential, generateDaemonIpcCredential } from './node-ipc-credentials.js';
import { serveDaemonIpcConnection } from './node-ipc-server.js';
import { daemonIpcSuccessResponse } from './protocol.js';

/** A socket whose writes never complete: `write` always reports backpressure. */
class StuckSocket extends EventEmitter {
  destroyed = false;
  readonly written: Buffer[] = [];

  write(chunk: Buffer | string): boolean {
    this.written.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk));
    return false;
  }

  end(): void {
    this.destroy();
  }

  pause(): void {
    // The test peer never applies flow control; backpressure is faked by write().
  }

  resume(): void {
    // See pause().
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    queueMicrotask(() => {
      this.emit('close');
    });
  }
}

function feed(socket: StuckSocket, value: unknown): void {
  socket.emit('data', Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));
}

async function flush(turns = 30): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe('serveDaemonIpcConnection drain waiters', () => {
  test('a closing socket releases every parked writer', async () => {
    const credential = generateDaemonIpcCredential();
    const socket = new StuckSocket();
    let handlerCalls = 0;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      handler: (message) => {
        handlerCalls += 1;
        const id =
          typeof message === 'object' && message !== null && 'id' in message
            ? String(message.id)
            : 'unknown';
        return daemonIpcSuccessResponse(id, { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    feed(socket, { v: 1, id: 'request-drain-0001', operation: 'status', args: {} });
    feed(socket, { v: 1, id: 'request-drain-0002', operation: 'status', args: {} });
    await flush();

    // Both frames were accepted and both handlers ran; both response writes
    // parked on backpressure. Neither waiter may be dropped or overwritten.
    expect(handlerCalls).toBe(2);
    expect(socket.written).toHaveLength(2);
    expect(session.bufferedFrameCount).toBe(2);

    socket.destroy();
    await session.whenClosed;
    await flush();

    // Every parked waiter was released by the close: nothing remains in flight.
    expect(session.bufferedFrameCount).toBe(0);
  });
});
