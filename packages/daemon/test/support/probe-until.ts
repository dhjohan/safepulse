/**
 * Load-tolerant endpoint-probe helper for the IPC integration suites.
 *
 * A single-shot `probeDaemonIpcEndpoint` can report 'inconclusive' under a
 * loaded CI runner: a connect that would complete in milliseconds can exceed
 * its connect bound, or error transiently, and the probe classification is
 * fail-closed by design (#77). This helper retries *only* while the result is
 * 'inconclusive', up to a deadline. Any conclusive status ('live', 'absent',
 * 'stale') returns immediately and is never re-rolled, and 'inconclusive' is
 * never treated as proof of anything: a caller asserting 'live' still fails
 * loudly on a genuinely absent, stale, or persistently inconclusive endpoint.
 *
 * Nothing here asserts; assertions stay in the test files.
 */

import {
  probeDaemonIpcEndpoint,
  type DaemonIpcEndpoint,
  type DaemonIpcEndpointStatus,
  type DaemonIpcProbeOptions,
} from '@safepulse/daemon/node-ipc';

/** Generous upper bound for retrying a load-sensitive probe (#77). */
export const PROBE_RETRY_DEADLINE_MS = 10_000;

/** Pause between inconclusive attempts so retries do not spin the runner. */
const PROBE_RETRY_INTERVAL_MS = 250;

/**
 * Probes until the result is conclusive or the retry deadline expires. The
 * final 'inconclusive' result is returned as-is when the deadline expires, so
 * the caller's assertion fails with the observed status instead of silently
 * passing.
 */
export async function probeUntilConclusive(
  endpoint: DaemonIpcEndpoint,
  options: DaemonIpcProbeOptions = {},
  deadlineMs: number = PROBE_RETRY_DEADLINE_MS,
): Promise<DaemonIpcEndpointStatus> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const status = await probeDaemonIpcEndpoint(endpoint, options);
    if (status !== 'inconclusive' || Date.now() >= deadline) {
      return status;
    }
    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, PROBE_RETRY_INTERVAL_MS);
    });
  }
}
