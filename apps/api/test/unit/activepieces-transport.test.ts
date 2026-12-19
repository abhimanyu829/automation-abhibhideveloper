import { describe, expect, it } from 'vitest';
import {
  ActivepiecesTransport,
  ACTIVEPIECES_OPERATIONS,
  parseJsonBody,
  redactHeaders,
  type FetchLike,
  type HttpRequestInit,
  type HttpResponseLike,
} from '../../src/integrations/activepieces/activepieces.transport';
import {
  ActivepiecesError,
  errorCodeForStatus,
  isRetryable,
} from '../../src/integrations/activepieces/activepieces.errors';

/**
 * The transport is the only code path that touches the vendor, so these tests concentrate on the
 * ways it could be misused: forwarding an arbitrary path, following a redirect, hanging, or
 * returning an unbounded body.
 */

function response(
  status: number,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): HttpResponseLike {
  return {
    status,
    headers: {
      get(name: string): string | null {
        const found = Object.entries(headers).find(
          ([key]) => key.toLowerCase() === name.toLowerCase(),
        );
        return found === undefined ? null : (found[1] ?? null);
      },
    },
    text: (): Promise<string> => Promise.resolve(body),
  };
}

interface Recorded {
  readonly url: string;
  readonly init: HttpRequestInit;
}

function fakeFetch(impl: (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>): {
  fetchImpl: FetchLike;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  return {
    calls,
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return impl(url, init);
    },
  };
}

function transport(
  fetchImpl: FetchLike,
  overrides: Partial<{ timeoutMs: number; maxResponseBytes: number }> = {},
): ActivepiecesTransport {
  return new ActivepiecesTransport({
    baseUrl: 'https://automation.example.test/',
    timeoutMs: overrides.timeoutMs ?? 5_000,
    maxResponseBytes: overrides.maxResponseBytes ?? 4_096,
    fetchImpl,
  });
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<ActivepiecesError> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ActivepiecesError);
  const error = thrown as ActivepiecesError;
  expect(error.code).toBe(code);
  return error;
}

