import { Catch, HttpStatus, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Logger } from 'pino';
import type { Request, Response } from 'express';
import { REQUEST_ID_HEADER, apiErrorEnvelopeSchema, type ApiErrorEnvelope } from '@saas/contracts';
import { mapExceptionToError } from './exception-mapper';
import { getRequestId } from '../logging/request-context';
import { toSerializableError } from '../logging/create-logger';

/**
 * The single error boundary for the API.
 *
 * Responsibilities:
 *  - produce the documented `{ error: { code, message, requestId, details? } }`
 *    envelope for every failure,
 *  - keep stack traces, SQL, driver messages, and internal class names out of
 *    the response,
 *  - log the full (redacted) detail server-side together with the request id,
 *  - echo the correlation id so a user-reported failure can be traced.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();

    const requestId = getRequestId() ?? readHeaderValue(response.getHeader(REQUEST_ID_HEADER));
    const mapped = mapExceptionToError(exception);

    const payload: ApiErrorEnvelope = apiErrorEnvelopeSchema.parse({
      error: {
        code: mapped.code,
        message: mapped.message,
        requestId: requestId ?? null,
        ...(mapped.details === undefined ? {} : { details: [...mapped.details] }),
      },
    });

    const logContext = {
      statusCode: mapped.status,
      errorCode: mapped.code,
      method: request.method,
      route: request.path,
    };

    if (mapped.status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error({ ...logContext, err: toSerializableError(exception) }, 'Request failed');
    } else {
      this.logger.warn(logContext, 'Request rejected');
    }

    if (response.headersSent) {
      // Nothing sane can be written now; the failure is already logged.
      return;
    }

    if (requestId !== undefined) {
      response.setHeader(REQUEST_ID_HEADER, requestId);
    }
    response.status(mapped.status).json(payload);
  }
}

function readHeaderValue(
  value: string | number | readonly string[] | undefined,
): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}
