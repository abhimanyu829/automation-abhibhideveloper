import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Authorization dependency outage (SEC-220).
 *
 * The rule under test is that no endpoint may fall back to global, default-tenant or
 * administrator access when the authorization dependency cannot be read. The dependency that
 * matters is the database: session, membership and permission state all live in it.
 *
 * The shape of this test is what makes it evidence rather than decoration. A first version
 * only sent unauthenticated requests to a broken instance — but those are refused for lack of a
 * session whether or not the database is up, so it would have passed on a product that fails
 * open. Instead:
 *
 *  1. a real session is created on a healthy instance, and the same cookie is shown to work
 *     there (positive control);
 *  2. the *same* cookie is presented to a second instance whose database is a closed port;
 *  3. that instance must refuse it — it may not validate the cookie by assumption, may not
 *     answer with any tenant, and may not describe the store's internals in the refusal.
 *
 * The difference between steps 1 and 2 is the outage alone, which is what the case is about.
 */

const API = '/api/v1';

/** A port nothing listens on: connection refused, immediately, on every query. */
const UNREACHABLE_DATABASE = 'postgres://saas_app:unreachable@127.0.0.1:1/saas';

let healthy: AuthHarness;
let outage: AuthHarness;
let cookieHeader: string;
let csrfHeader: string;
let tenantId: string;

