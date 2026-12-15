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
  },
});
