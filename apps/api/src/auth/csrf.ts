import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type CustomDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';
import { APP_CONFIG } from '../config/config.module';
import { digestsEqual, hashSecret } from './secret';
import { readCsrfSecret } from './cookies';

/**
 * Cross-site request forgery defence for the browser-facing, cookie-authenticated surface.
 *
 * Two independent checks, because either one alone is bypassable:
 *
 *  1. Origin validation. The browser attaches `Origin` to every state-changing request and
 *     page scripts cannot forge it, so a request from an unlisted origin did not come from
 *     the platform's UI.
 *  2. Double-submit token bound to the session. The cookie value must equal the header
 *     value *and* its hash must equal the hash stored on the server-side session record.
 *
 * Why the session binding is not optional: a plain double-submit check is defeated by an
 * attacker who can write cookies on the victim's host (a sibling subdomain, a
 * man-in-the-middle on plain HTTP, or a subdomain takeover). They plant a CSRF cookie with
 * a value they chose and send a same-origin form that echoes it in the header; cookie and
 * header match, yet the request is theirs. Comparing `hashSecret(cookie)` with the hash
 * recorded when the session was created makes a planted cookie useless: the attacker
 * cannot read the real session's CSRF secret, and cannot predict the hash of one.
 *
 * This guard is mounted only on the browser-facing, cookie-authenticated routes. It is
 * deliberately absent from machine-to-machine and webhook endpoints: those carry no
 * browser headers at all and are authenticated by signature or bearer token, so
 * `verifyOrigin` would (correctly) refuse them here.
 */

/** Header the browser client echoes the CSRF cookie value in. */
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** Metadata key read by the guard to honour `@SkipCsrf()`. */
export const SKIP_CSRF_METADATA_KEY = 'auth:skip-csrf';

/**
 * The public error code for a refused request.
 *
 * `API_ERROR_CODES` is a readonly tuple, not a keyed object, so the code is written as a
 * literal here and checked against the `ApiErrorCode` union by the compiler. Spelling it
 * through the tuple (`API_ERROR_CODES.FORBIDDEN`) would be `undefined` at runtime.
 */
const FORBIDDEN: ApiErrorCode = 'FORBIDDEN';

/** Methods that change state, and therefore need both checks. */
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Origin of the request could not be established or is not allowlisted. */
export type OriginFailureReason = 'missing' | 'not_allowed';

/** Result of the origin check. Never carries the supplied value. */
export type OriginVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: OriginFailureReason };

/** Which of the three CSRF inputs failed. Never carries the supplied value. */
export type CsrfFailureReason =
  'missing_cookie' | 'missing_header' | 'mismatch' | 'session_mismatch';

/** Result of the double-submit check. Never carries the supplied value. */
export type CsrfVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: CsrfFailureReason };

/** Inputs of the double-submit check. Absent values are `null` (`undefined` is accepted). */
export interface CsrfCheckInput {
  readonly cookieSecret: string | null | undefined;
  readonly headerSecret: string | null | undefined;
  readonly sessionCsrfSecretHash: string | null | undefined;
}

/** Inputs of the origin check. */
export interface OriginCheckInput {
  readonly origin: string | null | undefined;
  readonly referer: string | null | undefined;
  readonly allowedOrigins: readonly string[];
}

/** Trims a header value and maps an empty one to `null`. */
function presentValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Verifies cookie, header and the session-bound hash together.
 *
 * Values are compared through their SHA-256 digests so the comparison is constant time and
 * length-independent (`digestsEqual` refuses mismatched lengths; hashing first keeps that
 * from leaking the length of a token).
 */
