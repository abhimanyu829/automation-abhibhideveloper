/**
 * Server-side session access for React Server Components.
 *
 * The session is the caller's own cookie. This module forwards the inbound `Cookie`
 * header verbatim and never mints, caches, or reconstructs a token: if the browser did
 * not send a cookie, the request simply goes out without one and the API answers `401`.
 *
 * A page that needs a reader calls `requireSession()`; the redirect for an expired or
 * absent session happens here so no page can forget it. Everything else is returned as
 * a failure for the page to render as a real state.
 */

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { CurrentUserResponse } from '@saas/contracts';
import { readWebConfig } from './env';
import { createSessionClient, type SessionClient } from './session-client';
import { loginPathFor, requiresLoginRedirect, toUiFailure, type UiFailure } from './session-errors';

/** The inbound request's cookies, or `null` when it carried none. */
export async function readRequestCookies(): Promise<string | null> {
  const incoming = await headers();
  const cookie = incoming.get('cookie');
  return cookie === null || cookie.trim() === '' ? null : cookie;
}

/**
 * Builds a client bound to this request's session.
 *
 * No CSRF provider is passed: server components only read, and a mutation from the
 * server would have no double-submit token to present.
 */
export async function createServerSessionClient(): Promise<SessionClient> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();

  return createSessionClient({
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}

export type SessionRequirement =
  | {
      readonly kind: 'ready';
      readonly client: SessionClient;
      readonly me: CurrentUserResponse;
    }
  | { readonly kind: 'failure'; readonly failure: UiFailure };

/**
 * Resolves the current account, redirecting to `/login` when the session is gone.
 *
 * @returns `ready` with the authenticated caller, or `failure` for a state the page
 * must render itself (suspended account, unavailable API, …).
 */
export async function requireSession(): Promise<SessionRequirement> {
  const client = await createServerSessionClient();
  const result = await client.me();

  if (!result.ok) {
    const failure = toUiFailure(result.error);
    if (requiresLoginRedirect(failure.kind)) {
      // `redirect` throws; the return below is unreachable by construction.
      redirect(loginPathFor(failure.kind));
    }
    return { kind: 'failure', failure };
  }

  const failure = failureFromAccountState(result.data);
  if (failure !== null) {
    return { kind: 'failure', failure };
  }

  return { kind: 'ready', client, me: result.data };
}

/**
 * Refuses a usable session whose account state is not servable.
 *
 * The API is the authority on this and answers `403 ACCOUNT_SUSPENDED` for suspended
 * accounts, but a session that is still live while the account moved to
 * `deletion_pending` would otherwise render a normal page. Both are refused here.
 */
function failureFromAccountState(me: CurrentUserResponse): UiFailure | null {
  if (me.user.status === 'suspended') {
    return toUiFailure({
      code: 'ACCOUNT_SUSPENDED',
      message: 'Account suspended',
      status: 403,
      requestId: null,
    });
  }
  if (me.user.status === 'deletion_pending') {
    return toUiFailure({
      code: 'ACCOUNT_SUSPENDED',
      message: 'Account pending deletion',
      status: 403,
      requestId: null,
    });
  }
  return null;
}
