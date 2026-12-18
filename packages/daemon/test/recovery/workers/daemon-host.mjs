/**
 * Daemon crash-window worker.
 *
 * Boots a real coordinator (real ledger, real IPC listeners, real dispatcher)
 * inside this process and announces READY once startup completes. A test-driven
 * kill configuration in the argv JSON makes the coordinator's effect gate kill
 * this process *at a named point inside the coordinator*, which is the only way
 * to die between "the ledger call returned" and "the listeners wrote a response":
 *
 * - `{ kind: 'before-store-operation', action }` — dies before the facade call
 *   reaches the ledger. Nothing is committed.
 * - `{ kind: 'after-store-operation', action }` — dies after the ledger call
 *   returned but before the coordinator publishes the model event; the client
 *   never receives a response. This is the unacknowledged window. The gate is
 *   invoked synchronously inside the coordinator, so no user code runs between
 *   the commit and the kill.
 * - `{ kind: 'after-effect', effect }` — dies after an effect (e.g. the
 *   `bind-listeners` effect, i.e. after a real socket is bound) but before the
 *   attempt advances; READY is never announced.
 *
 * Like the ledger crash workers, this process never announces after a kill, so a
 * parent that observes nothing can rely on: whatever the client received is all
 * the client will ever receive. The parent then verifies against the database,
 * which is the only source of truth after a crash.
 *
 * Lifecycle variants (E4.2):
 * - `hold: { kind, action?, effect?, attempt? }` parks the coordinator at a
 *   gate point forever instead of killing: the first matching operation commits
 *   and then never settles, while later operations queue behind it. Used to
 *   saturate the dispatcher's unresolved-mutation budget.
 * - `killAt.attempt` restricts an effect kill to one attempt id (e.g. the bind
 *   of attempt 2 during reacquisition, not the startup bind of attempt 1).
 * - `scheduler: 'real'` uses the default real-time heartbeat scheduler with
 *   `heartbeatIntervalMs`/`ownershipTtlMs` overrides, so a competitor's lease
 *   takeover is actually noticed and the coordinator degrades. The default
 *   `'inert'` keeps E4.1's behavior.
 *
 * Invocation: node daemon-host.mjs '<json config>'
 *   { dbPath, instance, runtimeDir, ownerId?, credentials: { agent, operator },
 *     killAt?: { kind, action?, effect?, attempt? }, hold?: { kind, action?, effect?, attempt? },
 *     scheduler?: 'inert'|'real', heartbeatIntervalMs?: number, ownershipTtlMs?: number }
 * Credentials are the canonical unpadded base64url text the IPC handshake itself
 * uses; the worker decodes them with the daemon's own decoder, so they arrive
 * as the same Buffer the production path holds.
 */

import { clearInterval, setInterval } from 'node:timers';

const config = JSON.parse(process.argv[2]);