export function verifyCsrf(input: CsrfCheckInput): CsrfVerdict {
  const cookieSecret = presentValue(input.cookieSecret);
  if (cookieSecret === null) {
    return { ok: false, reason: 'missing_cookie' };
  }
  const headerSecret = presentValue(input.headerSecret);
  if (headerSecret === null) {
    return { ok: false, reason: 'missing_header' };
  }

  const cookieHash = hashSecret(cookieSecret);
  // Double submit: the browser was only able to echo the cookie value if it could read
  // it, which a cross-site request cannot do.
  if (!digestsEqual(cookieHash, hashSecret(headerSecret))) {
    return { ok: false, reason: 'mismatch' };
  }

  // Session binding: without this, a cookie the attacker planted would satisfy the check
  // above. A session that has not recorded a hash yet cannot pass.
  const sessionCsrfSecretHash = presentValue(input.sessionCsrfSecretHash);
  if (sessionCsrfSecretHash === null) {
    return { ok: false, reason: 'session_mismatch' };
  }
  if (!digestsEqual(cookieHash, sessionCsrfSecretHash)) {
    return { ok: false, reason: 'session_mismatch' };
  }

  return { ok: true };
}

/**
 * Reduces a URL to a comparable `scheme://host:port` tuple.
 *
 * `URL` already lowercases the host, applies IDNA mapping and drops a default port, so
 * `https://App.Example.com:443/` and `https://app.example.com` collapse to the same value.
 * Anything that is not an absolute http(s) URL — including the literal `null` a sandboxed
 * document sends — yields `null` and is refused by the caller.
 */
function normaliseOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  // Credentials in an origin are never legitimate and would compare confusingly.
  if (url.username !== '' || url.password !== '') {
    return null;
  }
  const port = url.port === '' ? '' : `:${url.port}`;
  // Path, query and fragment are dropped: only the origin tuple participates, which also
  // makes `Referer` (which carries a full path) usable as a fallback.
  return `${url.protocol}//${url.hostname}${port}`;
}

/**
 * Verifies that the request came from an allowlisted origin.
 *
 * `Origin` is preferred because a browser sets it and page scripts cannot override it.
 * `Referer` is the fallback for clients that omit `Origin`; when neither is usable the
 * request is refused, not allowed — a request with no browser origin information has no
 * business invoking a cookie-authenticated mutation.
 */
export function verifyOrigin(input: OriginCheckInput): OriginVerdict {
  const origin = presentValue(input.origin);
  const referer = presentValue(input.referer);
  if (origin === null && referer === null) {
    return { ok: false, reason: 'missing' };
  }

  // The Origin header wins when present: it is the authoritative value and an attacker
  // who could strip it would still be left with the Referer check below.
  const candidate = normaliseOrigin(origin ?? referer ?? '');
  if (candidate === null) {
    return { ok: false, reason: 'not_allowed' };
  }

  for (const allowed of input.allowedOrigins) {
    // A wildcard entry is deliberately not honoured. It exists in development to relax
    // CORS, but treating it as "any origin may mutate state" would remove this defence
    // exactly where developers test the real flow. An unlisted literal simply never
    // matches.
    if (normaliseOrigin(allowed) === candidate) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'not_allowed' };
}

/**
 * `@SkipCsrf()` — opt out of the double-submit check for endpoints that cannot have one.
 *
 * Login and registration run before a session exists, so there is no session-bound hash to
 * compare against and the token check could only ever fail. The origin check still runs:
 * a cross-site login attempt is a real attack (login CSRF), and the browser supplies an
 * `Origin` header even then.
 */
export function SkipCsrf(): CustomDecorator<string> {
  return SetMetadata(SKIP_CSRF_METADATA_KEY, true);
}

/**
 * The configuration slice the guard depends on.
 *
 * Structural, so tests can pass a fixture; the validated `AppConfig` is assignable to it.
 */
export interface CsrfGuardConfig {
  readonly auth: { readonly csrfCookieName: string };
  readonly api: { readonly allowedOrigins: readonly string[] };
}

