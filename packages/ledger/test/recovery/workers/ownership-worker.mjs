/**
 * Ownership race worker.
 *
 * Opens the store with a caller-supplied owner identifier, reports whether it became
 * the owner, and then parks until killed so the parent controls the lifetime. It never
 * retries acquisition: a retry would hide exactly the race this measures.
 */

const config = JSON.parse(process.argv[2]);
const { openLedgerStore } = await import('../../../dist/node-store.js');

function announce(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...extra })}\n`);
}

const opened = openLedgerStore(
  {
    databasePath: config.dbPath,
    ownership: {
      ownerId: config.ownerId,
      ttlMs: config.ttlMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
    },
  },
  config.appliedAt,
);

if (!opened.ok) {
  announce('REFUSED', { ownerId: config.ownerId, code: opened.error.code });
  process.exit(3);
}

const store = opened.value;
const recovery = await store.runRecovery({ recoveredAt: config.appliedAt });
if (!recovery.ok) {
  announce('REFUSED', { ownerId: config.ownerId, code: recovery.error.code, phase: 'recovery' });
  await store.close();
  process.exit(4);
}

announce('OWNER', { ownerId: config.ownerId });

// Hold the lease until the parent kills us, so B can be measured against a live owner.
process.stdin.resume();
