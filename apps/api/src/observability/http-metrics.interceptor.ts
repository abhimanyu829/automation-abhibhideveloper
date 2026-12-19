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
import type { AlertService } from './alert.service';
import { ThresholdWindow } from './event-window';

const SERVER_ERROR_THRESHOLD = 10;
const SERVER_ERROR_WINDOW_MS = 60_000;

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
  private readonly serverErrors = new ThresholdWindow(
    SERVER_ERROR_THRESHOLD,
    SERVER_ERROR_WINDOW_MS,
  );

  constructor(
    @Inject(METRIC_SINK) private readonly sink: InMemoryMetricSink,
    private readonly alerts?: AlertService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const startedAt = process.hrtime.bigint();

    const record = (failure?: unknown): void => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const matchedRoute = readMatchedRoute(request) ?? 'unmatched';
      this.sink.recordHttpRequest(matchedRoute, response.statusCode, Math.round(durationMs));
      this.noteServerError(
        failure === undefined ? response.statusCode : statusOfFailure(failure),
        response,
      );
    };

    return next.handle().pipe(
      tap({
        next: () => record(),
        error: (failure: unknown) => record(failure ?? 500),
      }),
    );
  }

  /**
   * Counts responses with status 500 or above and raises API_ERROR_RATE at the threshold. Alert
   * failures are contained inside AlertService.raise, so this never affects the response.
   */
  private noteServerError(status: number, response: Response): void {
    if (this.alerts === undefined || status < 500) {
      return;
    }
    if (this.serverErrors.record(Date.now())) {
      const header = response.getHeader?.('x-request-id');
      void this.alerts.raise({
        code: 'API_ERROR_RATE',
        severity: 'critical',
        component: 'api',
        correlationId: typeof header === 'string' ? header : undefined,
      });
    }
  }
}

function statusOfFailure(failure: unknown): number {
  const candidate = (failure as { getStatus?: unknown } | null)?.getStatus;
  if (typeof candidate === 'function') {
    const status = (candidate as () => unknown).call(failure);
    if (typeof status === 'number') {
      return status;
    }
  }
  return 500;
}

function readMatchedRoute(request: Request): string | null {
  const route = (request as Request & { route?: { path?: unknown } }).route;
  if (route !== undefined && typeof route.path === 'string' && route.path.length > 0) {
    return route.path;
  }
  return null;
}
