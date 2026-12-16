import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type CustomDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { accountSuspended, mfaRequired, sessionExpired, unauthenticated } from './auth-errors';
import { readSessionSecret } from './cookies';
import { attachAuth, readCookieHeader } from './request-context';
import { SessionService, type AuthLevel, type SessionRefusalReason } from './session.service';

/**
 * The authentication guard.
 *
 * It reads the session cookie, validates it against the authoritative session record and
 * attaches an immutable `request.auth`. Nothing else in the request path is allowed to
 * decide who the caller is.
 *
 * ## Guard ordering (read this before adding a route)
 *
 * `AuthGuard` must run **before** `CsrfGuard` on every state-changing route, because the
 * CSRF check compares the submitted token against `request.auth.csrfSecretHash`. Nest runs
 * guards in the order they are listed, and controller-level guards run before route-level
 * ones — so the pair is always declared together on the route:
 *
 * ```ts
 * @UseGuards(AuthGuard, CsrfGuard)
 * ```
 *
 * Declaring `CsrfGuard` at the controller level and `AuthGuard` on the method would run the
 * CSRF check first, find no session hash, and reject every request as `session_mismatch`.
 * Public state-changing routes (`register`, `login`, ...) carry `CsrfGuard` plus
 * `@SkipCsrf()`: they have no session to bind to, but the origin check still applies.
 *
 * ## Levels
 *
 * `auth_level` is `primary` (one factor proved: a session created mid-MFA-challenge) or
 * `mfa` (fully authenticated). The default requirement is `mfa`, so an incomplete challenge
 * can only reach routes that opt in with `@AllowPrimaryAuth()` — finishing the challenge and
 * signing out.
 */

/** Metadata key holding the minimum session level a handler accepts. */
export const REQUIRE_AUTH_LEVEL_KEY = 'auth:require-level';

/**
 * Sets the minimum session level for a handler.
 *
 * Default (no metadata) is `mfa`. `@RequireAuthLevel('mfa')` restates the default
 * explicitly on step-up routes, which is worth doing: it documents that the route depends on
 * a second factor having been satisfied and survives a future change to the default.
 */
export function RequireAuthLevel(level: AuthLevel): CustomDecorator<string> {
  return SetMetadata(REQUIRE_AUTH_LEVEL_KEY, level);
}

/**
 * Allows a session that has only proved one factor.
 *
 * Used by exactly the two routes that must remain reachable while a challenge is open.
 */
export function AllowPrimaryAuth(): CustomDecorator<string> {
  return RequireAuthLevel('primary');
}

/** Maps a session refusal onto the public error for it. */
function refusalToException(reason: SessionRefusalReason): Error {
  switch (reason) {
    case 'user_not_active':
      return accountSuspended();
    case 'revoked':
    case 'expired_idle':
    case 'expired_absolute':
      return sessionExpired(reason);
    case 'unknown':
      return unauthenticated('session_unknown');
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<unknown>();
    const secret = readSessionSecret(readCookieHeader(request), this.config.auth.sessionCookieName);
    if (secret === null) {
      throw unauthenticated('missing_session');
    }

    const verdict = await this.sessions.validate(secret);
    if (!verdict.ok) {
      throw refusalToException(verdict.reason);
    }

    const auth = attachAuth(request, {
      userId: verdict.session.userId,
      sessionId: verdict.session.sessionId,
      authLevel: verdict.session.authLevel,
      csrfSecretHash: verdict.session.csrfSecretHash,
    });

    const required =
      this.reflector.getAllAndOverride<AuthLevel>(REQUIRE_AUTH_LEVEL_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? 'mfa';

    if (required === 'mfa' && auth.authLevel !== 'mfa') {
      // An open MFA challenge is not an authorisation. Refuse instead of serving the
      // handler with a half-authenticated caller.
      throw mfaRequired();
    }

    return true;
  }
}
