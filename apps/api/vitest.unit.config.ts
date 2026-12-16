import { defineConfig } from 'vitest/config';

/**
 * Unit test project: pure logic, no network, no database, no containers.
 * Every test in this project runs on any machine with dependencies installed.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
    restoreMocks: true,
    clearMocks: true,
    reporters: ['default'],
    /**
     * Vitest's 5s default is a *per-test* budget that includes module loading under
     * contention. A test that builds a Nest DI graph (`Test.createTestingModule`) needs to
     * transform the whole module graph the first time it runs, and in a full parallel run
     * that can exceed 5s on a loaded machine even though the test itself passes in well
     * under a second on its own — which is exactly the shape of flake that trains people to
     * ignore red builds. The integration project already allows 30s for the same reason.
     *
     * A test that hangs is still caught: 30s is well beyond any genuine unit assertion.
     */
    testTimeout: 30_000,
  },
});
