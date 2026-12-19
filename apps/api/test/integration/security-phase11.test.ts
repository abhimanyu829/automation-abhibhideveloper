import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import {
  createAuthHarness,
  TEST_PASSWORD,
  type AuthClient,
  type AuthHarness,
} from '../helpers/auth-harness';

/**
 * Phase 11 security gaps over real HTTP, for billing, usage and admin routes. Cases already
 * covered elsewhere (CORS preflight allowlist, stack traces on errors, tenant-member checkout
 * refusal, usage header spoofing) are not repeated. This file adds the unauthenticated, customer-
 * on-admin, foreign-tenant, credentialed-CORS, CSRF, malformed-input and error-leak cases.
 */

const API = API_V1_PREFIX;
const RUN = Math.random().toString(36).slice(2, 8);

let harness: AuthHarness;
let owner: AuthClient;
let tenantId: string;
let foreignTenantId: string;
let foreignOwner: AuthClient;

async function signedIn(label: string): Promise<AuthClient> {
  const email = harness.email(`sec11-${label}-${RUN}`);
  const client = harness.client();
  expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);
  expect(
    (await client.post('/email/verification/confirm', { token: harness.capturedToken(email) }))
      .status,
  ).toBe(200);
  expect((await client.post('/login', { email, password: TEST_PASSWORD })).status).toBe(200);
  return client;
}

/** Sends a request carrying the client's cookies. CSRF header and origin are opt-in. */
function withCookies(
  client: AuthClient,
  method: 'get' | 'post',
  path: string,
  opts: { csrf?: boolean; origin?: boolean; headers?: Record<string, string>; body?: object } = {},
) {
  const jar = client.snapshot();
  const headers: Record<string, string> = {
    cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    ...opts.headers,
  };
  if (opts.origin !== false) headers['origin'] = harness.origin;
  const csrf = jar.get(harness.config.auth.csrfCookieName);
  if (opts.csrf !== false && csrf !== undefined) headers['x-csrf-token'] = csrf;
  const pending = harness.http()[method](`${API}${path}`).set(headers);
  return method === 'post' ? pending.send(opts.body ?? {}) : pending;
}

async function createTenant(client: AuthClient, name: string): Promise<string> {
  const response = await withCookies(client, 'post', '/tenants', { body: { name } });
  expect(response.status).toBe(201);
  return String((response.body as { id: unknown }).id);
}

beforeAll(async () => {
  harness = await createAuthHarness();
  owner = await signedIn('owner');
  foreignOwner = await signedIn('foreign');
  tenantId = await createTenant(owner, `Sec11 A ${RUN}`);
  foreignTenantId = await createTenant(foreignOwner, `Sec11 B ${RUN}`);
}, 120_000);

afterAll(async () => {
  await harness.close();
});

describe('phase 11 API security gaps', () => {
  it('answers 401 to unauthenticated callers on billing, usage and admin routes', async () => {
    const calls: Array<['get' | 'post', string]> = [
      ['get', '/billing/subscription'],
      ['get', '/billing/payments'],
      ['post', '/billing/checkout'],
      ['get', '/usage/summary'],
      ['get', '/admin/usage'],
      ['get', '/admin/billing/plans'],
    ];
    for (const [method, path] of calls) {
      const pending = harness.http()[method](`${API}${path}`).set('origin', harness.origin);
      const response = await (method === 'post' ? pending.send({}) : pending);
      expect(response.status, `${method} ${path}`).toBe(401);
    }
  });

  it('answers 403 to a tenant owner on staff-only routes', async () => {
    for (const path of [
      '/admin/usage',
      '/admin/billing/plans',
      '/admin/billing/subscriptions',
      '/admin/ai/providers',
    ]) {
      const response = await withCookies(owner, 'get', path, {
        headers: { 'x-tenant-id': tenantId },
      });
      expect(response.status, path).toBe(403);
    }
  });

  it('returns no data for a tenant the caller does not belong to', async () => {
    for (const path of ['/billing/subscription', '/usage/summary']) {
      const response = await withCookies(owner, 'get', path, {
        headers: { 'x-tenant-id': foreignTenantId },
      });
      expect([403, 404], path).toContain(response.status);
      expect(JSON.stringify(response.body)).not.toContain(foreignTenantId);
    }
  });

  it('grants no CORS grant to an unapproved origin on a billing route', async () => {
    const evil = 'https://evil.example';
    const preflight = await harness
      .http()
      .options(`${API}/billing/subscription/cancel`)
      .set('Origin', evil)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-csrf-token');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

    const actual = await withCookies(owner, 'get', '/billing/subscription', {
      origin: false,
      headers: { origin: evil, 'x-tenant-id': tenantId },
    });
    expect(actual.headers['access-control-allow-origin']).toBeUndefined();
    expect(actual.headers['access-control-allow-credentials']).toBeUndefined();

    const approved = await withCookies(owner, 'get', '/billing/subscription', {
      headers: { 'x-tenant-id': tenantId },
    });
    expect(approved.headers['access-control-allow-origin']).toBe(harness.origin);
    expect(approved.headers['access-control-allow-credentials']).toBe('true');
  });

  it('refuses state-changing cookie requests that carry no CSRF token', async () => {
    for (const path of ['/billing/checkout', '/billing/subscription/cancel']) {
      const response = await withCookies(owner, 'post', path, {
        csrf: false,
        headers: { 'x-tenant-id': tenantId },
        body: { priceId: randomUUID(), idempotencyKey: `k-${randomUUID()}` },
      });
      expect(response.status, path).toBe(403);
    }
  });

  it('rejects a malformed priceId with 400 and does not echo internals', async () => {
    const response = await withCookies(owner, 'post', '/billing/checkout', {
      headers: { 'x-tenant-id': tenantId },
      body: { priceId: "'; drop table prices;--", idempotencyKey: `k-${randomUUID()}` },
    });
    expect(response.status).toBe(400);
    expectNoInternals(JSON.stringify(response.body));
  });

  it('rejects a malformed workspaceId with 400 and does not echo internals', async () => {
    const response = await withCookies(owner, 'get', '/usage/summary?workspaceId=not-a-uuid', {
      headers: { 'x-tenant-id': tenantId },
    });
    expect(response.status).toBe(400);
    expectNoInternals(JSON.stringify(response.body));
  });

  it('leaks no stack, SQL or hostname in an unknown-route error', async () => {
    const response = await withCookies(owner, 'get', `/does-not-exist-${RUN}`);
    expect(response.status).toBe(404);
    expectNoInternals(JSON.stringify(response.body));
  });
});

function expectNoInternals(text: string): void {
  const lower = text.toLowerCase();
  expect(lower).not.toMatch(/\bat\s+\S+\s+\(.*:\d+:\d+\)/u);
  expect(lower).not.toContain('node_modules');
  expect(lower).not.toContain('select ');
  expect(lower).not.toContain('from ');
  expect(lower).not.toContain('pg_');
  expect(lower).not.toContain('localhost');
  expect(lower).not.toContain('drop table');
}
