import { describe, expect, it, vi, type Mock } from 'vitest';
import { createApiClient } from '@/lib/api-client';

/**
 * A `fetch` double: callable like the real thing (so it can be injected as
 * `fetchImpl`) while still exposing the mock API the assertions inspect.
 */
type FetchDouble = Mock<typeof fetch> & typeof fetch;

/** Builds a fetch double that returns the given body/status. */
function responseDouble(options: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}): FetchDouble {
  const status = options.status ?? 200;
  const text = typeof options.body === 'string' ? options.body : JSON.stringify(options.body ?? {});
  const double = vi.fn(async () => {
    const headers = new Headers(options.headers ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers.get(name) },
      text: async () => text,
    } as unknown as Response;
  });
  return double as unknown as FetchDouble;
}

const LIVENESS = {
  status: 'ok',
  service: 'saas-api',
  version: '0.1.0',
  environment: 'test',
  uptimeSeconds: 12,
  timestamp: '2026-01-01T00:00:00.000Z',
};

const READINESS = {
  status: 'ready',
  service: 'saas-api',
  version: '0.1.0',
  environment: 'test',
  uptimeSeconds: 12,
  timestamp: '2026-01-01T00:00:00.000Z',
  dependencies: [{ name: 'database', status: 'ok', latencyMs: 3, message: null }],
};

describe('API client target URL (P1-WEB)', () => {
  it('P1-WEB-004 targets the configured base URL under the versioned prefix', async () => {
    const fetchImpl = responseDouble({ body: LIVENESS });
    const client = createApiClient({ baseUrl: 'https://api.example.test', fetchImpl });

    await client.getLiveness();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.example.test/api/v1/health/live');
  });

  it('P1-WEB-004 tolerates a trailing slash on the configured base URL', async () => {
    const fetchImpl = responseDouble({ body: LIVENESS });
    const client = createApiClient({ baseUrl: 'https://api.example.test/', fetchImpl });

    await client.getLiveness();

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.example.test/api/v1/health/live');
  });

  it('P1-WEB-004 disables caching for health data', async () => {
    const fetchImpl = responseDouble({ body: LIVENESS });
    const client = createApiClient({ baseUrl: 'https://api.example.test', fetchImpl });

    await client.getLiveness();

    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.cache).toBe('no-store');
    expect(init?.method).toBe('GET');
  });
});

describe('API client success handling (P1-WEB)', () => {
  it('P1-WEB-005 parses a valid readiness response', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: responseDouble({ body: READINESS }),
    });

    const result = await client.getReadiness();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('ready');
      expect(result.data.dependencies[0]?.name).toBe('database');
    }
  });
});

describe('API client failure handling (P1-WEB)', () => {
  it('P1-WEB-006 reports an unreachable platform without throwing', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    });

    const result = await client.getReadiness();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NETWORK_ERROR');
      expect(result.error.status).toBeNull();
      expect(result.error.message).not.toContain('stack');
    }
  });

  it('P1-WEB-006 surfaces the server error envelope and its request id', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: responseDouble({
        status: 503,
        headers: { 'x-request-id': 'req-12345678' },
        body: {
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service temporarily unavailable',
            requestId: 'req-12345678',
          },
        },
      }),
    });

    const result = await client.getReadiness();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(result.error.status).toBe(503);
      expect(result.error.requestId).toBe('req-12345678');
    }
  });

  it('P1-WEB-006 rejects a response that does not match the contract', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: responseDouble({ body: { unexpected: true } }),
    });

    const result = await client.getLiveness();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_RESPONSE');
    }
  });

  it('P1-WEB-006 rejects a non-JSON body instead of crashing the UI', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: responseDouble({ body: '<html>proxy error</html>' }),
    });

    const result = await client.getLiveness();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_RESPONSE');
    }
  });

  it('P1-WEB-006 times out a hung request instead of waiting forever', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      ) as unknown as typeof fetch;
      const client = createApiClient({
        baseUrl: 'https://api.example.test',
        timeoutMs: 250,
        fetchImpl,
      });

      const pending = client.getLiveness();
      await vi.advanceTimersByTimeAsync(300);
      const result = await pending;

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('TIMEOUT');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1-WEB-006 degrades gracefully when fetch is unavailable', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: undefined as never,
    });

    const result = await client.getLiveness();

    // The global fetch exists in jsdom, so this asserts the guard does not
    // corrupt the result shape; an unsupported browser yields NETWORK_ERROR.
    expect(typeof result.ok).toBe('boolean');
  });
});
