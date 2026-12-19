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
 */ export function mapExceptionToError(exception: unknown): MappedError {
  if (exception instanceof ValidationFailedError) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: exception.details,
    };
  }

  // Phase 5 vendor refusals are not HTTP-aware on purpose: the adapter and its services are plain
  // TypeScript so they can be unit-tested without a request. The status each code deserves is
  // therefore decided here, once, rather than by whichever layer happened to throw.
  const vendorStatus = vendorStatusFor(exception);
  if (vendorStatus !== null) {
    const refusal = exception as { code: string; message: string };
    return {
      status: vendorStatus,
      code: refusal.code as MappedError['code'],
      message: refusal.message,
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

/**
 * HTTP status for each Phase 5 vendor refusal code.
 *
 * The distinctions are the point of having separate codes: a licence refusal is 403 ("you may not"),
 * a missing project is 409 ("not in a state where this can happen"), and an outage is 503 ("try
 * later"). Turning them all into 500 would make a commercial decision look like a bug.
 */
const VENDOR_CODE_STATUS: Readonly<Record<string, number>> = {
  ACTIVEPIECES_FEATURE_NOT_LICENSED: 403,
  ACTIVEPIECES_CAPABILITY_UNAVAILABLE: 403,
  ACTIVEPIECES_PROJECT_NOT_PROVISIONED: 409,
  ACTIVEPIECES_BINDING_MISMATCH: 409,
  PHASE3_INGRESS_NOT_READY: 409,
  WORKFLOW_ACTIVATION_BLOCKED: 409,
  ACTIVEPIECES_RESOURCE_NOT_FOUND: 404,
  ACTIVEPIECES_REQUEST_REJECTED: 400,
  ACTIVEPIECES_RATE_LIMITED: 429,
  ACTIVEPIECES_VERSION_INCOMPATIBLE: 502,
  ACTIVEPIECES_AUTH_FAILED: 502,
  ACTIVEPIECES_UNAVAILABLE: 503,
  ACTIVEPIECES_TIMEOUT: 504,
};

function vendorStatusFor(exception: unknown): number | null {
  if (!(exception instanceof Error)) {
    return null;
  }
  const code = (exception as { code?: unknown }).code;
  if (typeof code !== 'string') {
    return null;
  }
  const status = VENDOR_CODE_STATUS[code];
  return status === undefined ? null : status;
}
