import type { ErrorRequestHandler } from 'express';
import type { Logger } from 'pino';
import { REQUEST_ID_HEADER, apiErrorEnvelopeSchema } from '@saas/contracts';
import { mapExceptionToError } from '../filters/exception-mapper';

/**
 * Express-level error handler for middleware failures that never reach a Nest
 * controller — most importantly body-parser rejections (oversized payload,
 * malformed JSON, unsupported charset).
 *
 * Without this, those failures bypass the Nest exception filter and are rendered
 * by Express's default handler as an HTML error page, which breaks the documented
 * error envelope for exactly the inputs an attacker controls.
 *
 * Only 4xx client errors are handled here; anything unexpected is forwarded so
 * the standard Nest path (and its logging) applies.
 */
export function createBodyParserErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, request, response, next): void => {
    const mapped = mapExceptionToError(error);

    if (mapped.status >= 500) {
      next(error);
      return;
    }

    if (response.headersSent) {
      next(error);
      return;
    }

    const headerValue = response.getHeader(REQUEST_ID_HEADER);
    const requestId =
      typeof headerValue === 'string' && headerValue.length > 0 ? headerValue : null;

    logger.warn(
      {
        errorCode: mapped.code,
        statusCode: mapped.status,
        method: request.method,
        route: request.path,
        contentType: request.headers['content-type'] ?? null,
      },
      'Request rejected before routing',
    );

    const payload = apiErrorEnvelopeSchema.parse({
      error: {
        code: mapped.code,
        message: mapped.message,
        requestId,
      },
    });

    response.status(mapped.status).json(payload);
  };
}
