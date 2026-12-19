/**
 * The server-side usage client. Reads forward the caller's own session cookie verbatim, like
 * `server-billing.ts`; a read never mutates, so no CSRF provider is passed.
 */

import { readWebConfig } from './env';
import { readRequestCookies } from './server-session';
import { createUsageClient, type UsageClient } from './usage';

export async function createServerUsageClient(): Promise<UsageClient> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();

  return createUsageClient({
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}
