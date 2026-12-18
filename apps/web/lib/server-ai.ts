/**
 * The server-side AI client.
 *
 * Server components read with the caller's own session cookie forwarded verbatim; no token is minted and
 * no CSRF provider is passed, because a server-side read never mutates. Mutations go through the browser
 * client, where a double-submit token actually exists.
 */

import { readWebConfig } from './env';
import { readRequestCookies } from './server-session';
import { createAiClient, type AiClient } from './ai';

export async function createServerAiClient(): Promise<AiClient> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();

  return createAiClient({
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}
