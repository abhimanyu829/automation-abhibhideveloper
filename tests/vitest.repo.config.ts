import { defineConfig } from 'vitest/config';

/**
 * Repository-level checks: committed files, scripts, workflows, and documented
 * configuration. No containers, no network, no application process required.
 */
export default defineConfig({
  test: {
    name: 'repo',
    environment: 'node',
    include: ['tests/repo/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
