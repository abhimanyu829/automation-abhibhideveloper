import { randomUUID } from 'node:crypto';
import type { MetricSink } from '../../observability/metrics';
import type { CapabilityId } from './activepieces.capabilities';
import type { ActivepiecesErrorCode } from './activepieces.errors';

/**
 * Correlation IDs across the adapter boundary, and adapter metrics.
 *
 * Both exist for the same reason (§15): when an operator asks why a customer saw a refusal, they
 * need one identifier that appears in the SaaS log, the audit event, and the vendor-facing record —
 * and they need counters that distinguish "we refused because the licence is absent" from "the
 * vendor was down", because those two numbers belong to two different teams.
 */

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u;

/**
 * Accepts an inbound correlation ID only if it is well formed, and mints one otherwise.
 *
 * The value originates with a client, so it is validated rather than trusted: an unbounded string
 * from a header would end up in log lines (§P5-198).
 */
export function normalizeCorrelationId(candidate: string | null | undefined): string {
  if (typeof candidate === 'string' && CORRELATION_ID_PATTERN.test(candidate)) return candidate;
  return randomUUID();
}

export interface AdapterMetricNames {
  readonly calls: string;
  readonly latency: string;
  readonly licenceDenials: string;
  readonly rateLimited: string;
  readonly timeouts: string;
}

export const ADAPTER_METRICS: AdapterMetricNames = {
  calls: 'activepieces_adapter_calls_total',
  latency: 'activepieces_adapter_latency_ms',
  licenceDenials: 'activepieces_licence_denials_total',
  rateLimited: 'activepieces_rate_limited_total',
  timeouts: 'activepieces_timeouts_total',
};

/**
 * Records adapter outcomes on the existing {@link MetricSink}.
 *
 * Deliberately no metric carries a workspace, tenant or flow ID as a label: unbounded label values
 * are how a metrics backend falls over, and the audit log is the place for per-resource detail.
 */
export class ActivepiecesMetrics {
  private readonly sink: MetricSink;

  constructor(sink: MetricSink) {
    this.sink = sink;
  }

  /** Records one completed call, successful or not. */
  recordCall(outcome: 'ok' | ActivepiecesErrorCode, durationMs: number): void {
    this.sink.increment(ADAPTER_METRICS.calls, { outcome });
    this.sink.observe(ADAPTER_METRICS.latency, durationMs, { outcome });
    if (outcome === 'ACTIVEPIECES_FEATURE_NOT_LICENSED') {
      this.sink.increment(ADAPTER_METRICS.licenceDenials);
    }
    if (outcome === 'ACTIVEPIECES_RATE_LIMITED') {
      this.sink.increment(ADAPTER_METRICS.rateLimited);
    }
    if (outcome === 'ACTIVEPIECES_TIMEOUT') {
      this.sink.increment(ADAPTER_METRICS.timeouts);
    }
  }

  /**
   * Records a refusal that happened *before* any network call.
   *
   * This is the counter that keeps the two failure families apart: a licence denial never touches
   * the vendor, so it must not be counted as a vendor error (§P5-202).
   */
  recordRefusal(capability: CapabilityId, code: ActivepiecesErrorCode): void {
    if (code === 'ACTIVEPIECES_FEATURE_NOT_LICENSED') {
      this.sink.increment(ADAPTER_METRICS.licenceDenials, { capability });
      return;
    }
    this.sink.increment(ADAPTER_METRICS.calls, { outcome: code, capability });
  }
}
