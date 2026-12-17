import type { NextConfig } from 'next';
import { API_V1_PREFIX } from '@saas/contracts';
import {
  EMBED_SDK_CDN_ORIGIN,
  explainEmbedOrigin,
  resolveEmbedOrigin,
  type EmbedSdkRefusal,
} from './lib/embed-sdk';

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
 *  - `frame-src` stays `'none'` unless an embed origin is explicitly configured.
 *    When it is, exactly two additions appear: that origin in `frame-src`, and
 *    the pinned SDK CDN origin in `script-src`. There is no wildcard and no
 *    fallback: an unset or unusable embed origin means no iframe at all, which
 *    is the truthful state for a deployment without an embedding licence.
 */
export function buildContentSecurityPolicy(
  apiOrigin: string | null,
  production: boolean,
  embedOrigin: string | null = null,
): string {
  const connectSrc = ["'self'", ...(apiOrigin === null ? [] : [apiOrigin])].join(' ');
  const scriptSrcParts = ["'self'", "'unsafe-inline'"];
  if (!production) {
    scriptSrcParts.push("'unsafe-eval'");
  }
  // The SDK is a third-party script by design; it is allowlisted by exact origin, never by domain
  // wildcard, and only when the builder can actually be shown.
  if (embedOrigin !== null) {
    scriptSrcParts.push(EMBED_SDK_CDN_ORIGIN);
  }
  const frameSrc = embedOrigin === null ? "'none'" : embedOrigin;

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrcParts.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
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

/**
 * The approved embed origin, or null.
 *
 * `requireHttps` follows production: an `http:` iframe inside an HTTPS app would be mixed content
 * and would also let the iframe be tampered with in transit, so it is refused rather than fixed up.
 */
function resolveEmbed(): { origin: string | null; refusal: EmbedSdkRefusal | null } {
  const raw = process.env.NEXT_PUBLIC_ACTIVEPIECES_EMBED_ORIGIN;
  const options = { requireHttps: isProduction };
  return { origin: resolveEmbedOrigin(raw, options), refusal: explainEmbedOrigin(raw, options) };
}

const embed = resolveEmbed();

const securityHeaders = [
  {
    key: 'Content-Security-Policy',
    value: buildContentSecurityPolicy(resolveApiOrigin(), isProduction, embed.origin),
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
