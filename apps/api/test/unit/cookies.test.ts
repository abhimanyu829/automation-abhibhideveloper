import { describe, expect, it } from 'vitest';
import { parseSetCookie } from 'cookie';
import {
  absoluteSessionLifetimeSeconds,
  csrfCookieAttributes,
  readCsrfSecret,
  readSessionSecret,
  serializeClearedCookie,
  serializeCsrfCookie,
  serializeSessionCookie,
  sessionCookieAttributes,
} from '../../src/auth/cookies';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { envWith } from '../helpers/config-fixture';

/**
 * Session and CSRF cookie handling (SES-040, CSRF-011, CSRF-012).
 *
 * The property under test: a cookie is only as safe as its attribute set, and a duplicated
 * cookie name is a smuggling signal rather than a value to pick from.
 */
const SESSION_COOKIE = 'saas_session';
const CSRF_COOKIE = 'saas_csrf';

function buildConfig(overrides: Record<string, string> = {}): AppConfig {
  return parseEnvironment(envWith(overrides));
}

/** The default test environment never marks cookies Secure; these fixtures set it. */
const secureConfig = (): AppConfig => buildConfig({ AUTH_SESSION_COOKIE_SECURE: 'true' });
const insecureConfig = (): AppConfig => buildConfig({ AUTH_SESSION_COOKIE_SECURE: 'false' });

describe('session cookie attributes (P4-CK)', () => {
  it('P4-CK-001 the session cookie is HttpOnly, Lax, root-scoped and secure when configured', () => {
    const header = serializeSessionCookie(secureConfig(), 'session-secret-value');
    const parsed = parseSetCookie(header);

    expect(parsed.name).toBe(SESSION_COOKIE);
    expect(parsed.value).toBe('session-secret-value');
    expect(parsed.httpOnly).toBe(true);
    expect(parsed.sameSite).toBe('lax');
    expect(parsed.path).toBe('/');
    expect(parsed.secure).toBe(true);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).toContain('Secure');
  });

  it('P4-CK-002 a non-secure deployment keeps every other attribute and only drops Secure', () => {
    const header = serializeSessionCookie(insecureConfig(), 'session-secret-value');
    const parsed = parseSetCookie(header);

    // The `Secure` attribute is absent rather than "false": the parser only records the
    // attributes that were actually emitted.
    expect(parsed.secure).toBeUndefined();
    expect(header).not.toContain('Secure');
    expect(parsed.httpOnly).toBe(true);
    expect(parsed.sameSite).toBe('lax');
    expect(parsed.path).toBe('/');
  });

  it('P4-CK-003 the cookie is host-only: no Domain attribute is ever emitted', () => {
    const header = serializeSessionCookie(secureConfig(), 'session-secret-value');

    expect(parseSetCookie(header).domain).toBeUndefined();
    expect(header.toLowerCase()).not.toContain('domain=');
    // A host-only cookie is not sent to sibling subdomains, so a compromised
    // subdomain cannot receive the session cookie at all.
    expect(sessionCookieAttributes(secureConfig()).domain).toBeNull();
  });

  it('P4-CK-004 Max-Age is the absolute session lifetime in seconds and is positive', () => {
    const config = buildConfig({ AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS: '1' });
    const parsed = parseSetCookie(serializeSessionCookie(config, 'secret'));

    expect(absoluteSessionLifetimeSeconds(config)).toBe(3600);
    expect(parsed.maxAge).toBe(3600);
    expect(parsed.maxAge).toBeGreaterThan(0);

    const longer = buildConfig({ AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS: '24' });
    expect(parseSetCookie(serializeSessionCookie(longer, 'secret')).maxAge).toBe(86_400);
  });

  it('P4-CK-005 the exported attribute matrix is exactly the documented policy', () => {
    expect(sessionCookieAttributes(secureConfig())).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: true,
      maxAgeSeconds: 720 * 3600,
      domain: null,
    });
    expect(sessionCookieAttributes(insecureConfig()).secure).toBe(false);
  });
});

describe('CSRF cookie attributes (P4-CK)', () => {
  it('P4-CK-006 the CSRF cookie is readable by the browser client and shares the lifetime', () => {
    const config = secureConfig();
    const parsed = parseSetCookie(serializeCsrfCookie(config, 'csrf-secret-value'));
    const session = parseSetCookie(serializeSessionCookie(config, 'session-secret-value'));

    expect(parsed.name).toBe(CSRF_COOKIE);
    expect(parsed.value).toBe('csrf-secret-value');
    // The client has to read this value to echo it in a header, so it must not be HttpOnly.
    expect(parsed.httpOnly).toBeUndefined();
    expect(parsed.sameSite).toBe('lax');
    expect(parsed.path).toBe('/');
    expect(parsed.secure).toBe(true);
    expect(parsed.domain).toBeUndefined();
    expect(parsed.maxAge).toBe(session.maxAge);
  });

  it('P4-CK-007 the CSRF attribute matrix differs from the session matrix only in HttpOnly', () => {
    const config = secureConfig();
    expect(csrfCookieAttributes(config)).toEqual({
      ...sessionCookieAttributes(config),
      httpOnly: false,
    });
  });
});

