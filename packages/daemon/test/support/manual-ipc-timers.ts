/**
 * A manual clock standing in for the IPC deadline scheduler.
 *
 * Both the coordinator's operation deadline and the IPC client's per-call
 * response timeout accept a scheduler seam. Tests drive those timers
 * explicitly instead of racing the wall clock; `fireAll` runs every pending
 * callback and `activeDelays` reports what is still outstanding, which is what
 * lets a test pin "the dispatcher cleared the deadline when the operation
 * settled".
 */

import type { DaemonIpcTimerScheduler } from '@safepulse/daemon/node-ipc';

export class ManualIpcTimerScheduler implements DaemonIpcTimerScheduler {
  readonly #timers: { callback: () => void; delayMs: number; handle: number }[] = [];
  #nextHandle = 1;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#timers.push({ callback, delayMs, handle });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    const index = this.#timers.findIndex((timer) => timer.handle === handle);
    if (index >= 0) {
      this.#timers.splice(index, 1);
    }
  }

  get activeDelays(): number[] {
    return this.#timers.map((timer) => timer.delayMs);
  }

  fireAll(): void {
    for (const timer of this.#timers.splice(0)) {
      timer.callback();
    }
  }
}
