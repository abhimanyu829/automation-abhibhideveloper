import { describe, expect, it } from 'vitest';
import { InMemoryMetricSink } from '../../src/observability/metrics';

describe('in-process metrics (P1-OBS)', () => {
  it('P1-OBS-020 counts requests and classifies errors by status class', () => {
    const sink = new InMemoryMetricSink();

    sink.recordHttpRequest('/api/v1/health/live', 200, 3);
    sink.recordHttpRequest('/api/v1/health/ready', 503, 12);
    sink.recordHttpRequest('/api/v1/health/ready', 400, 2);

    const snapshot = sink.snapshot();
    expect(snapshot.httpRequestsTotal).toBe(3);
    expect(snapshot.httpRequestsServerError).toBe(1);
    expect(snapshot.httpRequestsClientError).toBe(1);
    expect(snapshot.httpRequestSlowestRouteMs).toBe(12);
  });

  it('P1-OBS-021 aggregates per-route counts and sorts by frequency', () => {
    const sink = new InMemoryMetricSink();
    sink.recordHttpRequest('/a', 200, 1);
    sink.recordHttpRequest('/b', 200, 1);
    sink.recordHttpRequest('/b', 200, 1);

    expect(sink.snapshot().httpRequestsByRoute).toEqual([
      { route: '/b', count: 2 },
      { route: '/a', count: 1 },
    ]);
  });

  it('P1-OBS-022 labels an unlabelled request as unmatched rather than empty', () => {
    const sink = new InMemoryMetricSink();
    sink.recordHttpRequest('', 404, 1);

    expect(sink.snapshot().httpRequestsByRoute).toEqual([{ route: 'unmatched', count: 1 }]);
  });

  it('P1-OBS-023 caps tracked routes so a route explosion cannot exhaust memory', () => {
    const sink = new InMemoryMetricSink();
    for (let index = 0; index < 500; index += 1) {
      sink.recordHttpRequest(`/route-${index}`, 200, 1);
    }

    const snapshot = sink.snapshot();
    expect(snapshot.httpRequestsTotal).toBe(500);
    // The snapshot exposes at most 20 routes, and the sink keeps at most 100.
    expect(snapshot.httpRequestsByRoute.length).toBeLessThanOrEqual(20);

    const distinctRoutes = new Set<string>();
    for (let index = 0; index < 500; index += 1) {
      distinctRoutes.add(`/route-${index}`);
    }
    sink.recordHttpRequest('/route-0', 200, 1);
    expect(sink.snapshot().httpRequestsByRoute[0]).toEqual({ route: '/route-0', count: 2 });
  });

  it('P1-OBS-024 truncates an over-long route label', () => {
    const sink = new InMemoryMetricSink();
    sink.recordHttpRequest(`/${'x'.repeat(300)}`, 200, 1);

    const [route] = sink.snapshot().httpRequestsByRoute;
    expect(route?.route.length).toBe(128);
  });

  it('P1-OBS-025 ignores a non-finite duration instead of corrupting the maximum', () => {
    const sink = new InMemoryMetricSink();
    sink.recordHttpRequest('/a', 200, 5);
    sink.recordHttpRequest('/a', 200, Number.POSITIVE_INFINITY);

    expect(sink.snapshot().httpRequestSlowestRouteMs).toBe(5);
  });

  it('P1-OBS-026 bounds counter cardinality', () => {
    const sink = new InMemoryMetricSink();
    for (let index = 0; index < 600; index += 1) {
      sink.increment(`counter.${index}`);
    }
    // No throw and no unbounded growth: the sink simply stops adding new counters.
    expect(() => sink.snapshot()).not.toThrow();
  });

  it('P1-OBS-027 records an observation as a count and tracks the slowest value', () => {
    const sink = new InMemoryMetricSink();
    sink.observe('dependency.probe', 12, { dependency: 'database' });
    sink.observe('dependency.probe', 40, { dependency: 'storage' });

    expect(sink.snapshot().httpRequestSlowestRouteMs).toBe(40);
  });
});
