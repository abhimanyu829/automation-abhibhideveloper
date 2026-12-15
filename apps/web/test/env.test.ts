import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_API_BASE_URL, DEFAULT_API_TIMEOUT_MS, readWebConfig } from '@/lib/env';

describe('web environment configuration (P1-WEB)', () => {
  it('P1-WEB-001 reads the public API configuration', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://api.example.test');
    vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'staging');
    vi.stubEnv('NEXT_PUBLIC_API_TIMEOUT_MS', '5000');

    const config = readWebConfig();

    expect(config.apiBaseUrl).toBe('https://api.example.test');
    expect(config.appEnv).toBe('staging');
    expect(config.apiTimeoutMs).toBe(5000);
    expect(config.apiBaseUrlIsFallback).toBe(false);
  });

  it('P1-WEB-001 falls back to documented defaults when nothing is configured', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_ENV', '');
    vi.stubEnv('NEXT_PUBLIC_API_TIMEOUT_MS', '');
    vi.stubEnv('NODE_ENV', 'development');

    const config = readWebConfig();

    expect(config.apiBaseUrl).toBe(DEFAULT_API_BASE_URL);
    expect(config.apiTimeoutMs).toBe(DEFAULT_API_TIMEOUT_MS);
    expect(config.appEnv).toBe('development');
    expect(config.apiBaseUrlIsFallback).toBe(true);
  });

  it('P1-WEB-001 normalises a trailing slash away', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://api.example.test/');

    expect(readWebConfig().apiBaseUrl).toBe('https://api.example.test');
  });

  it('P1-WEB-001 rejects a non-absolute API base URL', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'api.example.test');

    expect(() => readWebConfig()).toThrow(/absolute URL/);
  });

  it('P1-WEB-001 rejects an API base URL that embeds credentials', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://user:secret@api.example.test');

    expect(() => readWebConfig()).toThrow(/must not embed credentials/);
  });

  it('P1-WEB-001 rejects a query string or fragment in the API base URL', () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://api.example.test?token=abc');

    expect(() => readWebConfig()).toThrow(/query string or fragment/);
  });

  it('P1-WEB-001 rejects an unusable timeout instead of silently disabling it', () => {
    vi.stubEnv('NEXT_PUBLIC_API_TIMEOUT_MS', '999999');
    expect(() => readWebConfig()).toThrow(/between 250 and 60000/);

    vi.stubEnv('NEXT_PUBLIC_API_TIMEOUT_MS', 'not-a-number');
    expect(() => readWebConfig()).toThrow(/between 250 and 60000/);
  });

  it('P1-WEB-001 refuses to build for production without an API base URL', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', '');

    // A production build must never silently point at localhost.
    expect(() => readWebConfig()).toThrow(/must be set for a production build/);
  });

  it('P1-WEB-001 accepts an explicit API URL in a production build', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://api.example.com');

    expect(readWebConfig().apiBaseUrl).toBe('https://api.example.com');
  });

  it('P1-WEB-010 exposes only public, non-sensitive values', () => {
    vi.stubEnv('DATABASE_URL', 'postgres://saas_app:secret@127.0.0.1:55832/saas');
    vi.stubEnv('STORAGE_SECRET_ACCESS_KEY', 'secret-value');
    vi.stubEnv('REDIS_URL', 'redis://:secret@127.0.0.1:56379');

    const config = readWebConfig();
    const serialized = JSON.stringify(config);

    // The browser-visible configuration surface is an explicit allowlist.
    expect(Object.keys(config).sort()).toEqual([
      'apiBaseUrl',
      'apiBaseUrlIsFallback',
      'apiTimeoutMs',
      'appEnv',
    ]);
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('postgres');
  });
});
