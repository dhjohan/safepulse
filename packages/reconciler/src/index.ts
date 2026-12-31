/**
 * `@safepulse/reconciler` — pure reconciliation core.
 *
 * Everything reachable from this root export is deterministic metadata logic:
 * no Node built-ins, no clock, no randomness, no network, no filesystem, and no
 * environment access. The read-only Node HTTP adapter lives behind
 * `@safepulse/reconciler/node`.
 */

export * from './github-pr.js';
