import { defineConfig } from 'vitest/config';

/**
 * Integration test project: exercises the real local infrastructure started by
 * `pnpm infra:up` (PostgreSQL, Redis, S3-compatible storage).
 *
 * These tests are NOT mocked. A skipped or unreachable dependency must fail the
 * run rather than be silently downgraded, so nothing here is conditional on
 * availability.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    reporters: ['default'],
  },
});
