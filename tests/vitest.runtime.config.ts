import { defineConfig } from 'vitest/config';

/**
 * Runtime checks that need the local Docker Compose stack (and, for the image
 * and recovery suites, a working container engine). Run `pnpm infra:up` and
 * `pnpm db:migrate` first; CI does this in the `integration` job.
 */
export default defineConfig({
  test: {
    name: 'runtime',
    environment: 'node',
    include: ['tests/runtime/**/*.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
