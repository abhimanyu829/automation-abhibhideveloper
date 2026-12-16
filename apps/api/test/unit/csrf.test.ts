import 'reflect-metadata';
import { ForbiddenException, type ExecutionContext, type Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { apiErrorEnvelopeSchema } from '@saas/contracts';
import { describe, expect, it } from 'vitest';
import {
  CSRF_HEADER_NAME,
  CsrfGuard,
  SkipCsrf,
  verifyCsrf,
  verifyOrigin,
} from '../../src/auth/csrf';
import { hashSecret } from '../../src/auth/secret';
import { readCsrfSecret } from '../../src/auth/cookies';
import { mapExceptionToError } from '../../src/common/filters/exception-mapper';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { envWith } from '../helpers/config-fixture';

/**
 * Cross-site request forgery defence (CSRF-020..CSRF-031).
 *
 * The property under test: a state-changing request on the cookie-authenticated surface is
 * accepted only when it came from an allowlisted browser origin AND carries a CSRF token
 * that is both echoed correctly and bound to the server-side session.
 */
const APP_ORIGIN = 'https://app.example.com';
const CSRF_COOKIE = 'saas_csrf';

function buildConfig(overrides: Record<string, string> = {}): AppConfig {
  return parseEnvironment(envWith({ WEB_ALLOWED_ORIGINS: APP_ORIGIN, ...overrides }));
}

/** A distinctive token so a leak into an error payload would be visible. */
const VALID_TOKEN = 'Zm9vYmFyYmF6cXV1eGNzcmZ0b2tlbg';
const ATTACKER_TOKEN = 'YXR0YWNrZXJjb250cm9sbGVkdG9rZW4';

// ── Double-submit verification ───────────────────────────────────────────────

describe('CSRF double-submit verification (P4-CSRF)', () => {
  const sessionHash = hashSecret(VALID_TOKEN);

  it('P4-CSRF-001 accepts a cookie and header that match the session hash', () => {
    expect(
      verifyCsrf({
        cookieSecret: VALID_TOKEN,
        headerSecret: VALID_TOKEN,
        sessionCsrfSecretHash: sessionHash,
      }),
    ).toEqual({ ok: true });
  });

  it('P4-CSRF-002 an absent cookie has its own reason', () => {
    for (const cookieSecret of [null, undefined, '', '   ']) {
      expect(
        verifyCsrf({
          cookieSecret,
          headerSecret: VALID_TOKEN,
          sessionCsrfSecretHash: sessionHash,
        }),
      ).toEqual({ ok: false, reason: 'missing_cookie' });
    }
  });

  it('P4-CSRF-003 an absent header has its own reason', () => {
    for (const headerSecret of [null, undefined, '', '   ']) {
      expect(
        verifyCsrf({
          cookieSecret: VALID_TOKEN,
          headerSecret,
          sessionCsrfSecretHash: sessionHash,
        }),
      ).toEqual({ ok: false, reason: 'missing_header' });
    }
  });

  it('P4-CSRF-004 a cookie that does not equal the header is rejected', () => {
    expect(
      verifyCsrf({
        cookieSecret: VALID_TOKEN,
        headerSecret: ATTACKER_TOKEN,
        sessionCsrfSecretHash: sessionHash,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('P4-CSRF-005 a planted cookie fails even when the header echoes it exactly', () => {
    // The attacker can write a cookie on the victim's host (sibling subdomain, plain-HTTP
    // interception) and echo it in the header, so cookie === header. What they cannot do is
    // make its hash equal the hash recorded on the victim's session.
    expect(
      verifyCsrf({
        cookieSecret: ATTACKER_TOKEN,
        headerSecret: ATTACKER_TOKEN,
        sessionCsrfSecretHash: hashSecret(VALID_TOKEN),
      }),
    ).toEqual({ ok: false, reason: 'session_mismatch' });
  });

  it('P4-CSRF-006 a matching cookie and header are not enough without a session hash', () => {
    for (const sessionCsrfSecretHash of [null, undefined, '']) {
      expect(
        verifyCsrf({
          cookieSecret: VALID_TOKEN,
          headerSecret: VALID_TOKEN,
          sessionCsrfSecretHash,
        }),
      ).toEqual({ ok: false, reason: 'session_mismatch' });
    }
  });

  it('P4-CSRF-007 compares the values themselves, not the stored hash, as the header', () => {
    // The header must carry the secret, not its digest: accepting the digest would let an
    // attacker who read the session row (but not the cookie) forge a request.
    expect(
      verifyCsrf({
        cookieSecret: sessionHash,
        headerSecret: VALID_TOKEN,
        sessionCsrfSecretHash: sessionHash,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('P4-CSRF-008 the verdict never carries token material', () => {
    const verdict = verifyCsrf({
      cookieSecret: ATTACKER_TOKEN,
      headerSecret: ATTACKER_TOKEN,
      sessionCsrfSecretHash: sessionHash,
    });

    expect(JSON.stringify(verdict)).not.toContain(ATTACKER_TOKEN);
    expect(JSON.stringify(verdict)).not.toContain(VALID_TOKEN);
  });
});

// ── Origin verification ──────────────────────────────────────────────────────

describe('CSRF origin verification (P4-CSRF)', () => {
  const allowedOrigins = [APP_ORIGIN];

  it('P4-CSRF-010 accepts an exact allowlisted origin', () => {
    expect(verifyOrigin({ origin: APP_ORIGIN, referer: null, allowedOrigins })).toEqual({
      ok: true,
    });
  });

  it('P4-CSRF-011 a different port is a different origin', () => {
    expect(
      verifyOrigin({ origin: 'https://app.example.com:8443', referer: null, allowedOrigins }),
    ).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('P4-CSRF-012 http is not the https origin', () => {
    expect(
      verifyOrigin({ origin: 'http://app.example.com', referer: null, allowedOrigins }),
    ).toEqual({ ok: false, reason: 'not_allowed' });
    expect(
      verifyOrigin({
        origin: 'https://app.example.com',
        referer: null,
        allowedOrigins: ['http://app.example.com'],
      }),
    ).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('P4-CSRF-013 a request with no browser origin headers is refused', () => {
    for (const origin of [null, undefined, '', '   ']) {
      expect(verifyOrigin({ origin, referer: null, allowedOrigins })).toEqual({
        ok: false,
        reason: 'missing',
      });
    }
  });

  it('P4-CSRF-014 falls back to the origin part of the Referer header', () => {
    expect(
      verifyOrigin({
        origin: null,
        referer: `${APP_ORIGIN}/workspaces/42?tab=members`,
        allowedOrigins,
      }),
    ).toEqual({ ok: true });

    expect(
      verifyOrigin({ origin: null, referer: 'https://evil.example.net/page', allowedOrigins }),
    ).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('P4-CSRF-015 host matching is case-insensitive and ignores a trailing slash or default port', () => {
    const mixedCase = ['https://App.Example.COM'];

    expect(
      verifyOrigin({ origin: 'https://app.example.com', referer: null, allowedOrigins: mixedCase }),
    ).toEqual({ ok: true });
    expect(
      verifyOrigin({ origin: 'https://APP.EXAMPLE.COM', referer: null, allowedOrigins }),
    ).toEqual({ ok: true });
    expect(
      verifyOrigin({ origin: 'https://app.example.com/', referer: null, allowedOrigins }),
    ).toEqual({ ok: true });
    // `URL` drops a default port, so an explicit :443 is the same origin.
    expect(
      verifyOrigin({ origin: 'https://app.example.com:443', referer: null, allowedOrigins }),
    ).toEqual({ ok: true });
  });

  it('P4-CSRF-016 the Origin header wins over a conflicting Referer', () => {
    expect(
      verifyOrigin({
        origin: 'https://evil.example.net',
        referer: `${APP_ORIGIN}/x`,
        allowedOrigins,
      }),
    ).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('P4-CSRF-017 refuses the opaque "null" origin and an unparseable value', () => {
    expect(verifyOrigin({ origin: 'null', referer: null, allowedOrigins })).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
    expect(verifyOrigin({ origin: null, referer: 'not a url', allowedOrigins })).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
    expect(verifyOrigin({ origin: 'file:///etc/passwd', referer: null, allowedOrigins })).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
  });

  it('P4-CSRF-018 a wildcard allowlist entry never relaxes this check', () => {
    expect(
      verifyOrigin({ origin: 'https://anything.example', referer: null, allowedOrigins: ['*'] }),
    ).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
  });

  it('P4-CSRF-019 an empty allowlist refuses every origin', () => {
    expect(verifyOrigin({ origin: APP_ORIGIN, referer: null, allowedOrigins: [] })).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
  });
});

// ── Guard ────────────────────────────────────────────────────────────────────

/** A method without the opt-out decorator. */
class StrictController {
  create(): void {
    // Unreachable: these stubs only stand in for a route handler during metadata lookup.
  }
}

/** A method decorated with `@SkipCsrf()`. */
class SkippingController {
  @SkipCsrf()
  create(): void {
    // Unreachable, as above.
  }
}

/** A controller whose whole surface opts out. */
@SkipCsrf()
class SkippingClassController {
  create(): void {
    // Unreachable, as above.
  }
}

interface RequestStub {
  readonly method?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly auth?: { readonly csrfSecretHash?: string };
}

/**
 * Minimal HTTP `ExecutionContext`.
 *
 * Deliberately not a real Nest application: the guard reads only `switchToHttp().getRequest()`,
 * `getHandler()`, `getClass()` and the metadata attached to those two, so booting the whole app
 * (which would require a database and a session) would prove nothing extra here.
 */
function contextFor(
  request: RequestStub,
  controller: Type<unknown>,
  handler: () => void,
): ExecutionContext {
  const stub = {
    getClass: () => controller,
    getHandler: () => handler,
    getArgs: () => [],
    getArgByIndex: () => undefined,
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
      getNext: () => ({}),
    }),
    switchToRpc: () => {
      throw new Error('The CSRF guard only runs in an HTTP context');
    },
    switchToWs: () => {
      throw new Error('The CSRF guard only runs in an HTTP context');
    },
  };
  // The stub implements the members the guard reads; Nest's own `getType`/`switchToRpc`
  // generics are exhaustive in a way a hand-written stub cannot express.
  return stub as unknown as ExecutionContext;
}

function guardFor(config: AppConfig): CsrfGuard {
  return new CsrfGuard(new Reflector(), config);
}

/** Runs a guard invocation and returns the rejection it must raise. */
function refusal(run: () => unknown): ForbiddenException {
  try {
    run();
  } catch (error) {
    if (error instanceof ForbiddenException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the CSRF guard to refuse the request');
}

/** Resolves the rejection exactly as the API error boundary would serialise it. */
function envelopeOf(exception: ForbiddenException) {
  const mapped = mapExceptionToError(exception);
  return apiErrorEnvelopeSchema.parse({
    error: {
      code: mapped.code,
      message: mapped.message,
      requestId: null,
      ...(mapped.details === undefined ? {} : { details: [...mapped.details] }),
    },
  });
}

describe('CSRF guard (P4-CSRF)', () => {
  const config = buildConfig();
  const validToken = VALID_TOKEN;
  const sessionHash = hashSecret(validToken);

  function strictContext(request: RequestStub) {
    return contextFor(request, StrictController, StrictController.prototype.create);
  }

  it('P4-CSRF-030 a POST without a CSRF header is rejected with the documented error envelope', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `saas_session=session-secret; ${CSRF_COOKIE}=${validToken}`,
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    );

    const envelope = envelopeOf(exception);
    expect(envelope.error.code).toBe('FORBIDDEN');
    expect(envelope.error.details).toEqual([{ path: 'csrf', message: 'missing_header' }]);
    expect(envelope.error.requestId).toBeNull();
  });

  it('P4-CSRF-031 a GET passes without any token or origin', () => {
    expect(guardFor(config).canActivate(strictContext({ method: 'GET', headers: {} }))).toBe(true);
    expect(
      guardFor(config).canActivate(
        strictContext({ method: 'GET', headers: { origin: 'https://evil.example.net' } }),
      ),
    ).toBe(true);
  });

  it('P4-CSRF-032 HEAD and OPTIONS pass, and the method is matched case-insensitively', () => {
    expect(guardFor(config).canActivate(strictContext({ method: 'HEAD' }))).toBe(true);
    expect(guardFor(config).canActivate(strictContext({ method: 'OPTIONS' }))).toBe(true);
    // A lowercase verb must still be treated as state changing, not as "unknown method".
    expect(
      refusal(() =>
        guardFor(config).canActivate(
          strictContext({ method: 'post', headers: { origin: APP_ORIGIN } }),
        ),
      ).getStatus(),
    ).toBe(403);
  });

  it('P4-CSRF-033 a state-changing request with a valid origin and token passes', () => {
    expect(
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `saas_session=session-secret; ${CSRF_COOKIE}=${validToken}`,
            [CSRF_HEADER_NAME]: validToken,
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    ).toBe(true);
  });

  it('P4-CSRF-034 a planted cookie is refused even though the header echoes it', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `${CSRF_COOKIE}=${ATTACKER_TOKEN}`,
            [CSRF_HEADER_NAME]: ATTACKER_TOKEN,
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    );

    expect(envelopeOf(exception).error.details).toEqual([
      { path: 'csrf', message: 'session_mismatch' },
    ]);
  });

  it('P4-CSRF-035 an unauthenticated request is refused as a session mismatch', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'DELETE',
          headers: {
            origin: APP_ORIGIN,
            cookie: `${CSRF_COOKIE}=${validToken}`,
            [CSRF_HEADER_NAME]: validToken,
          },
        }),
      ),
    );

    expect(envelopeOf(exception).error.details).toEqual([
      { path: 'csrf', message: 'session_mismatch' },
    ]);
  });

  it('P4-CSRF-036 a disallowed origin is refused before the token is inspected', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({ method: 'PATCH', headers: { origin: 'https://evil.example.net' } }),
      ),
    );

    const envelope = envelopeOf(exception);
    expect(envelope.error.code).toBe('FORBIDDEN');
    expect(envelope.error.details).toEqual([{ path: 'origin', message: 'not_allowed' }]);
  });

  it('P4-CSRF-037 a request with no origin headers is refused as missing', () => {
    const exception = refusal(() => guardFor(config).canActivate(strictContext({ method: 'PUT' })));

    expect(envelopeOf(exception).error.details).toEqual([{ path: 'origin', message: 'missing' }]);
  });

  it('P4-CSRF-038 a duplicated token header is treated as absent, not resolved', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `${CSRF_COOKIE}=${validToken}`,
            [CSRF_HEADER_NAME]: [validToken, ATTACKER_TOKEN],
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    );

    expect(envelopeOf(exception).error.details).toEqual([
      { path: 'csrf', message: 'missing_header' },
    ]);
  });

  it('P4-CSRF-039 a duplicated CSRF cookie is treated as absent, not resolved', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `${CSRF_COOKIE}=${validToken}; ${CSRF_COOKIE}=${ATTACKER_TOKEN}`,
            [CSRF_HEADER_NAME]: validToken,
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    );

    expect(envelopeOf(exception).error.details).toEqual([
      { path: 'csrf', message: 'missing_cookie' },
    ]);
  });

  it('P4-CSRF-040 @SkipCsrf() on a handler bypasses the token check only', () => {
    const skipping = contextFor(
      { method: 'POST', headers: { origin: APP_ORIGIN } },
      SkippingController,
      SkippingController.prototype.create,
    );

    // No cookie and no header, yet allowed: login and registration run before a session
    // exists, so they cannot present a session-bound token.
    expect(guardFor(config).canActivate(skipping)).toBe(true);
  });

  it('P4-CSRF-041 @SkipCsrf() on a controller bypasses the token check only', () => {
    const skipping = contextFor(
      { method: 'POST', headers: { origin: APP_ORIGIN } },
      SkippingClassController,
      SkippingClassController.prototype.create,
    );

    expect(guardFor(config).canActivate(skipping)).toBe(true);
  });

  it('P4-CSRF-042 @SkipCsrf() does not bypass origin validation', () => {
    // A pre-session endpoint is still a login-CSRF target, and the browser always sends an
    // Origin header, so the origin check stays in force.
    const exception = refusal(() =>
      guardFor(config).canActivate(
        contextFor(
          { method: 'POST', headers: { origin: 'https://evil.example.net' } },
          SkippingController,
          SkippingController.prototype.create,
        ),
      ),
    );

    expect(envelopeOf(exception).error.details).toEqual([
      { path: 'origin', message: 'not_allowed' },
    ]);
  });

  it('P4-CSRF-043 a rejection never echoes the supplied token', () => {
    const exception = refusal(() =>
      guardFor(config).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `${CSRF_COOKIE}=${ATTACKER_TOKEN}`,
            [CSRF_HEADER_NAME]: ATTACKER_TOKEN,
          },
          auth: { csrfSecretHash: sessionHash },
        }),
      ),
    );

    const serialised = JSON.stringify(exception.getResponse());
    expect(serialised).not.toContain(ATTACKER_TOKEN);
    expect(serialised).not.toContain(validToken);
    expect(JSON.stringify(envelopeOf(exception))).not.toContain(ATTACKER_TOKEN);
  });

  it('P4-CSRF-044 reads the cookie secret with the configured CSRF cookie name', () => {
    const renamed = buildConfig({ AUTH_CSRF_COOKIE_NAME: 'custom_csrf' });
    const token = validToken;

    // The default cookie name must not be honoured once the configuration renames it.
    expect(
      refusal(() =>
        guardFor(renamed).canActivate(
          strictContext({
            method: 'POST',
            headers: {
              origin: APP_ORIGIN,
              cookie: `${CSRF_COOKIE}=${token}`,
              [CSRF_HEADER_NAME]: token,
            },
            auth: { csrfSecretHash: hashSecret(token) },
          }),
        ),
      ).getStatus(),
    ).toBe(403);

    expect(
      guardFor(renamed).canActivate(
        strictContext({
          method: 'POST',
          headers: {
            origin: APP_ORIGIN,
            cookie: `custom_csrf=${token}`,
            [CSRF_HEADER_NAME]: token,
          },
          auth: { csrfSecretHash: hashSecret(token) },
        }),
      ),
    ).toBe(true);

    expect(readCsrfSecret(`custom_csrf=${token}`, renamed.auth.csrfCookieName)).toBe(token);
  });
});