/** Reads a single request header, refusing an ambiguous multi-valued header. */
function readHeader(request: unknown, name: string): string | undefined {
  if (typeof request !== 'object' || request === null) {
    return undefined;
  }
  const headers = (request as { headers?: unknown }).headers;
  if (typeof headers !== 'object' || headers === null) {
    return undefined;
  }
  const value = (headers as Record<string, unknown>)[name];
  if (typeof value === 'string') {
    return value;
  }
  // A repeated header arrives as an array. Two different token values are ambiguous, so
  // the value is treated as absent rather than picking one of them.
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}

/** Reads the HTTP method, defaulting to something that is not treated as safe. */
function readMethod(request: unknown): string {
  if (typeof request !== 'object' || request === null) {
    return '';
  }
  const method = (request as { method?: unknown }).method;
  return typeof method === 'string' ? method.toUpperCase() : '';
}

/** Reads the session's CSRF hash, set by the authentication guard. */
function readSessionCsrfHash(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) {
    return null;
  }
  const auth = (request as { auth?: unknown }).auth;
  if (typeof auth !== 'object' || auth === null) {
    return null;
  }
  const hash = (auth as { csrfSecretHash?: unknown }).csrfSecretHash;
  return typeof hash === 'string' && hash.trim() !== '' ? hash : null;
}

/**
 * Builds the rejection.
 *
 * Only a machine-readable reason is included — never the supplied token, which would turn
 * a rejected request into a token disclosure. The reason is repeated in `details` because
 * the API exception filter forwards `code`, `message` and `details` into the public
 * `{ error: { ... } }` envelope and drops unknown top-level fields, so `details` is the
 * path that actually reaches the client.
 */
function forbiddenException(
  scope: 'origin' | 'csrf',
  reason: OriginFailureReason | CsrfFailureReason,
): ForbiddenException {
  const detail: ApiErrorDetail = { path: scope, message: reason };
  return new ForbiddenException({
    code: FORBIDDEN,
    message:
      scope === 'origin' ? 'Request origin is not allowed' : 'Request blocked: CSRF check failed',
    reason,
    details: [detail],
  });
}

/**
 * Guard for state-changing requests on the cookie-authenticated surface.
 *
 * Safe methods (`GET`, `HEAD`, `OPTIONS`) pass: they are not supposed to mutate state, and
 * requiring a token for them would break plain navigation and preflight requests.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    // Injected by explicit token, like every other dependency in this repository: the test
    // transform does not emit `design:paramtypes`, so a bare class-typed parameter arrives
    // `undefined` and every state-changing request would then throw instead of being checked.
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: CsrfGuardConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<unknown>();

    if (!STATE_CHANGING_METHODS.has(readMethod(request))) {
      return true;
    }

    // Origin is checked first and unconditionally: it needs no session, so a request that
    // did not come from the platform's origin is refused before any token is examined.
    const originVerdict = verifyOrigin({
      origin: readHeader(request, 'origin'),
      referer: readHeader(request, 'referer'),
      allowedOrigins: this.config.api.allowedOrigins,
    });
    if (!originVerdict.ok) {
      throw forbiddenException('origin', originVerdict.reason);
    }

    if (this.isCsrfSkipped(context)) {
      return true;
    }

    const csrfVerdict = verifyCsrf({
      cookieSecret: readCsrfSecret(readHeader(request, 'cookie'), this.config.auth.csrfCookieName),
      headerSecret: readHeader(request, CSRF_HEADER_NAME),
      // Absent until an authentication guard has loaded the session; `verifyCsrf` reports
      // that as `session_mismatch` rather than allowing the request.
      sessionCsrfSecretHash: readSessionCsrfHash(request),
    });
    if (!csrfVerdict.ok) {
      throw forbiddenException('csrf', csrfVerdict.reason);
    }

    return true;
  }

  /** Handler-level `@SkipCsrf()` wins over a class-level one, hence `getAllAndOverride`. */
  private isCsrfSkipped(context: ExecutionContext): boolean {
    return (
      this.reflector.getAllAndOverride<boolean>(SKIP_CSRF_METADATA_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }
}
