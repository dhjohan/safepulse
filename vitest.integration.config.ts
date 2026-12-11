import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/*/test/integration/**/*.test.ts'],
    passWithNoTests: false,
    reporters: 'default',
  },
});
