/**
 * The browser template client.
 *
 * Created lazily for the same reason the session client is: importing a component must not read the
 * environment during the production build's analysis pass. `baseUrl: ''` keeps requests on this
 * origin, where `next.config.ts` rewrites `/api/v1/*` to the API, so the session cookie stays
 * first-party and the CSRF double-submit token is read the same way it is everywhere else.
 */

import { readBrowserCsrfToken } from './csrf';
import { readWebConfig } from './env';
import { createTemplateClient, type TemplateClient } from './templates';

let cached: TemplateClient | null = null;

export function getBrowserTemplateClient(): TemplateClient {
  if (cached === null) {
    const config = readWebConfig();
    cached = createTemplateClient({
      baseUrl: '',
      timeoutMs: config.apiTimeoutMs,
      csrf: readBrowserCsrfToken,
    });
  }
  return cached;
}
