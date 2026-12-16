/**
 * The timer seam shared by the IPC client and server.
 *
 * Tests drive timeouts and the handshake deadline through an injected
 * scheduler instead of wall-clock waits. The production schedulers use
 * Node timers; the server's variant unrefs its handles so an idle handshake
 * deadline never keeps the host process alive on its own.
 */

/** Timer seam so tests can drive timeouts without wall-clock waits. */
export interface DaemonIpcTimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const globalTimerScheduler: DaemonIpcTimerScheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * The server's default scheduler. Handshake timers are unref'd: an open
 * socket already keeps the event loop alive, and an idle deadline must not
 * extend a process that would otherwise exit.
 */
export const unrefTimerScheduler: DaemonIpcTimerScheduler = {
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};
