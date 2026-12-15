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
