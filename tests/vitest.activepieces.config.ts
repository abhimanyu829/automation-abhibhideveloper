import { defineConfig } from 'vitest/config';

/**
 * Phase 2 checks against the self-hosted Activepieces deployment.
 *
 * These tests need the stack from `pnpm ap:up` (five healthy containers) and a
 * bootstrapped platform operator. They are deliberately not part of the default
 * `pnpm test` run: Activepieces is a separate system with its own lifecycle, and
 * its retrieval/restore suites restart containers and write backups.
 *
 * Run with `pnpm ap:test`.
 */
export default defineConfig({
  test: {
    name: 'activepieces',
    environment: 'node',
    include: ['tests/activepieces/**/*.test.ts', 'tests/phase3/**/*.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // The suites share one deployment: parallel files would restart containers
    // and mutate the same project while another suite reads it.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
