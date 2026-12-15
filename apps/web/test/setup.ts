import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';

beforeEach(() => {
  // Every test starts from a known, non-production environment. A test that
  // needs production behaviour sets it explicitly.
  vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'test');
  vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'http://127.0.0.1:3001');
  vi.stubEnv('NEXT_PUBLIC_API_TIMEOUT_MS', '8000');
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
