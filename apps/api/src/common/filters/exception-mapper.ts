import { API_ERROR_CODES, type ApiErrorCode, type ApiErrorDetail } from '@saas/contracts';
import { ValidationFailedError } from '../errors/validation-failed.error';

/**
 * The closed set of codes a response may carry.
 *
 * `readStructuredBody` reads an exception body that application code controls, so a
 * string there is not proof of membership: the catalogue must be consulted before the
 * value is treated as an `ApiErrorCode` and handed to a client.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>(API_ERROR_CODES);

/** A fully resolved, client-safe error description. */
export interface MappedError {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: readonly ApiErrorDetail[];
}

interface HttpExceptionLike {
  getStatus(): number;
  getResponse(): unknown;
}

function isHttpException(value: unknown): value is HttpExceptionLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { getStatus?: unknown }).getStatus === 'function' &&
    typeof (value as { getResponse?: unknown }).getResponse === 'function'
  );
}

function readStatus(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as {
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const candidates = [record.status, record.statusCode, record.$metadata?.httpStatusCode];
  for (const candidate of candidates) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

/** Maps an HTTP status onto the stable public error code set. */
export function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
    case 422:
      return 'VALIDATION_ERROR';
    case 404:
      return 'NOT_FOUND';
    case 405:
      return 'METHOD_NOT_ALLOWED';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    case 429:
      return 'RATE_LIMITED';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR';
  }
}

const SAFE_MESSAGES: Readonly<Record<number, string>> = {
  400: 'Request validation failed',
  401: 'Authentication required',
  403: 'Access denied',
  404: 'Resource not found',
  405: 'Method not allowed',
  413: 'Request payload exceeds the configured limit',
  415: 'Unsupported content type',
  429: 'Too many requests',
  503: 'Service temporarily unavailable',
};

/** Extracts a structured payload from a Nest HttpException response body. */
function readStructuredBody(body: unknown): {
  message?: string;
  code?: ApiErrorCode;
  details?: readonly ApiErrorDetail[];
} {
  if (typeof body !== 'object' || body === null) {
    return {};
  }
  const record = body as { message?: unknown; code?: unknown; details?: unknown };
  const result: { message?: string; code?: ApiErrorCode; details?: readonly ApiErrorDetail[] } = {};
  if (typeof record.message === 'string' && record.message.length <= 512) {
    result.message = record.message;
  }
  if (typeof record.code === 'string' && KNOWN_ERROR_CODES.has(record.code)) {
    result.code = record.code as ApiErrorCode;
  }
  if (Array.isArray(record.details)) {
    result.details = record.details.filter(
      (detail): detail is ApiErrorDetail =>
        typeof detail === 'object' &&
        detail !== null &&
        typeof (detail as { path?: unknown }).path === 'string' &&
        typeof (detail as { message?: unknown }).message === 'string',
    );
  }
  return result;
}

/**
 * Converts any thrown value into the public error envelope shape.
 *
 * Server-side failures are always collapsed to a generic message: exception
 * text, stack traces, SQL, and driver output are logged, never returned.
 */
export function mapExceptionToError(exception: unknown): MappedError {
  if (exception instanceof ValidationFailedError) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: exception.details,
    };
  }

  if (isHttpException(exception)) {
    const status = exception.getStatus();
    const body = exception.getResponse();
    const structured = readStructuredBody(body);

    if (status >= 500) {
      // The *message* is collapsed for every server-side failure, because it may carry
      // exception text, SQL, or driver output. The *code* is not: it is a member of the
      // public catalogue, chosen by our own code, and several operational outcomes are
      // only distinguishable by it — a mail provider that is not configured must reach
      // the client as `MAIL_UNAVAILABLE`, not as an anonymous 503.
      return {
        status,
        code: structured.code ?? codeForStatus(status),
        message: SAFE_MESSAGES[status] ?? 'Unexpected server error',
      };
    }

    return {
      status,
      code: structured.code ?? codeForStatus(status),
      message: structured.message ?? SAFE_MESSAGES[status] ?? 'Request could not be processed',
      ...(structured.details === undefined ? {} : { details: structured.details }),
    };
  }

  const rawStatus = readStatus(exception);
  if (rawStatus !== undefined) {
    if (rawStatus >= 500) {
      return {
        status: rawStatus,
        code: codeForStatus(rawStatus),
        message: SAFE_MESSAGES[rawStatus] ?? 'Unexpected server error',
      };
    }
    return {
      status: rawStatus,
      code: codeForStatus(rawStatus),
      message: SAFE_MESSAGES[rawStatus] ?? 'Request could not be processed',
    };
  }

  return { status: 500, code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' };
}