describe('Activepieces transport', () => {
  it('P5-186 exposes only named operations, so no caller can forward an arbitrary path', () => {
    // The operation list is the allowlist. If a future change adds a URL-shaped string here, this
    // test fails and the reviewer sees why it mattered.
    expect(Object.keys(ACTIVEPIECES_OPERATIONS).sort()).toEqual(['flags', 'health']);
    for (const path of Object.values(ACTIVEPIECES_OPERATIONS)) {
      expect(path.startsWith('/api/v1/')).toBe(true);
      expect(path).not.toMatch(/[?#]|\*/u);
    }
  });

  it('joins the configured origin without a double slash and never follows redirects', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      Promise.resolve(response(200, '{"status":"Healthy"}')),
    );
    await transport(fetchImpl).read('health');
    expect(calls[0]?.url).toBe('https://automation.example.test/api/v1/health');
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('P5-173 refuses a redirect instead of following it to another host', async () => {
    const { fetchImpl } = fakeFetch(() =>
      Promise.resolve(response(302, '', { location: 'https://attacker.example.test/' })),
    );
    const error = await expectCode(
      transport(fetchImpl).read('health'),
      'ACTIVEPIECES_REQUEST_REJECTED',
    );
    expect(error.vendorStatus).toBe(302);
  });

  it('P5-170 maps a timeout to ACTIVEPIECES_TIMEOUT without leaking the abort reason', async () => {
    const { fetchImpl } = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );
    const error = await expectCode(
      transport(fetchImpl, { timeoutMs: 10 }).read('health'),
      'ACTIVEPIECES_TIMEOUT',
    );
    expect(error.message).not.toMatch(/aborted/iu);
  });

  it('maps a network failure to unavailable, not to a request rejection', async () => {
    const { fetchImpl } = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    await expectCode(transport(fetchImpl).read('health'), 'ACTIVEPIECES_UNAVAILABLE');
  });

  it('refuses a body larger than the configured limit, declared up front', async () => {
    const { fetchImpl } = fakeFetch(() =>
      Promise.resolve(response(200, 'x', { 'content-length': '99999' })),
    );
    await expectCode(
      transport(fetchImpl, { maxResponseBytes: 1_024 }).read('flags'),
      'ACTIVEPIECES_REQUEST_REJECTED',
    );
  });

  it('refuses a body larger than the configured limit when the header lies', async () => {
    const { fetchImpl } = fakeFetch(() => Promise.resolve(response(200, 'x'.repeat(5_000))));
    await expectCode(
      transport(fetchImpl, { maxResponseBytes: 1_024 }).read('flags'),
      'ACTIVEPIECES_REQUEST_REJECTED',
    );
  });

  it('keeps the vendor status for logs but strips it from the public shape', async () => {
    const { fetchImpl } = fakeFetch(() =>
      Promise.resolve(response(402, '{"code":"FEATURE_DISABLED"}')),
    );
    const error = await expectCode(
      transport(fetchImpl).read('flags'),
      'ACTIVEPIECES_FEATURE_NOT_LICENSED',
    );
    expect(error.vendorStatus).toBe(402);
    expect(error.toPublic()).not.toHaveProperty('vendorStatus');
    expect(JSON.stringify(error.toPublic())).not.toContain('FEATURE_DISABLED');
  });

  it('turns a malformed body into a stable error rather than throwing a parse error', async () => {
    const { fetchImpl } = fakeFetch(() => Promise.resolve(response(200, '<html>not json</html>')));
    const result = await transport(fetchImpl).read('health');
    let thrown: unknown;
    try {
      parseJsonBody(result.body);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ActivepiecesError);
    expect((thrown as ActivepiecesError).code).toBe('ACTIVEPIECES_UNAVAILABLE');
  });
});

describe('error mapping', () => {
  it('P5-146 distinguishes licence, permission, auth, absence, throttling and outage', () => {
    expect(errorCodeForStatus(401)).toBe('ACTIVEPIECES_AUTH_FAILED');
    expect(errorCodeForStatus(402)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
    expect(errorCodeForStatus(403)).toBe('ACTIVEPIECES_CAPABILITY_UNAVAILABLE');
    expect(errorCodeForStatus(404)).toBe('ACTIVEPIECES_RESOURCE_NOT_FOUND');
    expect(errorCodeForStatus(429)).toBe('ACTIVEPIECES_RATE_LIMITED');
    expect(errorCodeForStatus(500)).toBe('ACTIVEPIECES_UNAVAILABLE');
  });

  it('P5-147 retries only failures that are safe to retry', () => {
    expect(isRetryable('ACTIVEPIECES_TIMEOUT')).toBe(true);
    expect(isRetryable('ACTIVEPIECES_RATE_LIMITED')).toBe(true);
    expect(isRetryable('ACTIVEPIECES_UNAVAILABLE')).toBe(true);
    // Nothing that could create, provision or activate is retried.
    expect(isRetryable('ACTIVEPIECES_FEATURE_NOT_LICENSED')).toBe(false);
    expect(isRetryable('ACTIVEPIECES_AUTH_FAILED')).toBe(false);
    expect(isRetryable('ACTIVEPIECES_REQUEST_REJECTED')).toBe(false);
  });

  it('P5-178 redacts credential headers instead of truncating them', () => {
    const redacted = redactHeaders({
      Authorization: 'Bearer super-secret-token',
      'x-api-key': 'sk_live_abcdef',
      accept: 'application/json',
    });
    expect(redacted['Authorization']).toBe('[redacted]');
    expect(redacted['x-api-key']).toBe('[redacted]');
    expect(redacted['accept']).toBe('application/json');
    expect(JSON.stringify(redacted)).not.toContain('super-secret');
    expect(JSON.stringify(redacted)).not.toContain('sk_live');
  });
});