describe('clearing cookies (P4-CK)', () => {
  it('P4-CK-008 clearing the session cookie sets Max-Age=0 and keeps the attributes', () => {
    const header = serializeClearedCookie(secureConfig(), SESSION_COOKIE);
    const parsed = parseSetCookie(header);

    expect(parsed.name).toBe(SESSION_COOKIE);
    expect(parsed.value).toBe('');
    expect(parsed.maxAge).toBe(0);
    // The removal has to match the stored cookie, or it simply creates a second one.
    expect(parsed.httpOnly).toBe(true);
    expect(parsed.path).toBe('/');
    expect(parsed.secure).toBe(true);
    expect(parsed.sameSite).toBe('lax');
    expect(parsed.domain).toBeUndefined();
  });

  it('P4-CK-009 clearing the CSRF cookie mirrors its readable (non-HttpOnly) form', () => {
    const parsed = parseSetCookie(serializeClearedCookie(secureConfig(), CSRF_COOKIE));

    expect(parsed.name).toBe(CSRF_COOKIE);
    expect(parsed.maxAge).toBe(0);
    expect(parsed.httpOnly).toBeUndefined();
    expect(parsed.path).toBe('/');
  });
});

describe('reading cookies defensively (P4-CK)', () => {
  it('P4-CK-010 finds the right value among several cookies', () => {
    const header = `other=1; ${SESSION_COOKIE}=session-value; ${CSRF_COOKIE}=csrf-value; last=2`;

    expect(readSessionSecret(header, SESSION_COOKIE)).toBe('session-value');
    expect(readCsrfSecret(header, CSRF_COOKIE)).toBe('csrf-value');
    // Names are distinct, so one secret can never be read through the other's name.
    expect(readCsrfSecret(header, SESSION_COOKIE)).toBe('session-value');
    expect(readSessionSecret(header, CSRF_COOKIE)).toBe('csrf-value');
    expect(readSessionSecret(header, 'absent')).toBeNull();
  });

  it('P4-CK-011 tolerates surrounding whitespace around the pair', () => {
    expect(readSessionSecret(`  ${SESSION_COOKIE} = session-value ; x=1`, SESSION_COOKIE)).toBe(
      'session-value',
    );
    expect(readSessionSecret(`a=1;${SESSION_COOKIE}=value`, SESSION_COOKIE)).toBe('value');
  });

  it('P4-CK-012 a value containing "=" or an encoded octet is returned intact', () => {
    expect(readSessionSecret(`${SESSION_COOKIE}=a=b; x=1`, SESSION_COOKIE)).toBe('a=b');
    expect(readSessionSecret(`${SESSION_COOKIE}=a%2Fb`, SESSION_COOKIE)).toBe('a/b');
  });

  it('P4-CK-013 a malformed header yields null instead of throwing', () => {
    const malformed: readonly (string | undefined)[] = [
      undefined,
      '',
      '   ',
      ';;;',
      'not-a-pair',
      `${SESSION_COOKIE}`,
      `${SESSION_COOKIE}=`,
      `${SESSION_COOKIE}=   `,
      '=value',
      'nonsense=',
    ];

    for (const header of malformed) {
      expect(readSessionSecret(header, SESSION_COOKIE)).toBeNull();
      expect(readCsrfSecret(header, CSRF_COOKIE)).toBeNull();
    }
  });

  it('P4-CK-014 a duplicated cookie name is rejected rather than resolved', () => {
    // Accepting one of two values would let an attacker plant a value this parser ignores
    // and a downstream consumer (or another proxy) honours.
    const duplicated = [
      `${SESSION_COOKIE}=first; ${SESSION_COOKIE}=second`,
      `${SESSION_COOKIE}=first;${SESSION_COOKIE}=first`,
      `${SESSION_COOKIE}=first; SAAS_SESSION=second`,
      `${SESSION_COOKIE}=first; saas_session=second; x=1`,
    ];

    for (const header of duplicated) {
      expect(readSessionSecret(header, SESSION_COOKIE)).toBeNull();
    }
    expect(readCsrfSecret(`${CSRF_COOKIE}=a; ${CSRF_COOKIE}=b`, CSRF_COOKIE)).toBeNull();
  });

  it('P4-CK-015 a duplicated unrelated cookie does not poison the session read', () => {
    expect(readSessionSecret(`trace=1; trace=2; ${SESSION_COOKIE}=value`, SESSION_COOKIE)).toBe(
      'value',
    );
  });
});
