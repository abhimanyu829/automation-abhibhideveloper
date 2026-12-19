/**
 * The server-side billing client.
 *
 * Server components read with the caller's own session cookie forwarded verbatim; no token is minted and
 * no CSRF provider is passed, because a server-side read never mutates. Mutations go through the browser
 * client, where a double-submit token actually exists.
 */

import { readWebConfig } from './env';
import { readRequestCookies } from './server-session';
import { createBillingClient, type BillingClient } from './billing';

export async function createServerBillingClient(): Promise<BillingClient> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();

  return createBillingClient({
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}
