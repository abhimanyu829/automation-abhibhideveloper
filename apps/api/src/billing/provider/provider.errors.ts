import { HttpException, HttpStatus } from '@nestjs/common';
import type { ApiErrorCode } from '@saas/contracts';

/**
 * Typed provider errors.
 *
 * The code set is closed. The message is always a fixed string chosen from the code, so a
 * credential, header or raw provider body can never reach a log line or an API response
 * through `error.message`. The same holds for every other way an error is rendered:
 * `cause` is never set, `toString`, `toJSON` and `util.inspect` expose only the code and a
 * validated HTTP status, and the only constructors for failures take a status number, never a
 * body or header bag.
 */
export const PROVIDER_ERROR_CODES = [
  'not_configured',
  'credentials_rejected',
  'timeout',
  'unavailable',
  'rate_limited',
  'request_rejected',
  'not_found',
  'unexpected_response',
  'invalid_signature',
] as const;

export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

const PROVIDER_ERROR_MESSAGES: Readonly<Record<ProviderErrorCode, string>> = {
  not_configured: 'Payment provider is not configured',
  credentials_rejected: 'Payment provider rejected the configured credentials',
  timeout: 'Payment provider request timed out',
  unavailable: 'Payment provider is unavailable',
  rate_limited: 'Payment provider rate limit reached',
  request_rejected: 'Payment provider rejected the request',
  not_found: 'Payment provider resource was not found',
  unexpected_response: 'Payment provider returned an unexpected response',
  invalid_signature: 'Webhook signature is missing or invalid',
};

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/** Only a plain HTTP status in the 100-599 range is kept; anything else becomes null. */
function safeStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  /** HTTP status of the provider response when there was one. Never a body. */
  readonly httpStatus: number | null;

  constructor(code: ProviderErrorCode, httpStatus: number | null = null) {
    // The message comes from a closed table. No `cause` option is ever passed.
    super(PROVIDER_ERROR_MESSAGES[code] ?? PROVIDER_ERROR_MESSAGES.unexpected_response);
    this.name = 'ProviderError';
    this.code = PROVIDER_ERROR_CODES.includes(code) ? code : 'unexpected_response';
    this.httpStatus = safeStatus(httpStatus);
  }

  override toString(): string {
    return `ProviderError [${this.code}]: ${this.message}`;
  }

  toJSON(): { name: string; code: ProviderErrorCode; message: string; httpStatus: number | null } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
    };
  }

  [INSPECT_CUSTOM](): string {
    return `ProviderError { code: '${this.code}', httpStatus: ${String(this.httpStatus)} }`;
  }
}

/** A provider HTTP response that was not a success, reduced to what may be kept. */
export interface ProviderFailureInput {
  readonly status: number;
  /** Accepted so call sites can pass the whole response; deliberately never read. */
  readonly body?: unknown;
  /** Accepted so call sites can pass the whole response; deliberately never read. */
  readonly headers?: unknown;
}

/**
 * Maps a failed provider response to a ProviderError. Only the numeric status is consulted;
 * the body and headers are discarded so they cannot reach a message, log or response.
 */
export function providerErrorFromFailure(failure: ProviderFailureInput): ProviderError {
  const status = safeStatus(failure.status);
  if (status === 401 || status === 403) return new ProviderError('credentials_rejected', status);
  if (status === 404) return new ProviderError('not_found', status);
  if (status === 429) return new ProviderError('rate_limited', status);
  if (status !== null && status >= 500) return new ProviderError('unavailable', status);
  if (status !== null && (status < 200 || status >= 300)) {
    return new ProviderError('request_rejected', status);
  }
  return new ProviderError('unexpected_response', status);
}

/**
 * Maps anything thrown by the transport (fetch, abort, TLS, DNS) to a ProviderError. Only the
 * error's name is read, to tell a timeout from other failures; the message and cause, which can
 * contain URLs or header values, are dropped.
 */
export function providerErrorFromTransport(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const name = error instanceof Error ? error.name : '';
  return new ProviderError(
    name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unavailable',
  );
}

/** Fixed-shape, credential-free fields for a log line. */
export function describeProviderError(error: unknown): {
  code: ProviderErrorCode;
  httpStatus: number | null;
} {
  const safe = error instanceof ProviderError ? error : providerErrorFromTransport(error);
  return { code: safe.code, httpStatus: safe.httpStatus };
}

/**
 * HTTP mapping. `not_configured` is 503 BILLING_NOT_CONFIGURED; every other provider failure is
 * 502 BILLING_PROVIDER_UNAVAILABLE. The response carries a fixed message and no provider detail.
 */
export function providerErrorToHttpException(error: ProviderError): HttpException {
  if (error.code === 'not_configured') {
    return billingRefusal(
      HttpStatus.SERVICE_UNAVAILABLE,
      'BILLING_NOT_CONFIGURED',
      'Billing is not configured',
    );
  }
  return billingRefusal(
    HttpStatus.BAD_GATEWAY,
    'BILLING_PROVIDER_UNAVAILABLE',
    'The payment provider is unavailable',
  );
}

function billingRefusal(status: number, code: ApiErrorCode, message: string): HttpException {
  return new HttpException({ code, message }, status);
}