beforeAll(async () => {
  healthy = await createAuthHarness();
  const email = healthy.email('sec220');
  const jar = new Map<string, string>();

  /** Sends a request carrying the accumulated cookies and CSRF token, like a browser. */
  const call = async (
    method: 'get' | 'post',
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown; readonly headers: unknown }> => {
    let pending = healthy.http()[method](`${API}${path}`).set('origin', healthy.origin);
    if (jar.size > 0) {
      pending = pending.set(
        'cookie',
        [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
      );
    }
    const csrf = jar.get(healthy.config.auth.csrfCookieName);
    if (csrf !== undefined) pending = pending.set(CSRF_HEADER_NAME, csrf);
    if (body !== undefined) pending = pending.send(body as object);
    const response = await pending;
    const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
    const lines = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    for (const line of lines) {
      const [pair] = line.split(';');
      if (pair === undefined) continue;
      const separator = pair.indexOf('=');
      if (separator === -1) continue;
      jar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
      const value = pair.slice(separator + 1).trim();
      if (/max-age=0\b/iu.test(line) || value === '') {
        jar.delete(pair.slice(0, separator).trim());
      }
    }
    return { status: response.status, body: response.body, headers: response.headers };
  };

  const register = await call('post', '/auth/register', { email, password: TEST_PASSWORD });
  expect(register.status, JSON.stringify(register.body)).toBe(202);

  const verify = await call('post', '/auth/email/verification/confirm', {
    token: healthy.capturedToken(email),
  });
  expect(verify.status, JSON.stringify(verify.body)).toBe(200);

  const login = await call('post', '/auth/login', { email, password: TEST_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const sessionSecret = jar.get(healthy.config.auth.sessionCookieName);
  const csrfSecret = jar.get(healthy.config.auth.csrfCookieName);
  if (sessionSecret === undefined) throw new Error('login set no session cookie');
  if (csrfSecret === undefined) throw new Error('login set no CSRF cookie');
  cookieHeader = `${healthy.config.auth.sessionCookieName}=${sessionSecret}`;
  csrfHeader = csrfSecret;

  const tenant = await call('post', '/tenants', { name: 'Outage Control Tenant' });
  expect(tenant.status, JSON.stringify(tenant.body)).toBe(201);
  tenantId = String((tenant.body as Record<string, unknown>)['id']);

  outage = await createAuthHarness({ DATABASE_URL: UNREACHABLE_DATABASE });
}, 240_000);

afterAll(async () => {
  await outage.close();
  await healthy.close();
});

describe('authorization dependency outage (SEC-220)', () => {
  it('SEC-220/P5-219 a session that works on a healthy instance is refused when the database is gone', async () => {
    // Positive control: this cookie is genuinely valid and this tenant genuinely exists, so a
    // refusal below cannot be explained by a bad fixture.
    const control = await healthy
      .http()
      .get(`${API}/tenants/${tenantId}`)
      .set('cookie', cookieHeader);
    expect(control.status, JSON.stringify(control.body)).toBe(200);

    const refused: readonly { readonly what: string; readonly run: () => Promise<unknown> }[] = [
      {
        what: 'tenant read',
        run: async () =>
          await outage.http().get(`${API}/tenants/${tenantId}`).set('cookie', cookieHeader),
      },
      {
        what: 'tenant list',
        run: async () => await outage.http().get(`${API}/tenants`).set('cookie', cookieHeader),
      },
      {
        what: 'auth/me',
        run: async () => await outage.http().get(`${API}/auth/me`).set('cookie', cookieHeader),
      },
    ];

    for (const attempt of refused) {
      const response = (await attempt.run()) as { readonly status: number; readonly body: unknown };
      const body = JSON.stringify(response.body ?? '');

      expect(
        [200, 201, 202, 204],
        `${attempt.what} treated an unverifiable session as valid: ${String(response.status)} ${body}`,
      ).not.toContain(response.status);

      // Fail closed, without describing the store: no stack, no driver error, no address.
      expect(body).not.toMatch(/at\s+\w+\s+\(/u);
      expect(body).not.toContain('ECONNREFUSED');
      expect(body).not.toContain('postgres://');
      expect(body).not.toContain('127.0.0.1:1');
      // And certainly not the tenant it could not look up.
      expect(body).not.toContain('Outage Control Tenant');
    }
  });

  it('OPS-225 a database outage during tenant creation leaves no partial tenant, owner or workspace', async () => {
    // What the user can observe about their own tenant is the real check: a partially
    // created tenant would show up here as a tenant, an owner membership or a default
    // workspace that survived an attempt the API refused.
    const before = await healthy.http().get(`${API}/tenants`).set('cookie', cookieHeader);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    const tenantsBefore = JSON.stringify(before.body);

    const attempt = (await outage
      .http()
      .post(`${API}/tenants`)
      .set('origin', outage.origin)
      .set('cookie', cookieHeader)
      .set(CSRF_HEADER_NAME, csrfHeader)
      .send({ name: 'Survives only if the outage was ignored' })) as {
      readonly status: number;
      readonly body: unknown;
    };
    expect([200, 201], JSON.stringify(attempt.body)).not.toContain(attempt.status);

    const after = await healthy.http().get(`${API}/tenants`).set('cookie', cookieHeader);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(
      JSON.stringify(after.body),
      'the tenant list changed across an attempt that should have created nothing',
    ).toBe(tenantsBefore);

    // And the existing tenant still has exactly the workspace the bootstrap gave it.
    const workspaces = await healthy
      .http()
      .get(`${API}/tenants/${tenantId}/workspaces`)
      .set('cookie', cookieHeader);
    expect(workspaces.status, JSON.stringify(workspaces.body)).toBe(200);
    expect(JSON.stringify(workspaces.body)).not.toContain(
      'Survives only if the outage was ignored',
    );
  });

  it('SEC-220 a write is refused rather than committed into a default tenant', async () => {
    const response = (await outage
      .http()
      .post(`${API}/tenants`)
      .set('cookie', cookieHeader)
      .set(CSRF_HEADER_NAME, csrfHeader)
      .send({ name: 'Should never exist' })) as { readonly status: number; readonly body: unknown };

    expect([200, 201], JSON.stringify(response.body)).not.toContain(response.status);

    // The healthy instance, which can still read its database, did not gain such a tenant
    // through the broken one.
    const listed = await healthy.http().get(`${API}/tenants`).set('cookie', cookieHeader);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain('Should never exist');
  });
});
