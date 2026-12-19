/**
 * The browser billing client.
 *
 * Created lazily so importing a component never reads the environment during the production build's
 * analysis pass. `baseUrl: ''` keeps requests on this origin, where `next.config.ts` rewrites
 * `/api/v1/*` to the API, so the session cookie stays first-party and the CSRF double-submit token is
 * read the same way as everywhere else.
 */

import { readBrowserCsrfToken } from './csrf';
import { readWebConfig } from './env';
import { createBillingClient, type BillingClient } from './billing';

export { newIdempotencyKey } from './billing';

let cached: BillingClient | null = null;

export function getBrowserBillingClient(): BillingClient {
  if (cached === null) {
    const config = readWebConfig();
    cached = createBillingClient({
      baseUrl: '',
      timeoutMs: config.apiTimeoutMs,
      csrf: readBrowserCsrfToken,
    });
  }
  return cached;
}
