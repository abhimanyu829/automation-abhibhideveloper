/**
 * Browser-visible configuration.
 *
 * Every value here ships to the browser. Only non-sensitive values belong in
 * this module; secret detection is enforced by a source scan test.
 */

export interface WebConfig {
  /** Absolute API base URL without a trailing slash. */
  readonly apiBaseUrl: string;
  /** Per-request timeout in milliseconds. */
  readonly apiTimeoutMs: number;
  /** Cosmetic environment label. Not a security boundary. */
  readonly appEnv: string;
  /** True when the API URL came from a fallback rather than configuration. */
  readonly apiBaseUrlIsFallback: boolean;
}

export const DEFAULT_API_BASE_URL = 'http://127.0.0.1:3001';
export const DEFAULT_API_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 60_000;

function parseApiBaseUrl(
  raw: string | undefined,
  production: boolean,
): { url: string; isFallback: boolean } {
  if (raw === undefined || raw.trim() === '') {
    if (production) {
      // Failing the build is far safer than quietly pointing production at
      // localhost. The deployment pipeline must supply this value.
      throw new Error('NEXT_PUBLIC_API_BASE_URL must be set for a production build.');
    }
    return { url: DEFAULT_API_BASE_URL, isFallback: true };
  }

  const candidate = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(
      'NEXT_PUBLIC_API_BASE_URL must be an absolute URL such as https://api.example.com',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('NEXT_PUBLIC_API_BASE_URL must use the http or https scheme.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('NEXT_PUBLIC_API_BASE_URL must not embed credentials.');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('NEXT_PUBLIC_API_BASE_URL must not contain a query string or fragment.');
  }

  const withoutTrailingSlash =
    parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, ''));
  return { url: withoutTrailingSlash, isFallback: false };
}

function parseTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_API_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    throw new Error(
      `NEXT_PUBLIC_API_TIMEOUT_MS must be a whole number between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return parsed;
}

/**
 * Reads and validates the public web configuration.
 *
 * @throws {Error} when a value is malformed, or when a production build has no
 * API base URL (which would otherwise ship a build pointing at localhost).
 */
export function readWebConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WebConfig {
  const production = env['NODE_ENV'] === 'production';
  const { url, isFallback } = parseApiBaseUrl(env['NEXT_PUBLIC_API_BASE_URL'], production);
  const appEnvRaw = env['NEXT_PUBLIC_APP_ENV'];
  const appEnv =
    appEnvRaw === undefined || appEnvRaw.trim() === ''
      ? 'development'
      : appEnvRaw.trim().slice(0, 32);

  return {
    apiBaseUrl: url,
    apiTimeoutMs: parseTimeout(env['NEXT_PUBLIC_API_TIMEOUT_MS']),
    appEnv,
    apiBaseUrlIsFallback: isFallback,
  };
}

/**
 * Name of the cookie the API issues for the double-submit CSRF token.
 *
 * It is deliberately *not* `HttpOnly`: the browser client has to read this value to
 * echo it back in a request header, and it is useless on its own because the API also
 * compares its hash with the hash recorded on the server-side session row.
 *
 * The name is owned by the API (`AUTH_CSRF_COOKIE_NAME`, default `saas_csrf`); this
 * public variable must be kept in step with it. A deployment that renames the cookie
 * on one side only would make every state-changing request fail closed, which is the
 * safe direction, but it is still an outage.
 */
export const DEFAULT_CSRF_COOKIE_NAME = 'saas_csrf';

/**
 * Header the browser echoes the CSRF cookie value in.
 *
 * The API declares this as `CSRF_HEADER_NAME` in `apps/api/src/auth/csrf.ts`. It is
 * not exported through `@saas/contracts`, so the value is repeated here and pinned by
 * the web test suite.
 */
export const DEFAULT_CSRF_HEADER_NAME = 'x-csrf-token';

/** Browser-visible description of the CSRF double-submit pair. */
export interface CsrfConfig {
  /** Cookie name to read via `document.cookie`. */
  readonly cookieName: string;
  /** Request header name to echo the cookie value in. */
  readonly headerName: string;
}

/** Cookie names are case-sensitive `token`s; anything else is an operator error. */
const COOKIE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;

/** Header names are compared lowercase; anything else is an operator error. */
const HEADER_NAME_PATTERN = /^[a-z0-9-]{1,64}$/u;

function readName(raw: string | undefined, fallback: string): string {
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

/**
 * Reads and validates the CSRF double-submit configuration.
 *
 * @throws {Error} when a configured name cannot be a cookie or header name. A silently
 * ignored typo would disable every mutation in the UI, so the failure is loud.
 */
export function readCsrfConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CsrfConfig {
  const cookieName = readName(env['NEXT_PUBLIC_CSRF_COOKIE_NAME'], DEFAULT_CSRF_COOKIE_NAME);
  const headerName = readName(env['NEXT_PUBLIC_CSRF_HEADER_NAME'], DEFAULT_CSRF_HEADER_NAME);

  if (!COOKIE_NAME_PATTERN.test(cookieName)) {
    throw new Error('NEXT_PUBLIC_CSRF_COOKIE_NAME must be a cookie name of 1-64 token characters.');
  }
  if (!HEADER_NAME_PATTERN.test(headerName)) {
    throw new Error(
      'NEXT_PUBLIC_CSRF_HEADER_NAME must be a lowercase header name of 1-64 characters.',
    );
  }

  return { cookieName, headerName };
}
