/**
 * The one browser client instance.
 *
 * Created lazily so importing a component never reads the environment or throws during
 * a production build's analysis pass — the same rule the platform status card follows.
 *
 * `baseUrl: ''` keeps every request on this origin, where `next.config.ts` rewrites
 * `/api/v1/*` to the API. That is what makes the session cookies first-party and keeps
 * the strict `form-action 'self'` / `connect-src` policy honest.
 */

import { createSessionClient, type SessionClient } from './session-client';
import { readBrowserCsrfToken } from './csrf';
import { readWebConfig } from './env';

let cachedClient: SessionClient | null = null;

/** Returns the shared browser session client, creating it on first use. */
export function getBrowserSessionClient(): SessionClient {
  if (cachedClient === null) {
    const config = readWebConfig();
    cachedClient = createSessionClient({
      baseUrl: '',
      timeoutMs: config.apiTimeoutMs,
      csrf: readBrowserCsrfToken,
    });
  }
  return cachedClient;
}
