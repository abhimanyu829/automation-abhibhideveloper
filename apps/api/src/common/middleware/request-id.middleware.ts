import { randomUUID } from 'node:crypto';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from '@saas/contracts';
import { runWithRequestContext } from '../logging/request-context';

/**
 * Resolves the correlation id for a request.
 *
 * An inbound id is only trusted when it is a bounded, unambiguous token. This
 * prevents log injection through newline padding, unbounded header abuse, and
 * forged ids that would break correlation. Anything else is replaced.
 */
export function resolveRequestId(inbound: string | readonly string[] | undefined): string {
  const candidate = Array.isArray(inbound) ? inbound[0] : inbound;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const requestId = resolveRequestId(request.headers[REQUEST_ID_HEADER]);

    // Always echo the id actually used, even when the inbound value was replaced.
    response.setHeader(REQUEST_ID_HEADER, requestId);

    runWithRequestContext({ requestId }, () => {
      next();
    });
  }
}

const requestIdMiddlewareInstance = new RequestIdMiddleware();

/**
 * Express-compatible middleware. Stateless, so a single instance is reused for
 * every request instead of being allocated per call.
 */
export const requestIdMiddleware: RequestHandler = (request, response, next) => {
  requestIdMiddlewareInstance.use(request, response, next);
};
