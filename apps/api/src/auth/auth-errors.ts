import { HttpException, HttpStatus } from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';

/**
 * The refusal vocabulary of the authentication surface.
 *
 * One place builds every rejection so the public envelope stays consistent and so no
 * caller ever reaches for `new UnauthorizedException('wrong password')` — a message like
 * that turns an error body into an account-enumeration oracle (LOG-016).
 *
 * Two rules hold for every factory below:
 *
 *  - the HTTP body carries a stable `code` and a fixed, non-committal message; the
 *    machine-readable cause is repeated in `details`, which is the only structured path
 *    the exception filter forwards to the client;
 *  - nothing here ever receives, accepts or echoes the submitted credential, token or
 *    code. The factories take reason *labels*, never values.
 *
 * The status codes are chosen so a client can branch without parsing text: 401 when the
 * caller is not (or no longer) authenticated, 403 when it is authenticated but the
 * account state forbids the action, 400 for a malformed one-time token, 429 for a
 * rate-limit refusal, 503 when a dependency needed to complete the operation is down.
 */

/** A detail entry carrying a machine-readable cause. */
function reasonDetail(path: string, reason: string): ApiErrorDetail {
  return { path, message: reason.slice(0, 512) };
}

function refusal(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: readonly ApiErrorDetail[],
): HttpException {
  return new HttpException(
    { code, message, ...(details === undefined ? {} : { details: [...details] }) },
    status,
  );
}

/** No usable session cookie was presented. */
export function unauthenticated(reason: string): HttpException {
  return refusal(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Authentication required', [
    reasonDetail('session', reason),
  ]);
}

/**
 * The presented session existed but is over: expired, revoked, or the account is no
 * longer usable. Kept distinct from `UNAUTHENTICATED` so the browser client knows to
 * drop its cookie instead of treating this as "never signed in".
 */
export function sessionExpired(reason: string): HttpException {
  return refusal(
    HttpStatus.UNAUTHORIZED,
    'SESSION_EXPIRED',
    'Your session has ended; sign in again',
    [reasonDetail('session', reason)],
  );
}

/**
 * Wrong password, unknown account, or an account with no local credential.
 *
 * One answer for every case: distinguishing them is the enumeration oracle this code
 * exists to avoid (LOG-016, LOG-031).
 */
export function invalidCredentials(): HttpException {
  return refusal(HttpStatus.UNAUTHORIZED, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
}

/** Correct credentials, but the address has not been confirmed yet. */
export function emailUnverified(): HttpException {
  return refusal(
    HttpStatus.FORBIDDEN,
    'EMAIL_UNVERIFIED',
    'Verify your email address before signing in',
  );
}

/** Correct credentials, but the account is suspended or awaiting deletion. */
export function accountSuspended(): HttpException {
  return refusal(HttpStatus.FORBIDDEN, 'ACCOUNT_SUSPENDED', 'This account is not available');
}

/** A second factor is outstanding on this session. */
export function mfaRequired(reason = 'mfa_challenge_incomplete'): HttpException {
  return refusal(HttpStatus.FORBIDDEN, 'MFA_REQUIRED', 'Complete the second-factor challenge', [
    reasonDetail('mfa', reason),
  ]);
}

/** A TOTP code or recovery code that did not verify. Never says which one was tried. */
export function mfaInvalid(reason = 'code_invalid'): HttpException {
  return refusal(HttpStatus.BAD_REQUEST, 'MFA_INVALID', 'That code is not valid', [
    reasonDetail('mfa', reason),
  ]);
}

/** A one-time token that is unknown, expired, already consumed or superseded. */
export function oneTimeTokenInvalid(kind: 'verification' | 'reset', reason: string): HttpException {
  return refusal(
    HttpStatus.BAD_REQUEST,
    'VALIDATION_ERROR',
    kind === 'verification'
      ? 'This verification link is invalid or has expired'
      : 'This password reset link is invalid or has expired',
    [reasonDetail('token', reason)],
  );
}

/**
 * A rate-limit refusal.
 *
 * `retryAfterSeconds` travels in `details` rather than as a `Retry-After` header because
 * the refusal is thrown from a service that holds no response object; the value is
 * still machine-readable, which is what the header is for.
 */
export function rateLimited(retryAfterSeconds: number): HttpException {
  const seconds = Math.max(1, Math.trunc(retryAfterSeconds));
  return refusal(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', 'Too many requests', [
    reasonDetail('retry_after_seconds', String(seconds)),
  ]);
}

/**
 * The mail transport could not deliver the message.
 *
 * Reporting success here would be the one lie this port exists to prevent: nothing
 * retries a message the API claimed to have sent (MAIL_UNAVAILABLE).
 */
export function mailUnavailable(): HttpException {
  return refusal(
    HttpStatus.SERVICE_UNAVAILABLE,
    'MAIL_UNAVAILABLE',
    'Email could not be sent right now; try again later',
  );
}

/** A dependency required to complete the operation is not answering. */
export function dependencyUnavailable(reason: string): HttpException {
  return refusal(
    HttpStatus.SERVICE_UNAVAILABLE,
    'SERVICE_UNAVAILABLE',
    'This action is temporarily unavailable',
    [reasonDetail('dependency', reason)],
  );
}

/** A session id that does not belong to the caller (or does not exist). */
export function sessionNotFound(): HttpException {
  return refusal(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Resource not found');
}

/** A step-up proof (password or second factor) that did not verify. */
export function stepUpRequired(reason: string): HttpException {
  return refusal(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Confirm your identity to continue', [
    reasonDetail('step_up', reason),
  ]);
}
