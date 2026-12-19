import { describe, expect, it } from 'vitest';
import {
  backoffDelayMs,
  DEFAULT_RETRY_POLICY,
  withReadRetries,
  type RetryPolicy,
} from '../../src/integrations/activepieces/activepieces.retry';
import {
  clampPageSize,
  collectPages,
  DEFAULT_PAGINATION_LIMITS,
} from '../../src/integrations/activepieces/activepieces.pagination';
import { ActivepiecesError } from '../../src/integrations/activepieces/activepieces.errors';
import {
  ActivepiecesMetrics,
  ADAPTER_METRICS,
  normalizeCorrelationId,
} from '../../src/integrations/activepieces/activepieces.observability';
import type { MetricSink, MetricsSnapshot } from '../../src/observability/metrics';

/**
 * Stage 5.2: bounded retry, bounded pagination, and instrumentation that keeps licence denials and
 * vendor outages countable as different things.
 */

const FAST_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 10,
  maxDelayMs: 20,
  deadlineMs: 1_000,
};

function fixedError(
  code: ConstructorParameters<typeof ActivepiecesError>[0],
  retryAfterMs?: number,
): ActivepiecesError {
  return new ActivepiecesError(
    code,
    'vendor said no',
    retryAfterMs === undefined ? {} : { retryAfterMs },
  );
}

