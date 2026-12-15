import type { NextConfig } from 'next';

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Origin of the API, used for `connect-src` so the browser is allowed to talk to
 * exactly one backend and nothing else.
 */
function resolveApiOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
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
};

export default nextConfig;
