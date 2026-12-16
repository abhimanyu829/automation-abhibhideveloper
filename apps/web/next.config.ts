import type { NextConfig } from 'next';
import { API_V1_PREFIX } from '@saas/contracts';

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Absolute origin of the API, or `null` when it is not configured.
 *
 * Used twice: for `connect-src` in the CSP, and as the target of the same-origin rewrite
 * below. Both need the origin without a trailing slash.
 */
function resolveApiBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, ''));
  } catch {
    return null;
  }
}

function resolveApiOrigin(): string | null {
  const base = resolveApiBaseUrl();
  if (base === null) {
    return null;
  }
  return new URL(base).origin;
}

/**
 * Content Security Policy.
 *
 * Documented compromises:
 *  - `'unsafe-inline'` in script-src is required because Next.js emits inline
 *    bootstrap scripts. Replacing it with a nonce-based policy is tracked for
 *    the hardening phase (Phase 11); it must not be done casually because it
 *    also affects caching of the app shell.
 *  - `'unsafe-eval'` is added ONLY in development, where the bundler's HMR
 *    runtime evaluates code. It is never present in a production build.
 *  - `frame-src 'none'` is correct today. The embedded Activepieces builder
 *    arrives in Phase 5 and will need its own explicitly allowlisted origin
 *    here; that is a deliberate, reviewable change, not a wildcard.
 */
export function buildContentSecurityPolicy(apiOrigin: string | null, production: boolean): string {
  const connectSrc = ["'self'", ...(apiOrigin === null ? [] : [apiOrigin])].join(' ');
  const scriptSrc = production ? "'self' 'unsafe-inline'" : "'self' 'unsafe-inline' 'unsafe-eval'";

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];

  if (production) {
    // Only meaningful once the app is served over TLS; it would break local http.
    directives.push('upgrade-insecure-requests');
  }

  return directives.join('; ');
}

const securityHeaders = [
  {
    key: 'Content-Security-Policy',
    value: buildContentSecurityPolicy(resolveApiOrigin(), isProduction),
  },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'X-DNS-Prefetch-Control', value: 'off' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  },
];

// HSTS is only advertised once a public HTTPS origin is configured.
if (isProduction && (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').startsWith('https://')) {
  securityHeaders.push({
    key: 'Strict-Transport-Security',
    value: 'max-age=31536000; includeSubDomains',
  });
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Source maps in the browser would expose server component code paths.
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  /**
   * Same-origin proxy for the public API.
   *
   * Phase 4 sessions are httpOnly cookies issued by the API. Serving them cross-origin
   * would need CORS with credentials *and* a `SameSite=None` cookie, and the CSP above
   * deliberately forbids third-party form actions (`form-action 'self'`). Rewriting
   * `/api/v1/*` onto the API's origin keeps both problems away: the browser only ever
   * talks to this origin, so the cookies are first-party and the policy stays strict.
   *
   * Consequences that are operational, not accidental:
   *  - the API's browser-facing requests now arrive with this application's `Origin`
   *    header, so the web origin must be in the API's allowed-origin list (that list is
   *    what the API's CSRF guard checks);
   *  - `Set-Cookie` headers are forwarded unchanged, so the cookie names, paths and flags
   *    stay owned by the API;
   *  - server components do not use this rewrite: they call the API directly with the
   *    forwarded inbound `Cookie` header.
   */
  async rewrites() {
    const base = resolveApiBaseUrl();
    if (base === null) {
      // Without a configured API there is nothing to proxy to, and inventing a target
      // would silently send customer cookies somewhere unexpected.
      return [];
    }
    return [
      {
        source: `${API_V1_PREFIX}/:path*`,
        destination: `${base}${API_V1_PREFIX}/:path*`,
      },
    ];
  },
};

export default nextConfig;
