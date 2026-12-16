import { defineConfig } from 'vitest/config';

/**
 * Phase 2 and Phase 3 checks against the self-hosted Activepieces deployment.
 *
 * These tests need the stack from `pnpm ap:up` (healthy containers) and a
 * bootstrapped platform operator. They are deliberately not part of the default
 * `pnpm test` run: Activepieces is a separate system with its own lifecycle, and
 * its retrieval/restore suites restart containers and write backups.
 *
 * Phase 3 suites are organised by concern (workers, execution, queues, webhooks,
 * schedules, security, recovery, load) rather than in one flat directory, because
 * several of them need very different setup — a benchmark loop, a fault injection,
 * or a TLS client — and grouping them keeps those costs next to their subject.
 *
 * Run with `pnpm ap:test`.
 */
export default defineConfig({
  test: {
    name: 'activepieces',
    environment: 'node',
    include: [
      'tests/activepieces/**/*.test.ts',
      'tests/workers/**/*.test.ts',
      'tests/execution/**/*.test.ts',
      'tests/queues/**/*.test.ts',
      'tests/webhooks/**/*.test.ts',
      'tests/schedules/**/*.test.ts',
      'tests/security/**/*.test.ts',
      'tests/recovery/**/*.test.ts',
      'tests/load/**/*.test.ts',
    ],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // The suites share one deployment: parallel files would restart containers
    // and mutate the same project while another suite reads it.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
