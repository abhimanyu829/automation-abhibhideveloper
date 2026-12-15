import { API_V1_PREFIX } from '@saas/contracts';
import type { Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';

/** Prefix of the endpoints that container platforms probe continuously. */
const HEALTH_PATH_PREFIX = `${API_V1_PREFIX}/health`;

/**
 * Emits one structured line per completed request.
 *
 * Why this exists: the request-id middleware attaches `requestId` to every log
 * written while a request is in flight (through AsyncLocalStorage), but nothing
 * was logging the request itself — so a 200 response left no trace and an
 * operator could not correlate "this request" with "these logs". This middleware
 * closes that gap without logging headers, cookies, query strings, or bodies.
 *
 * Level policy:
 *  - `error` for 5xx, `warn` for 4xx — a failing request is never silent;
 *  - `debug` for health probes, so platform probes answering every few seconds
 *    do not dominate production logs (they are still visible with LOG_LEVEL=debug);
 *  - `info` for everything else.
 *
 * The query string is deliberately excluded: it is attacker-controlled and may
 * carry tokens. Only the path, method, status, and duration are recorded.
 */
export function createRequestLoggingMiddleware(logger: Logger): RequestHandler {
  const httpLogger = logger.child({ component: 'http' });

  return (request: Request, response: Response, next): void => {
    const startedAt = process.hrtime.bigint();

    response.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
      const statusCode = response.statusCode;
      const path = request.path;
      const isHealthProbe = path.startsWith(HEALTH_PATH_PREFIX);

      const level: 'error' | 'warn' | 'info' | 'debug' =
        statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : isHealthProbe ? 'debug' : 'info';

      httpLogger[level](
        { method: request.method, path, statusCode, durationMs },
        'request completed',
      );
    });

    next();
  };
}
