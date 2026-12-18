/**
 * The server-side template client.
 *
 * Server components read the catalogue with the caller's own session cookie forwarded verbatim; no
 * token is minted and no CSRF provider is passed, because a server-side read never mutates. Mutations
 * go through the browser client, where a double-submit token actually exists.
 */

import { readWebConfig } from './env';
import { readRequestCookies } from './server-session';
import { createTemplateClient, type TemplateClient } from './templates';

export async function createServerTemplateClient(): Promise<TemplateClient> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();

  return createTemplateClient({
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}
