import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { unauthenticated } from './auth-errors';
import type { AuthLevel } from './session.service';

/**
 * The authenticated caller, as every later layer sees it.
 *
 * `AuthGuard` is the only writer: it validates the session cookie and attaches this
 * object to the request. Controllers and services read it, and `CsrfGuard` reads
 * `csrfSecretHash` from it to bind the double-submit token to the server-side session.
 *
 * The object is frozen and installed as a non-writable, non-configurable property on
 * purpose. Handler code runs in the same process as the guard, so an unfrozen property
 * would let any later middleware, interceptor or controller quietly rewrite `userId` or
 * upgrade `authLevel` — exactly the privilege confusion a request context exists to
 * prevent.
 */

/** The verified identity behind a request. */
export interface AuthContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly authLevel: AuthLevel;
  /** SHA-256 of the CSRF secret recorded with the session. Never the secret itself. */
  readonly csrfSecretHash: string;
}

/** Property name the context is installed under. Express leaves this one unclaimed. */
export const AUTH_CONTEXT_PROPERTY = 'auth';

/** The parts of an Express request this module reads. */
interface ReadableRequest {
  readonly headers?: unknown;
  readonly ip?: unknown;
  readonly socket?: { readonly remoteAddress?: unknown };
  readonly auth?: unknown;
}

function asReadableRequest(request: unknown): ReadableRequest | null {
  return typeof request === 'object' && request !== null ? (request as ReadableRequest) : null;
}

/**
 * Installs the context on the request.
 *
 * Throws rather than silently doing nothing when the argument is not a request object:
 * a guard that "succeeded" without attaching a context would leave the CSRF check and
 * every `@CurrentAuth()` handler reading `undefined`.
 */
export function attachAuth(request: unknown, auth: AuthContext): AuthContext {
  const target = asReadableRequest(request);
  if (target === null) {
    throw new Error('refusing to attach an authentication context to a non-request value');
  }
  const frozen = Object.freeze({ ...auth });
  Object.defineProperty(target, AUTH_CONTEXT_PROPERTY, {
    value: frozen,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return frozen;
}

/** Reads the context if the guard has run; `null` otherwise. Never throws. */
export function readAuth(request: unknown): AuthContext | null {
  const target = asReadableRequest(request);
  if (target === null) {
    return null;
  }
  const value = target.auth;
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { userId, sessionId, authLevel, csrfSecretHash } = value as Partial<AuthContext>;
  if (
    typeof userId !== 'string' ||
    typeof sessionId !== 'string' ||
    (authLevel !== 'primary' && authLevel !== 'mfa') ||
    typeof csrfSecretHash !== 'string'
  ) {
    return null;
  }
  return { userId, sessionId, authLevel, csrfSecretHash };
}

/**
 * `@CurrentAuth()` — the verified identity of the caller.
 *
 * Throws `UNAUTHENTICATED` when no context is present. That is not a substitute for the
 * guard: this decorator is used *behind* `AuthGuard`, and failing closed here means a
 * route that forgot the guard refuses instead of running with an undefined user id.
 */
export const CurrentAuth = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthContext => {
    const auth = readAuth(context.switchToHttp().getRequest<unknown>());
    if (auth === null) {
      throw unauthenticated('missing_auth_context');
    }
    return auth;
  },
);

/** Reads the raw `Cookie` header. Absent, empty and duplicated values are the caller's problem. */
export function readCookieHeader(request: unknown): string | undefined {
  const headers = asReadableRequest(request)?.headers;
  if (typeof headers !== 'object' || headers === null) {
    return undefined;
  }
  const value = (headers as Record<string, unknown>)['cookie'];
  return typeof value === 'string' ? value : undefined;
}

/** Reads the `User-Agent` header, bounded so a hostile client cannot fill the session row. */
export function readUserAgent(request: unknown): string | undefined {
  const headers = asReadableRequest(request)?.headers;
  if (typeof headers !== 'object' || headers === null) {
    return undefined;
  }
  const value = (headers as Record<string, unknown>)['user-agent'];
  return typeof value === 'string' ? value.slice(0, 512) : undefined;
}

/**
 * The client address, used only to key rate-limit buckets.
 *
 * It is never logged, never stored on the session row and never put in an audit event:
 * an address is personal data, and the only decision that needs it is "how many attempts
 * has this client made". `TRUST_PROXY` decides whether Express honours
 * `X-Forwarded-For`, so this value is as trustworthy as that configuration.
 */
export function readClientIp(request: unknown): string {
  const target = asReadableRequest(request);
  if (target === null) {
    return 'unknown';
  }
  const ip = target.ip;
  if (typeof ip === 'string' && ip.trim() !== '') {
    return ip.trim();
  }
  const remote = target.socket?.remoteAddress;
  return typeof remote === 'string' && remote.trim() !== '' ? remote.trim() : 'unknown';
}
