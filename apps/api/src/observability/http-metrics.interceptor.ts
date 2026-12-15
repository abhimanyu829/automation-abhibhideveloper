import {
  Inject,
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from '@nestjs/common';
import { tap, type Observable } from 'rxjs';
import type { Request, Response } from 'express';
import type { InMemoryMetricSink } from './metrics';
import { METRIC_SINK } from './observability.module';

/**
 * Records one metric per completed request.
 *
 * The label is the matched ROUTE PATTERN (e.g. `/api/v1/health/ready`), never
 * the raw path: raw paths contain ids and would create unbounded label
 * cardinality, which is both a memory leak and a way to leak identifiers into
 * a metrics store.
 *
 * Both success and failure paths are recorded, so error rates are visible.
 */
@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  constructor(@Inject(METRIC_SINK) private readonly sink: InMemoryMetricSink) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const startedAt = process.hrtime.bigint();

    const record = (): void => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const matchedRoute = readMatchedRoute(request) ?? 'unmatched';
      this.sink.recordHttpRequest(matchedRoute, response.statusCode, Math.round(durationMs));
    };

    return next.handle().pipe(
      tap({
        next: () => record(),
        error: () => record(),
      }),
    );
  }
}

function readMatchedRoute(request: Request): string | null {
  const route = (request as Request & { route?: { path?: unknown } }).route;
  if (route !== undefined && typeof route.path === 'string' && route.path.length > 0) {
    return route.path;
  }
  return null;
}
