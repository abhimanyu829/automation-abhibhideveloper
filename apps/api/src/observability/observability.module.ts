import { Global, Inject, Injectable, Module, type Provider } from '@nestjs/common';
import type { AppConfig } from '../config/parse-env';
import { APP_CONFIG } from '../config/config.module';
import { InMemoryMetricSink } from './metrics';

/** Injection token for the metrics sink (swap for an OTel exporter later). */
export const METRIC_SINK = Symbol('METRIC_SINK');

/**
 * Observability seam for Phase 1.
 *
 * Documents and exposes the metrics/tracing extension point without shipping an
 * unapproved telemetry exporter. `OTEL_ENABLED` currently only records the
 * intent (and is validated at startup); enabling it must be a deliberate,
 * reviewed change because it introduces egress to a collector.
 */
@Injectable()
export class ObservabilityService {
  constructor(
    @Inject(METRIC_SINK) readonly metrics: InMemoryMetricSink,
    @Inject(APP_CONFIG) readonly config: AppConfig,
  ) {}

  /** True when a tracer/exporter is expected to be installed by a later phase. */
  get telemetryEnabled(): boolean {
    return this.config.observability.otelEnabled;
  }

  get collectorConfigured(): boolean {
    return this.config.observability.otlpEndpoint !== null;
  }

  get sampleRatio(): number {
    return this.config.observability.traceSampleRatio;
  }
}

@Global()
@Module({})
export class ObservabilityModule {
  static forRoot(service: ObservabilityService): {
    module: typeof ObservabilityModule;
    global: true;
    providers: Provider[];
    exports: (symbol | typeof ObservabilityService)[];
  } {
    return {
      module: ObservabilityModule,
      global: true,
      providers: [{ provide: ObservabilityService, useValue: service }],
      exports: [ObservabilityService],
    };
  }
}

/** Builds the default Phase 1 observability stack. */
export function createObservabilityService(config: AppConfig): {
  service: ObservabilityService;
  sink: InMemoryMetricSink;
} {
  const sink = new InMemoryMetricSink();
  return { service: new ObservabilityService(sink, config), sink };
}
