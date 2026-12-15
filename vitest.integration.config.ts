import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/*/test/integration/**/*.test.ts'],
    // Windows CI runs all integration files in parallel on a loaded runner; individual
    // tests that take well under a second locally can exceed the 5s default under that
    // contention (three distinct ownership tests timed out on PR #41 while passing
    // locally and on Ubuntu). The bound still catches a genuinely wedged test.
    testTimeout: 30_000,
    passWithNoTests: false,
    reporters: 'default',
  },
});