describe('retry policy', () => {
  it('P5-220 retries a timeout and then succeeds', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await withReadRetries(
      () => {
        attempts += 1;
        return attempts < 3
          ? Promise.reject(fixedError('ACTIVEPIECES_TIMEOUT'))
          : Promise.resolve('ok');
      },
      FAST_POLICY,
      {
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
        random: () => 0.5,
      },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(delays).toHaveLength(2);
  });

  it('never retries a licence denial or an auth failure', async () => {
    for (const code of [
      'ACTIVEPIECES_FEATURE_NOT_LICENSED',
      'ACTIVEPIECES_AUTH_FAILED',
      'ACTIVEPIECES_REQUEST_REJECTED',
    ] as const) {
      let attempts = 0;
      await expect(
        withReadRetries(
          () => {
            attempts += 1;
            return Promise.reject(fixedError(code));
          },
          FAST_POLICY,
          { sleep: () => Promise.resolve(), random: () => 0 },
        ),
      ).rejects.toMatchObject({ code });
      expect(attempts, `${code} must not be retried`).toBe(1);
    }
  });

  it('P5-169 stops at the attempt limit and rethrows the last error', async () => {
    let attempts = 0;
    await expect(
      withReadRetries(
        () => {
          attempts += 1;
          return Promise.reject(fixedError('ACTIVEPIECES_UNAVAILABLE'));
        },
        FAST_POLICY,
        { sleep: () => Promise.resolve(), random: () => 0 },
      ),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_UNAVAILABLE' });
    expect(attempts).toBe(FAST_POLICY.maxAttempts);
  });

  it('does not sleep past the deadline', async () => {
    let clock = 0;
    const delays: number[] = [];
    await expect(
      withReadRetries(
        () => Promise.reject(fixedError('ACTIVEPIECES_UNAVAILABLE')),
        { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1_000, deadlineMs: 150 },
        {
          now: () => clock,
          random: () => 1,
          sleep: (ms) => {
            delays.push(ms);
            clock += ms;
            return Promise.resolve();
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_UNAVAILABLE' });
    // Every wait stayed within what was left of the budget.
    expect(delays.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(150);
  });

  it('honours a vendor Retry-After hint without exceeding the cap', async () => {
    const delays: number[] = [];
    let attempts = 0;
    await withReadRetries(
      () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(fixedError('ACTIVEPIECES_RATE_LIMITED', 500))
          : Promise.resolve('ok');
      },
      { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 100, deadlineMs: 5_000 },
      {
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
        random: () => 0,
      },
    );
    // The hint (500) exceeds maxDelayMs (100), so the cap wins: a vendor cannot make us stall.
    expect(delays).toEqual([100]);
  });

  it('produces jittered delays that never exceed the cap', () => {
    const delays = [0, 0.25, 0.5, 0.99].map((random) =>
      backoffDelayMs(3, DEFAULT_RETRY_POLICY, () => random),
    );
    for (const delay of delays) {
      expect(delay).toBeLessThanOrEqual(DEFAULT_RETRY_POLICY.maxDelayMs);
      expect(delay).toBeGreaterThanOrEqual(0);
    }
    // Full jitter means two callers do not wait the same amount.
    expect(new Set(delays).size).toBeGreaterThan(1);
  });
});

describe('pagination bounds', () => {
  it('clamps a large page size instead of failing the request', () => {
    expect(clampPageSize(1_000)).toBe(100);
    expect(clampPageSize(undefined)).toBe(DEFAULT_PAGINATION_LIMITS.pageSize);
  });

  it('refuses a page size that indicates a bug', () => {
    expect(() => clampPageSize(0)).toThrow(ActivepiecesError);
    expect(() => clampPageSize(2.5)).toThrow(ActivepiecesError);
  });

  it('follows a cursor chain to its end', async () => {
    const pages: Record<string, readonly string[]> = { start: ['a', 'b'], second: ['c'] };
    const items = await collectPages(async (request) => {
      const key = request.cursor ?? 'start';
      return { items: pages[key] ?? [], nextCursor: key === 'start' ? 'second' : null };
    });
    expect(items).toEqual(['a', 'b', 'c']);
  });

  it('refuses an endless cursor chain at the page limit', async () => {
    let calls = 0;
    await expect(
      collectPages(async () => {
        calls += 1;
        return { items: [], nextCursor: `cursor-${String(calls)}` };
      }),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_REQUEST_REJECTED' });
    expect(calls).toBe(DEFAULT_PAGINATION_LIMITS.maxPages);
  });

  it('refuses a cursor cycle rather than looping forever', async () => {
    await expect(
      collectPages(async () => ({ items: [], nextCursor: 'same' })),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_REQUEST_REJECTED' });
  });

  it('refuses a result set larger than the caller may hold', async () => {
    await expect(
      collectPages(async () => ({ items: ['x', 'x', 'x', 'x'], nextCursor: null }), {
        limits: { pageSize: 4, maxPages: 2, maxItems: 3 },
      }),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_REQUEST_REJECTED' });
  });
});

/**
 * A recording sink. The Phase 1 in-memory sink keeps counters privately (its snapshot is about HTTP
 * routes), so asserting our instrumentation means observing the calls we make, which is the
 * contract we actually own.
 */
function recordingSink(): {
  sink: MetricSink;
  increments: { counter: string; labels: Readonly<Record<string, string>> | undefined }[];
  observations: {
    histogram: string;
    valueMs: number;
    labels: Readonly<Record<string, string>> | undefined;
  }[];
} {
  const increments: { counter: string; labels: Readonly<Record<string, string>> | undefined }[] =
    [];
  const observations: {
    histogram: string;
    valueMs: number;
    labels: Readonly<Record<string, string>> | undefined;
  }[] = [];
  const empty: MetricsSnapshot = {
    httpRequestsTotal: 0,
    httpRequestsClientError: 0,
    httpRequestsServerError: 0,
    httpRequestSlowestRouteMs: null,
    httpRequestsByRoute: [],
  };
  return {
    increments,
    observations,
    sink: {
      increment: (counter, labels) => {
        increments.push({ counter, labels });
      },
      observe: (histogram, valueMs, labels) => {
        observations.push({ histogram, valueMs, labels });
      },
      snapshot: () => empty,
    },
  };
}

describe('correlation IDs and metrics', () => {
  it('keeps a well-formed inbound correlation ID and mints one otherwise', () => {
    expect(normalizeCorrelationId('req-abc-123')).toBe('req-abc-123');
    expect(normalizeCorrelationId('short')).not.toBe('short');
    expect(normalizeCorrelationId('bad value with spaces')).toMatch(/^[0-9a-f-]{36}$/u);
    expect(normalizeCorrelationId(undefined)).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('counts a licence denial separately from a vendor outage', () => {
    const { sink, increments } = recordingSink();
    const metrics = new ActivepiecesMetrics(sink);

    metrics.recordRefusal('embed_session', 'ACTIVEPIECES_FEATURE_NOT_LICENSED');
    metrics.recordCall('ACTIVEPIECES_UNAVAILABLE', 12);
    metrics.recordCall('ok', 8);

    const licenceDenials = increments.filter(
      (entry) => entry.counter === ADAPTER_METRICS.licenceDenials,
    );
    expect(licenceDenials).toHaveLength(1);
    expect(licenceDenials[0]?.labels?.['capability']).toBe('embed_session');

    // The outage is a call outcome with its own code, never a licence denial.
    const outcomes = increments
      .filter((entry) => entry.counter === ADAPTER_METRICS.calls)
      .map((entry) => entry.labels?.['outcome']);
    expect(outcomes).toEqual(['ACTIVEPIECES_UNAVAILABLE', 'ok']);
    expect(
      increments.some(
        (entry) =>
          entry.counter === ADAPTER_METRICS.licenceDenials &&
          entry.labels?.['capability'] === undefined,
      ),
    ).toBe(false);
  });

  it('records latency without labelling it with a resource identifier', () => {
    const { sink, observations } = recordingSink();
    new ActivepiecesMetrics(sink).recordCall('ok', 4);
    const latency = observations.find((entry) => entry.histogram === ADAPTER_METRICS.latency);
    expect(latency?.valueMs).toBe(4);
    expect(JSON.stringify(latency)).not.toMatch(/tenant|workspace|flow_id|embed_session/iu);
  });
});