function announce(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...extra })}\n`);
}

function fail(label, detail) {
  announce('ERROR', { label, ...(detail === undefined ? {} : { detail }) });
  process.exit(2);
}

const killAt = config.killAt ?? null;
const hold = config.hold ?? null;
if (killAt === null && hold === null) {
  fail('config', 'killAt or hold is required');
}
for (const target of [killAt, hold]) {
  if (target !== null && (typeof target !== 'object' || typeof target.kind !== 'string')) {
    fail('config', 'each gate target needs a gate-point kind');
  }
}

function matchesGateTarget(point, target) {
  if (target === null || point.kind !== target.kind) {
    return false;
  }
  if (target.kind === 'before-store-operation' || target.kind === 'after-store-operation') {
    return target.action === undefined || point.action === target.action;
  }
  if (target.kind === 'before-effect' || target.kind === 'after-effect') {
    if (point.effect === undefined) {
      return false;
    }
    if (target.effect !== undefined && point.effect.effect !== target.effect) {
      return false;
    }
    if (target.attempt !== undefined && point.effect.attemptId !== target.attempt) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * The kill itself. Returning normally would let the coordinator continue as if
 * nothing happened, so a mismatch between killAt and the real gate points would
 * silently produce a *passing* test that never exercised the window. If the
 * gate never fires, the client call completes normally and the test fails
 * loudly on the missing crash - a misfiring kill can never look like a pass.
 */
const effectGate = {
  wait(point) {
    if (matchesGateTarget(point, hold)) {
      // Park forever: the operation has committed but never settles, which is
      // exactly the state an unresolved-mutation slot describes. Later
      // operations queue behind it and never reach the store. The HOLD
      // announcement is the parent's proof that the commit already happened;
      // without it a kill could land before anything was on disk.
      announce('HOLD', {
        kind: point.kind,
        ...(point.action === undefined ? {} : { action: point.action }),
      });
      return new Promise(() => {});
    }
    if (matchesGateTarget(point, killAt)) {
      // SIGKILL cannot be caught, so no teardown runs and no announcement is
      // written: from the parent's perspective this process simply vanishes
      // between the ledger commit and the response.
      process.kill(process.pid, 'SIGKILL');
    }
    return undefined;
  },
};

if (typeof config.dbPath !== 'string' || typeof config.instance !== 'string') {
  fail('config', 'dbPath and instance are required');
}
if (typeof config.runtimeDir !== 'string') {
  fail('config', 'runtimeDir is required');
}
const { createCoordinator } = await import('../../../dist/node-store.js');
const { decodeDaemonIpcCredentialText } = await import('../../../dist/node-ipc-credentials.js');

function decodeCredential(text, label) {
  if (typeof text !== 'string') {
    fail('config', `${label} must be a credential string`);
  }
  const decoded = decodeDaemonIpcCredentialText(text);
  if (decoded === null) {
    fail('config', `${label} is not a valid credential`);
  }
  return decoded;
}

if (config.credentials === null || typeof config.credentials !== 'object') {
  fail('config', 'agent and operator credentials are required');
}
const agentCredential = decodeCredential(config.credentials.agent, 'agent credential');
const operatorCredential = decodeCredential(config.credentials.operator, 'operator credential');

const created = createCoordinator({
  databasePath: config.dbPath,
  ownerId: typeof config.ownerId === 'string' ? config.ownerId : 'daemon-crash-worker',
  ipc: {
    instance: config.instance,
    runtimeDir: config.runtimeDir,
    credentials: {
      agent: agentCredential,
      operator: operatorCredential,
    },
  },
  nowMs: () => Date.now(),
  ...(typeof config.ownershipTtlMs === 'number' ? { ownershipTtlMs: config.ownershipTtlMs } : {}),
  ...(typeof config.heartbeatIntervalMs === 'number'
    ? { heartbeatIntervalMs: config.heartbeatIntervalMs }
    : {}),
  // An inert scheduler keeps E4.1 crash windows free of heartbeat interleavings.
  // 'real' uses a real-timer scheduler (required alongside the injected clock)
  // so a competitor's lease takeover is noticed and the coordinator degrades.
  ...(config.scheduler === 'real'
    ? {
        scheduler: (() => {
          let timer;
          return {
            start(intervalMs, onTick) {
              if (timer !== undefined) {
                return;
              }
              timer = setInterval(onTick, intervalMs);
            },
            stop() {
              if (timer !== undefined) {
                clearInterval(timer);
                timer = undefined;
              }
            },
          };
        })(),
      }
    : {
        scheduler: {
          start() {
            // Inert on purpose: the crash under test is in the mutation path,
            // not in renewal.
          },
          stop() {
            // Inert on purpose; see start().
          },
        },
      }),
  effectGate,
});

if (!created.ok) {
  fail('create', created.error?.code ?? 'unknown');
}

const coordinator = created.value;
const started = await coordinator.start();
if (!started.ok) {
  fail('start', started.error?.code ?? 'unknown');
}
if (started.value.lifecycle !== 'READY') {
  fail('start', `lifecycle=${String(started.value.lifecycle)}`);
}

announce('READY', { lifecycle: started.value.lifecycle });

// Park forever: the parent drives the interaction and the gate kills us, or (for
// tests that stop interacting) the parent reaps us. stdin staying open keeps the
// event loop alive without a timer.
process.stdin.resume();
await new Promise(() => {});
