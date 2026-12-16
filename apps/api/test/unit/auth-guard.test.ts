import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AuthGuard, AllowPrimaryAuth, RequireAuthLevel } from '../../src/auth/auth.guard';
import { serializeSessionCookie } from '../../src/auth/cookies';
import type { AuthLevel, SessionVerdict } from '../../src/auth/session.service';
import type { SessionService } from '../../src/auth/session.service';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { MINIMAL_ENV } from '../helpers/config-fixture';

/**
 * The authentication guard (SES-052…SES-057).
 *
 * The guard is the only place that decides who the caller is, so the tests pin the three
 * things a later refactor could break: a missing or refused session is refused rather than
 * assumed absent credentials, the attached context is immutable, and an MFA-challenge session
 * cannot reach a route that needs a second factor.
 *
 * `SessionService` is a stub here — its own behaviour is covered by
 * `session.service.test.ts` and by the integration suite.
 */

const CONFIG: AppConfig = parseEnvironment(MINIMAL_ENV);

function stubReflector(level: AuthLevel | undefined): Reflector {
  const reflector = { getAllAndOverride: () => level, get: () => undefined };
  return reflector as unknown as Reflector;
}

function stubSessions(verdict: SessionVerdict): SessionService {
  const sessions = { validate: async () => verdict };
  return sessions as unknown as SessionService;
}

function guardFor(verdict: SessionVerdict, level?: AuthLevel): AuthGuard {
  return new AuthGuard(stubReflector(level), CONFIG, stubSessions(verdict));
}

/** A request carrying the session cookie exactly as a browser would send it. */
function requestWith(secret: string | null): { headers: Record<string, string> } {
  if (secret === null) {
    return { headers: {} };
  }
  const cookie = serializeSessionCookie(CONFIG, secret).split(';')[0] ?? '';
  return { headers: { cookie } };
}

function contextFor(request: unknown): ExecutionContext {
  const http = {
    getRequest: () => request,
    getResponse: () => ({}),
    getNext: () => undefined,
  };
  const context = {
    switchToHttp: () => http,
    getHandler: () => function handler() {},
    getClass: () => class Handler {},
    getArgs: () => [],
    getArgByIndex: () => undefined,
    getType: () => 'http',
  };
  return context as unknown as ExecutionContext;
}

function validVerdict(level: AuthLevel = 'mfa'): SessionVerdict {
  return {
    ok: true,
    session: {
      userId: '11111111-1111-4111-8111-111111111111',
      sessionId: '33333333-3333-4333-8333-333333333333',
      authLevel: level,
      csrfSecretHash: 'a'.repeat(64),
    },
    renewal: {
      lastSeenAt: new Date('2026-05-03T10:00:00.000Z'),
      idleExpiresAt: new Date('2026-05-03T11:00:00.000Z'),
    },
  };
}

/** Reads the API error code out of whatever a refusal threw. */
async function refusalCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'getResponse' in error) {
      const body = (error as { getResponse: () => unknown }).getResponse();
      if (typeof body === 'object' && body !== null) {
        const code = (body as { code?: unknown }).code;
        return typeof code === 'string' ? code : undefined;
      }
    }
    return 'threw_non_http_error';
  }
}

describe('AuthGuard', () => {
  it('SES-052 a request without a session cookie is unauthenticated', async () => {
    const guard = guardFor(validVerdict());
    const request = requestWith(null);

    expect(await refusalCode(guard.canActivate(contextFor(request)))).toBe('UNAUTHENTICATED');
    expect(Object.hasOwn(request, 'auth')).toBe(false);
  });

  it('SES-053 a valid session is attached as an immutable context', async () => {
    const guard = guardFor(validVerdict());
    const request = requestWith('session-secret');

    expect(await guard.canActivate(contextFor(request))).toBe(true);

    const auth = (request as { auth?: Record<string, unknown> }).auth;
    expect(auth).toEqual({
      userId: '11111111-1111-4111-8111-111111111111',
      sessionId: '33333333-3333-4333-8333-333333333333',
      authLevel: 'mfa',
      // The CSRF guard compares against this digest, so the guard must hand it over.
      csrfSecretHash: 'a'.repeat(64),
    });
    expect(Object.isFrozen(auth)).toBe(true);
    expect(() => {
      (auth as { userId?: string }).userId = 'attacker';
    }).toThrow();
    expect((auth as { userId?: string }).userId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('SES-054 an expired or revoked session is reported as a session error, not as anonymous', async () => {
    const request = requestWith('session-secret');

    for (const reason of ['expired_idle', 'expired_absolute', 'revoked'] as const) {
      const guard = guardFor({ ok: false, reason });
      expect(await refusalCode(guard.canActivate(contextFor(request)))).toBe('SESSION_EXPIRED');
    }

    const unknown = guardFor({ ok: false, reason: 'unknown' });
    expect(await refusalCode(unknown.canActivate(contextFor(request)))).toBe('UNAUTHENTICATED');
  });

  it('SES-055 a session whose account is no longer active is refused', async () => {
    const guard = guardFor({ ok: false, reason: 'user_not_active' });

    expect(await refusalCode(guard.canActivate(contextFor(requestWith('session-secret'))))).toBe(
      'ACCOUNT_SUSPENDED',
    );
  });

  it('SES-056 a primary session cannot reach a route that needs a second factor', async () => {
    const primary = validVerdict('primary');

    // No metadata: the default requirement is a fully authenticated session.
    const defaulted = guardFor(primary);
    expect(
      await refusalCode(defaulted.canActivate(contextFor(requestWith('session-secret')))),
    ).toBe('MFA_REQUIRED');

    // Explicit opt-in: the challenge-completion and logout routes.
    const permissive = guardFor(primary, 'primary');
    expect(await permissive.canActivate(contextFor(requestWith('session-secret')))).toBe(true);
  });

  it('SES-057 the level decorators describe the two supported levels', () => {
    const metadataOf = (decorator: ReturnType<typeof RequireAuthLevel>): unknown => {
      class Decorated {}
      decorator(Decorated);
      return Reflect.getMetadata('auth:require-level', Decorated);
    };

    expect(metadataOf(RequireAuthLevel('mfa'))).toBe('mfa');
    expect(metadataOf(AllowPrimaryAuth())).toBe('primary');
  });
});
