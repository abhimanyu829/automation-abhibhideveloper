import { defineConfig } from 'vitest/config';

/**
 * Web unit/component tests.
 *
 * `esbuild.jsx: 'automatic'` means TSX compiles to the React 19 automatic
 * runtime without needing a Babel/React Vite plugin. Tests run in jsdom and
 * never touch the network: the API client is exercised with an injected fetch.
 */
export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
    restoreMocks: true,
    clearMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary'],
      include: ['app/**/*.tsx', 'lib/**/*.ts', 'components/**/*.tsx'],
    },
  },
  resolve: {
    alias: {
      '@': new URL('./', import.meta.url).pathname,
    },
  },
});
