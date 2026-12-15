/**
 * Minimal, dependency-free metrics seam.
 *
 * Phase 1 does not ship a metrics exporter: shipping one would mean either a
 * heavy agent or an unapproved egress destination. Instead the process keeps
 * bounded in-process counters that (a) prove instrumentation is wired and
 * (b) can be read by the sanitized diagnostics endpoint. When OpenTelemetry is
 * enabled in a later phase, `MetricSink` is the single interface to implement;
 * no business module changes.
 */
export interface MetricSink {
  increment(counter: string, labels?: Readonly<Record<string, string>>): void;
  observe(histogram: string, valueMs: number, labels?: Readonly<Record<string, string>>): void;
  snapshot(): MetricsSnapshot;
}

export interface RouteMetric {
  readonly route: string;
  readonly count: number;
}

export interface MetricsSnapshot {
  readonly httpRequestsTotal: number;
  readonly httpRequestsClientError: number;
  readonly httpRequestsServerError: number;
  readonly httpRequestSlowestRouteMs: number | null;
  readonly httpRequestsByRoute: readonly RouteMetric[];
}

/** Hard caps so an unexpected route explosion cannot grow memory without bound. */
const MAX_TRACKED_ROUTES = 100;
const MAX_TRACKED_COUNTERS = 500;

export class InMemoryMetricSink implements MetricSink {
  private httpRequestsTotal = 0;
  private httpRequestsClientError = 0;
  private httpRequestsServerError = 0;
  private slowestRouteMs: number | null = null;
  private readonly routeCounts = new Map<string, number>();
  private readonly counters = new Map<string, number>();

  increment(counter: string, labels?: Readonly<Record<string, string>>): void {
    const key = labels === undefined ? counter : `${counter}|${serializeLabels(labels)}`;
    if (!this.counters.has(key) && this.counters.size >= MAX_TRACKED_COUNTERS) {
      return;
    }
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  observe(histogram: string, valueMs: number, labels?: Readonly<Record<string, string>>): void {
    this.increment(`${histogram}.count`, labels);
    if (Number.isFinite(valueMs) && valueMs >= 0) {
      this.slowestRouteMs =
        this.slowestRouteMs === null ? valueMs : Math.max(this.slowestRouteMs, valueMs);
    }
  }

  /** Records one completed HTTP request. Route labels must be patterns, never raw paths. */
  recordHttpRequest(route: string, statusCode: number, durationMs: number): void {
    this.httpRequestsTotal += 1;
    if (statusCode >= 500) {
      this.httpRequestsServerError += 1;
    } else if (statusCode >= 400) {
      this.httpRequestsClientError += 1;
    }

    const normalizedRoute = route === '' ? 'unmatched' : route.slice(0, 128);
    const existing = this.routeCounts.get(normalizedRoute);
    if (existing !== undefined) {
      this.routeCounts.set(normalizedRoute, existing + 1);
    } else if (this.routeCounts.size < MAX_TRACKED_ROUTES) {
      this.routeCounts.set(normalizedRoute, 1);
    }

    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.slowestRouteMs =
        this.slowestRouteMs === null ? durationMs : Math.max(this.slowestRouteMs, durationMs);
    }
  }

  snapshot(): MetricsSnapshot {
    const routes = [...this.routeCounts.entries()]
      .map(([route, count]) => ({ route, count }))
      .sort((left, right) => right.count - left.count || left.route.localeCompare(right.route))
      .slice(0, 20);

    return {
      httpRequestsTotal: this.httpRequestsTotal,
      httpRequestsClientError: this.httpRequestsClientError,
      httpRequestsServerError: this.httpRequestsServerError,
      httpRequestSlowestRouteMs: this.slowestRouteMs,
      httpRequestsByRoute: routes,
    };
  }
}

function serializeLabels(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(',')
    .slice(0, 256);
}
