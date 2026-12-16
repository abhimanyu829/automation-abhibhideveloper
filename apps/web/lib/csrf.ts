/**
 * CSRF double-submit token handling, in one place.
 *
 * The API issues two cookies per session: an `HttpOnly` session secret (which this
 * application never reads, stores, or forwards into a header) and a script-readable
 * CSRF secret. Every state-changing request must echo the CSRF value in
 * `x-csrf-token`, and the API additionally checks that the value's hash matches the
 * hash recorded on the session row, so a planted cookie is worthless on its own.
 *
 * Nothing here touches the session secret, localStorage, or sessionStorage.
 */

import { readCsrfConfig } from './env';

/** The header/value pair a state-changing request must carry. */
export interface CsrfToken {
  readonly headerName: string;
  readonly token: string;
}

/**
 * Splits a `Cookie`-style header into name/value pairs.
 *
 * A duplicated name is dropped rather than resolved: two parsers can disagree about
 * which occurrence wins, and picking one would let a planted value be honoured by the
 * client while the server validated the other.
 */
export function parseCookieHeader(cookieHeader: string | null): Readonly<Record<string, string>> {
  if (cookieHeader === null || cookieHeader.trim() === '') {
    return {};
  }

  const seen = new Set<string>();
  const duplicated = new Set<string>();
  const values: Record<string, string> = {};

  for (const segment of cookieHeader.split(';')) {
    const separator = segment.indexOf('=');
    if (separator === -1) {
      continue;
    }
    const name = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (name === '' || seen.has(name)) {
      duplicated.add(name);
      continue;
    }
    seen.add(name);
    values[name] = value;
  }

  for (const name of duplicated) {
    delete values[name];
  }

  return values;
}

/**
 * Reads the CSRF token out of a `Cookie` header.
 *
 * @param cookieHeader The header to read, or `null` when there is none.
 * @param config Injected for tests; defaults to the configured public names.
 * @returns The header name and token to send, or `null` when the token is absent.
 */
export function readCsrfToken(
  cookieHeader: string | null,
  config: { readonly cookieName: string; readonly headerName: string } = readCsrfConfig(),
): CsrfToken | null {
  const cookies = parseCookieHeader(cookieHeader);
  const token = cookies[config.cookieName];
  if (token === undefined || token === '') {
    return null;
  }
  return { headerName: config.headerName, token };
}

/** `document.cookie` on the client, `null` during server rendering. */
export function readDocumentCookie(): string | null {
  if (typeof document === 'undefined') {
    return null;
  }
  return document.cookie;
}

/** Reads the CSRF token from the current document. */
export function readBrowserCsrfToken(): CsrfToken | null {
  return readCsrfToken(readDocumentCookie());
}
