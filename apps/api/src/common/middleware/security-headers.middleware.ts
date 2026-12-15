import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Response hardening headers for the API surface.
 *
 * Applied explicitly (instead of pulling in a header middleware package) so the
 * exact policy is auditable in one small file. The API is a JSON surface, so it
 * needs no CSP of its own; the browser-facing app sets its own CSP.
 */
@Injectable()
export class SecurityHeadersMiddleware implements NestMiddleware {
  constructor(private readonly enableHsts: boolean) {}

  use(_request: Request, response: Response, next: NextFunction): void {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // API responses are never public-cacheable.
    response.setHeader('Cache-Control', 'no-store');

    if (this.enableHsts) {
      // Only sent once a public HTTPS base URL is configured, so a pre-HTTPS
      // deployment can never pin browsers to a non-existent TLS endpoint.
      response.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    next();
  }
}

/**
 * Builds an Express handler bound to the deployment's HSTS decision.
 *
 * HSTS is only sent when a public HTTPS base URL is configured: sending it too
 * early would pin browsers to a TLS endpoint that does not exist yet.
 */
export function createSecurityHeadersMiddleware(options: {
  readonly enableHsts: boolean;
}): RequestHandler {
  const instance = new SecurityHeadersMiddleware(options.enableHsts);
  return (request, response, next) => {
    instance.use(request, response, next);
  };
}
