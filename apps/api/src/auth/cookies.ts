import { parseCookie, stringifySetCookie } from 'cookie';

/**
 * Serialisation and defensive parsing of the browser session cookies.
 *
 * Everything here is a pure string transformation: no timers, no globals, no DI. That
 * makes the exact attribute set testable without booting an application, which matters
 * because a single missing attribute (`HttpOnly`, `Secure`, `SameSite`) is a security
 * defect that no type checker catches.
 *
 * Two cookies are minted per session:
 *
 *  - the session secret, `HttpOnly`, so a script injected into the page cannot read it;
 *  - the CSRF secret, deliberately readable by the browser client, which must echo it
 *    back in a request header (double-submit). It is only useful in combination with the
 *    session-bound hash verified in `csrf.ts`, so reading it grants an attacker nothing
 *    on its own.
 *
 * Neither cookie ever carries a `Domain` attribute. A host-only cookie is not sent to
 * sibling subdomains, so a compromised or third-party-controlled subdomain cannot
 * receive the session cookie at all — a wider `Domain` scope would hand it over.
 */

/**
 * The configuration slice cookie handling depends on.
 *
 * Declared structurally rather than as `AppConfig` so tests can build a small fixture;
 * `AppConfig` is assignable to it, so production call sites pass the real configuration.
 */
export interface CookieConfig {
  readonly auth: {
    readonly sessionCookieName: string;
    readonly csrfCookieName: string;
    readonly sessionCookieSecure: boolean;
    readonly sessionAbsoluteTimeoutHours: number;
  };
}

/** Seconds in one hour, used to convert the configured absolute lifetime. */
const SECONDS_PER_HOUR = 3600;

/**
 * The attribute set shared by every cookie this module writes.
 *
 * Exported so a test (or an infrastructure assertion) can pin the policy directly instead
 * of re-deriving it by parsing an emitted header.
 */
export interface CookieAttributes {
  readonly httpOnly: boolean;
  /** `Lax` keeps top-level navigations working while blocking cross-site subrequests. */
  readonly sameSite: 'lax';
  readonly path: '/';
  readonly secure: boolean;
  readonly maxAgeSeconds: number;
  /** Always `null`: these cookies are host-only by design. */
  readonly domain: null;
}

/**
 * Absolute session lifetime in seconds.
 *
 * This is the bound the cookie itself enforces, and it matches the server-side absolute
 * cap so a client cannot keep presenting a cookie the session record no longer honours.
 * The value is validated to 1..8760 hours at startup, so the product is always a safe
 * integer and `stringifySetCookie` cannot reject it.
 */
export function absoluteSessionLifetimeSeconds(config: CookieConfig): number {
  return config.auth.sessionAbsoluteTimeoutHours * SECONDS_PER_HOUR;
}

/** Attributes of the `HttpOnly` session cookie. */
export function sessionCookieAttributes(config: CookieConfig): CookieAttributes {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: config.auth.sessionCookieSecure,
    maxAgeSeconds: absoluteSessionLifetimeSeconds(config),
    domain: null,
  };
}

/**
 * Attributes of the CSRF cookie.
 *
 * Identical to the session cookie except for `HttpOnly`: the browser client has to read
 * this value to echo it in a header. The lifetime matches the session so the pair cannot
 * drift out of step.
 */
export function csrfCookieAttributes(config: CookieConfig): CookieAttributes {
  return { ...sessionCookieAttributes(config), httpOnly: false };
}

/** Builds a `Set-Cookie` value from a name, a value and the shared attribute set. */
function serialiseCookie(name: string, value: string, attributes: CookieAttributes): string {
  return stringifySetCookie({
    name,
    value,
    maxAge: attributes.maxAgeSeconds,
    path: attributes.path,
    httpOnly: attributes.httpOnly,
    secure: attributes.secure,
    sameSite: attributes.sameSite,
    // `domain` is intentionally absent: see the module comment. Passing a domain here
    // would silently widen the cookie to every subdomain of the deployment.
  });
}

/** `Set-Cookie` value for the session cookie. */
export function serializeSessionCookie(config: CookieConfig, secret: string): string {
  return serialiseCookie(config.auth.sessionCookieName, secret, sessionCookieAttributes(config));
}

/** `Set-Cookie` value for the CSRF cookie (readable by the browser client). */
export function serializeCsrfCookie(config: CookieConfig, secret: string): string {
  return serialiseCookie(config.auth.csrfCookieName, secret, csrfCookieAttributes(config));
}

/**
 * `Set-Cookie` value that removes a cookie.
 *
 * `Max-Age=0` expires it immediately; the remaining attributes are repeated so the
 * removal matches the cookie that was originally stored (a path or `HttpOnly` mismatch
 * would leave the cookie in place). The `HttpOnly` flag mirrors the cookie being cleared
 * — the CSRF cookie is cleared without it, exactly as it was set.
 */
export function serializeClearedCookie(config: CookieConfig, name: string): string {
  return serialiseCookie(name, '', {
    ...sessionCookieAttributes(config),
    maxAgeSeconds: 0,
    httpOnly: name !== config.auth.csrfCookieName,
  });
}

/**
 * Counts how many `name=value` pairs in a `Cookie` header carry `name`.
 *
 * The comparison ignores case even though RFC 6265 names are case-sensitive: doing so can
 * only make this check reject *more* headers, never accept an ambiguous one. The count is
 * used to reject duplicates before any value is trusted.
 */
function countCookieName(cookieHeader: string, name: string): number {
  const target = name.toLowerCase();
  let count = 0;
  for (const segment of cookieHeader.split(';')) {
    const separator = segment.indexOf('=');
    if (separator === -1) {
      // Not a name=value pair. `parseCookie` ignores it too, so it neither adds a value
      // nor proves absence on its own.
      continue;
    }
    if (segment.slice(0, separator).trim().toLowerCase() === target) {
      count += 1;
    }
  }
  return count;
}

/**
 * Reads one secret out of a raw `Cookie` header.
 *
 * Returns `null` for every unusable input instead of throwing: this runs inside guards, and
 * a malformed header is an unauthenticated request, not a 500.
 *
 * A duplicated name is rejected outright rather than resolved. Two parsers can disagree
 * about which occurrence wins (this process, an ingress, the browser's own store), so
 * accepting one of two values would let an attacker plant a value the session check
 * ignores and a downstream consumer honours — the classic request-smuggling bypass.
 */
function readCookieSecret(cookieHeader: string | undefined, name: string): string | null {
  if (typeof cookieHeader !== 'string' || cookieHeader.trim() === '') {
    return null;
  }
  if (countCookieName(cookieHeader, name) !== 1) {
    return null;
  }

  let value: string | undefined;
  try {
    value = parseCookie(cookieHeader)[name];
  } catch {
    // `parseCookie` is documented not to throw, but a cookie parser must never be the
    // thing that turns a bad header into an exception, so the failure is contained here.
    return null;
  }

  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  return value;
}

/** Reads the session secret. Treat the result as a credential: never log it. */
export function readSessionSecret(cookieHeader: string | undefined, name: string): string | null {
  return readCookieSecret(cookieHeader, name);
}

/** Reads the CSRF double-submit secret. It is not a credential on its own. */
export function readCsrfSecret(cookieHeader: string | undefined, name: string): string | null {
  return readCookieSecret(cookieHeader, name);
}
