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
import {
  DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS,
  serveDaemonIpcConnection,
} from './node-ipc-server.js';
import { DAEMON_IPC_LIMITS, daemonIpcSuccessResponse } from './protocol.js';
import type { DaemonIpcTimerScheduler } from './node-ipc-timers.js';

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

/**
 * Bounded failure-frame flush: a stalled or half-open peer must not pin a
 * connection slot or an in-flight frame slot indefinitely.
 */

class ManualScheduler implements DaemonIpcTimerScheduler {
  readonly timers = new Map<unknown, { callback: () => void; delayMs: number }>();
  private handle = 0;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = ++this.handle;
    this.timers.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle);
  }

  get scheduledCount(): number {
    return this.timers.size;
  }

  get delays(): number[] {
    return [...this.timers.values()].map((timer) => timer.delayMs);
  }

  fireDelay(delayMs: number): void {
    const toFire = [...this.timers.entries()].filter(([, timer]) => timer.delayMs === delayMs);
    if (toFire.length === 0) {
      throw new Error(`no timer scheduled for ${String(delayMs)}ms`);
    }
    for (const [id, timer] of toFire) {
      this.timers.delete(id);
      timer.callback();
    }
  }

  fireAll(): void {
    for (const timer of this.timers.values()) {
      timer.callback();
    }
    this.timers.clear();
  }
}

class ControllableSocket extends StuckSocket {
  backpressured = false;
  endDestroys = false;
  writeThrows = false;
  endCount = 0;
  destroyCount = 0;

  override write(chunk: Buffer | string): boolean {
    if (this.writeThrows) {
      throw new Error('injected write failure');
    }
    this.written.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk));
    return !this.backpressured;
  }

  override end(): void {
    this.endCount += 1;
    if (this.endDestroys) {
      this.destroy();
    }
  }

  override pause(): void {
    void 0;
  }

  override resume(): void {
    void 0;
  }

  override destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyCount += 1;
    this.destroyed = true;
    queueMicrotask(() => {
      this.emit('close');
    });
  }
}

describe('serveDaemonIpcConnection failure flush bound', () => {
  test('backpressured failConnection unpins on flush timeout', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.backpressured = true;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    // A malformed credential frame triggers a session failure whose bounded
    // frame parks on backpressure. The handler is never invoked for it.
    feed(socket, { v: 1, id: 'request-pin-0001', credential: 'bad' });
    await flush();
    expect(session.bufferedFrameCount).toBe(1);
    expect(socket.destroyCount).toBe(0);
    expect(scheduler.delays).toContain(DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS);

    // The flush bound expires: the socket is destroyed and the session closes.
    scheduler.fireDelay(DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS);
    await session.whenClosed;
    await flush();

    expect(socket.destroyCount).toBe(1);
    expect(session.bufferedFrameCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(0);
  });

  test('backpressured failConnection that drains before timeout ends cleanly', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.backpressured = true;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    feed(socket, { v: 1, id: 'request-drain-0001', credential: 'bad' });
    await flush();
    expect(session.bufferedFrameCount).toBe(1);

    // The drain waiter is released before the flush bound expires.
    socket.emit('drain');
    await flush();

    // The failure frame flushed, end() was issued, and the timer stays armed
    // until the socket actually closes.
    expect(socket.endCount).toBe(1);
    expect(socket.destroyCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(1);

    // Closing clears the flush timer.
    socket.emit('close');
    await flush();
    expect(scheduler.scheduledCount).toBe(0);
  });

  test('half-open peer after flushed failure frame is destroyed on timeout', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.endDestroys = false;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    // Not backpressured: the failure frame flushes synchronously, end() is
    // issued, but a half-open peer never emits close.
    feed(socket, { v: 1, id: 'request-half-open-0001', credential: 'bad' });
    await flush();
    expect(socket.endCount).toBe(1);
    expect(socket.destroyCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(1);

    // The flush bound expires: the stalled socket is destroyed.
    scheduler.fireDelay(DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS);
    await session.whenClosed;
    await flush();

    expect(socket.destroyCount).toBe(1);
    expect(scheduler.scheduledCount).toBe(0);
  });

  test('early socket close clears the flush timer', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.backpressured = true;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    feed(socket, { v: 1, id: 'request-early-close-0001', credential: 'bad' });
    await flush();
    expect(scheduler.scheduledCount).toBe(1);

    // The socket is closed before the flush bound expires: the timer is
    // cleared by the close listener.
    socket.destroy();
    await session.whenClosed;
    await flush();

    expect(scheduler.scheduledCount).toBe(0);
    expect(socket.destroyCount).toBe(1);
  });

  test('synchronous write() throw in failConnection destroys the socket', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.backpressured = true;
    socket.writeThrows = true;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    feed(socket, { v: 1, credential: encodeDaemonIpcCredential(credential) });
    await flush();
    expect(session.authenticated).toBe(true);

    feed(socket, { v: 1, id: 'request-write-throw-0001', credential: 'bad' });
    await flush();

    // The write threw: failConnection destroys the socket directly and
    // clears the flush timer.
    expect(socket.destroyCount).toBe(1);
    expect(session.bufferedFrameCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(0);
  });

  test('backpressured handshake timeout destroys socket on flush timeout', async () => {
    const credential = generateDaemonIpcCredential();
    const scheduler = new ManualScheduler();
    const socket = new ControllableSocket();
    socket.backpressured = true;
    const session = serveDaemonIpcConnection(socket as unknown as Socket, {
      role: 'agent',
      credential,
      scheduler,
      handler: () => {
        return daemonIpcSuccessResponse('request-ok', { ok: true });
      },
    });

    // No handshake is sent: the handshake deadline fires directly (not through
    // handleMessage), so inFlight stays 0.
    scheduler.fireDelay(DAEMON_IPC_LIMITS.handshakeTimeoutMs);
    await flush();

    expect(session.bufferedFrameCount).toBe(0);
    expect(socket.destroyCount).toBe(0);
    expect(scheduler.delays).toContain(DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS);

    // The flush bound expires: the socket is destroyed.
    scheduler.fireDelay(DAEMON_IPC_FAILURE_FLUSH_TIMEOUT_MS);
    await session.whenClosed;
    await flush();

    expect(socket.destroyCount).toBe(1);
    expect(session.bufferedFrameCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(0);
  });
});
