import { defineConfig } from 'vitest/config';

/**
 * Recovery-focused suite.
 *
 * Kept separate from `vitest.integration.config.ts` because these tests spawn real
 * processes, kill them, and contend on a real SQLite file. They are slower and
 * more machinery-heavy than the built-artifact contract tests, and the fast suite
 * should not inherit that cost.
 *
 * Runs against `dist`, so `pnpm build` must precede it.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/*/test/recovery/**/*.test.ts'],
    passWithNoTests: false,
    reporters: 'default',
    // A real crash test must not be silently retried into a pass.
    retry: 0,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
