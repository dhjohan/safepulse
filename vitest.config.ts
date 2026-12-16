import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Unit tests run against workspace sources, not built output.
 *
 * CI runs `pnpm test` before `pnpm build`, so a clean checkout has no package
 * `dist`. A source-level test that imports a sibling workspace package would
 * otherwise fail to resolve, even though typecheck and the eventual build both
 * succeed. Aliasing to source keeps unit tests build-free and keeps the built
 * artifacts honest: only `test/integration/**` runs against `dist`.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@safepulse/schema': fileURLToPath(
        new URL('./packages/schema/src/index.ts', import.meta.url),
      ),
      '@safepulse/ledger': fileURLToPath(
        new URL('./packages/ledger/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/src/**/*.test.ts'],
    passWithNoTests: false,
    reporters: 'default',
  },
});
