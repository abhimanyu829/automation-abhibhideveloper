import { describe, expect, it, vi, type Mock } from 'vitest';
import { createSessionClient } from '@/lib/session-client';
import type { CsrfToken } from '@/lib/csrf';

/**
 * Transport-level tests for the identity and tenancy client.
 *
 * `fetch` is mocked at the boundary, so these assert the exact method, URL, headers and
 * body that leaves the application — the part a component test cannot see — and that a
 * server failure is mapped onto the documented failure shape rather than thrown.
 */

type FetchDouble = Mock<typeof fetch> & typeof fetch;

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly credentials: RequestCredentials | undefined;
  readonly cache: RequestCache | undefined;
}

/** Builds a fetch double that records every call and answers with one response. */
function fetchDouble(options: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}): { fetchImpl: FetchDouble; calls: Recorded[] } {
  const status = options.status ?? 200;
  const text =
    options.body === undefined
      ? ''
      : typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body);
  const calls: Recorded[] = [];

  const double = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = value;
    }
    calls.push({
      method: init?.method ?? 'GET',
      url: typeof input === 'string' ? input : String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
      credentials: init?.credentials,
      cache: init?.cache,
    });
    const responseHeaders = new Headers(options.headers ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => responseHeaders.get(name) },
      text: async () => text,
    } as unknown as Response;
  });

  return { fetchImpl: double as unknown as FetchDouble, calls };
}

const CSRF: CsrfToken = { headerName: 'x-csrf-token', token: 'csrf-token-value' };

/** A browser-shaped client: same origin, with the CSRF cookie readable. */
function browserClient(): {
  client: ReturnType<typeof createSessionClient>;
  calls: Recorded[];
} {
  const { fetchImpl, calls } = fetchDouble({ body: {} });
  const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });
  return { client, calls };
}

const ME_BODY = {
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'person@example.test',
    displayName: 'Person Example',
    emailVerified: true,
    status: 'active',
    mfaEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  memberships: [
    {
      tenantId: '22222222-2222-4222-8222-222222222222',
      tenantName: 'Example Tenant',
      tenantSlug: 'example-tenant',
      roleId: 'tenant_owner',
      status: 'active',
    },
  ],
  platformRole: null,
};

/** `tenantSummarySchema`: the profile shape, which carries no role. */
const TENANT_BODY = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Example Tenant',
  slug: 'example-tenant',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

/** `tenantMembershipEntrySchema`: the caller's own membership, the only source of their role. */
const MEMBERSHIP_ENTRY = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  tenantName: 'Example Tenant',
  tenantSlug: 'example-tenant',
  tenantStatus: 'active',
  role: 'tenant_owner',
  status: 'active',
  joinedAt: '2026-01-01T00:00:00.000Z',
};

/** `workspaceSummarySchema`. */
const WORKSPACE_BODY = {
  id: '55555555-5555-4555-8555-555555555555',
  name: 'Main',
  slug: 'main',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

/** `workspaceDetailResponseSchema`: the workspace plus its unprovisioned automation binding. */
const WORKSPACE_DETAIL_BODY = {
  workspace: WORKSPACE_BODY,
  automationBinding: {
    provider: 'activepieces',
    state: 'unassigned',
    externalProjectRef: null,
  },
};

describe('session client transport', () => {
  it('P4-WEB-001 keeps browser requests on this origin under the versioned prefix', async () => {
    const { fetchImpl, calls } = fetchDouble({ body: ME_BODY });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.me();

    expect(calls[0]?.url).toBe('/api/v1/auth/me');
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.credentials).toBe('include');
    expect(calls[0]?.cache).toBe('no-store');
  });

  it('P4-WEB-001 sends the CSRF header on every state-changing request and never on a read', async () => {
    const { client, calls } = browserClient();

    await client.me();
    await client.login({ email: 'person@example.test', password: 'correct horse battery' });

    expect(calls[0]?.headers['x-csrf-token']).toBeUndefined();
    expect(calls[1]?.headers['x-csrf-token']).toBe('csrf-token-value');
    expect(calls[1]?.headers['content-type']).toBe('application/json');
  });

  it('P4-WEB-001 sends no CSRF header when the cookie is absent, rather than inventing one', async () => {
    const { fetchImpl, calls } = fetchDouble({ status: 204 });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => null });

    const result = await client.logout();

    expect(result.ok).toBe(true);
    expect(calls[0]?.headers['x-csrf-token']).toBeUndefined();
  });

  it('P4-WEB-001 forwards the inbound cookie and sends no CSRF header on the server', async () => {
    const { fetchImpl, calls } = fetchDouble({ body: ME_BODY });
    const client = createSessionClient({
      baseUrl: 'https://api.example.test',
      fetchImpl,
      cookieSource: () => 'saas_session=opaque-secret; saas_csrf=csrf-token-value',
    });

    await client.me();

    expect(calls[0]?.url).toBe('https://api.example.test/api/v1/auth/me');
    expect(calls[0]?.headers['cookie']).toBe(
      'saas_session=opaque-secret; saas_csrf=csrf-token-value',
    );
    expect(calls[0]?.headers['x-csrf-token']).toBeUndefined();
  });
});

describe('session client identity calls', () => {
  it('P4-WEB-002 posts credentials to the login endpoint', async () => {
    const { fetchImpl, calls } = fetchDouble({
      body: { status: 'authenticated', user: ME_BODY.user },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.login({ email: 'person@example.test', password: 'correct horse' });

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('/api/v1/auth/login');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      email: 'person@example.test',
      password: 'correct horse',
    });
    expect(result.ok).toBe(true);
  });

  it('P4-WEB-002 accepts the generic 202 registration answer', async () => {
    const { fetchImpl, calls } = fetchDouble({
      status: 202,
      body: { status: 'pending_verification' },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.register({ email: 'new@example.test', password: 'a'.repeat(12) });

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('/api/v1/auth/register');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('pending_verification');
    }
  });

  it('P4-WEB-002 treats a 204 revocation as success with no body', async () => {
    const { fetchImpl, calls } = fetchDouble({ status: 204 });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.revokeSession('33333333-3333-4333-8333-333333333333');

    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.url).toBe('/api/v1/auth/sessions/33333333-3333-4333-8333-333333333333');
    expect(result).toEqual({ ok: true, data: null });
  });

  it('P4-WEB-002 encodes an identifier so it cannot forge a path', async () => {
    const { fetchImpl, calls } = fetchDouble({ status: 204 });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.revokeSession('../../auth/logout-all');

    expect(calls[0]?.url).toBe('/api/v1/auth/sessions/..%2F..%2Fauth%2Flogout-all');
  });

  it('P4-WEB-003 posts the MFA enrolment, confirmation and challenge calls', async () => {
    const { fetchImpl, calls } = fetchDouble({
      body: {
        otpauthUri: 'otpauth://totp/x',
        manualEntryKey: 'ABCDEF',
        recoveryCodes: ['a', 'b'],
      },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.beginMfaEnrollment();
    await client.confirmMfaEnrollment('123456');
    await client.disableMfa({ code: '123456' });

    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ['POST', '/api/v1/auth/mfa/enrollment'],
      ['POST', '/api/v1/auth/mfa/enrollment/confirm'],
      ['POST', '/api/v1/auth/mfa/disable'],
    ]);
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({ code: '123456' });
    // Only the supplied proof is sent: an absent password must not travel as null or "".
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({ code: '123456' });
  });
});

describe('session client tenancy calls', () => {
  it('P4-WEB-004 creates a tenant and parses the created record', async () => {
    const { fetchImpl, calls } = fetchDouble({ status: 201, body: TENANT_BODY });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.createTenant({ name: 'Example Tenant' });

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('/api/v1/tenants');
    // Only a name: the slug, owner membership and default workspace are created server-side.
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ name: 'Example Tenant' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.name).toBe('Example Tenant');
      expect(result.data.status).toBe('active');
      expect(result.data.slug).toBe('example-tenant');
    }
  });

  it('P4-WEB-004 unwraps the membership list and refuses a payload without it', async () => {
    const wrapped = fetchDouble({ body: { tenants: [MEMBERSHIP_ENTRY] } });
    const bare = fetchDouble({ body: [MEMBERSHIP_ENTRY] });

    const first = await createSessionClient({
      baseUrl: '',
      fetchImpl: wrapped.fetchImpl,
    }).listTenants();
    const second = await createSessionClient({
      baseUrl: '',
      fetchImpl: bare.fetchImpl,
    }).listTenants();

    expect(wrapped.calls[0]?.url).toBe('/api/v1/tenants');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data[0]?.role).toBe('tenant_owner');
      expect(first.data[0]?.tenantName).toBe('Example Tenant');
    }
    // A bare array is not the contract: it is reported as an unreadable response.
    expect(second.ok).toBe(false);
  });

  it('P4-WEB-004 reads one tenant, patches it, and suspends it', async () => {
    const { fetchImpl, calls } = fetchDouble({ body: TENANT_BODY });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.getTenant('22222222-2222-4222-8222-222222222222');
    await client.updateTenant('22222222-2222-4222-8222-222222222222', { name: 'Renamed' });
    await client.suspendTenant('22222222-2222-4222-8222-222222222222');
    await client.reactivateTenant('22222222-2222-4222-8222-222222222222');

    expect(calls[0]?.url).toBe('/api/v1/tenants/22222222-2222-4222-8222-222222222222');
    expect(calls[0]?.method).toBe('GET');
    expect(calls[1]?.method).toBe('PATCH');
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({ name: 'Renamed' });
    expect(calls[2]?.method).toBe('POST');
    expect(calls[2]?.url).toBe('/api/v1/tenants/22222222-2222-4222-8222-222222222222/suspend');
    expect(calls[2]?.headers['x-csrf-token']).toBe('csrf-token-value');
    expect(calls[3]?.url).toBe('/api/v1/tenants/22222222-2222-4222-8222-222222222222/reactivate');
  });

  it('P4-WEB-004 omits an unchanged field from the patch body', async () => {
    const { fetchImpl, calls } = fetchDouble({ body: TENANT_BODY });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.updateTenant('t-1', { slug: 'new-handle' });

    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ slug: 'new-handle' });
  });

  it('P4-WEB-004 sends offset pagination and parses the member page', async () => {
    const { fetchImpl, calls } = fetchDouble({
      body: {
        members: [
          {
            userId: '44444444-4444-4444-8444-444444444444',
            role: 'tenant_member',
            status: 'active',
            displayName: null,
            email: null,
            joinedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        page: { limit: 25, offset: 50, total: 51 },
      },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl });

    const result = await client.listTenantMembers('22222222-2222-4222-8222-222222222222', {
      limit: 25,
      offset: 50,
    });

    expect(calls[0]?.url).toBe(
      '/api/v1/tenants/22222222-2222-4222-8222-222222222222/members?limit=25&offset=50',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.members[0]?.role).toBe('tenant_member');
      expect(result.data.page.total).toBe(51);
    }
  });

  it('P4-WEB-004 patches a member role and removes a member', async () => {
    const { fetchImpl, calls } = fetchDouble({
      body: {
        userId: '44444444-4444-4444-8444-444444444444',
        role: 'tenant_admin',
        status: 'active',
        displayName: null,
        email: null,
        joinedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const patched = await client.updateTenantMemberRole('tenant-1', 'user-1', 'tenant_admin');

    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toBe('/api/v1/tenants/tenant-1/members/user-1');
    // `updateTenantMemberRequestSchema` names the field `role`, and refuses `tenant_owner`.
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ role: 'tenant_admin' });
    expect(patched.ok).toBe(true);

    const removal = fetchDouble({ status: 204 });
    const remover = createSessionClient({
      baseUrl: '',
      fetchImpl: removal.fetchImpl,
      csrf: () => CSRF,
    });
    const removed = await remover.removeTenantMember('tenant-1', 'user-1');

    expect(removal.calls[0]?.method).toBe('DELETE');
    expect(removal.calls[0]?.url).toBe('/api/v1/tenants/tenant-1/members/user-1');
    expect(removed).toEqual({ ok: true, data: null });
  });

  it('P4-WEB-005 addresses every workspace route under the tenant prefix', async () => {
    const { fetchImpl, calls } = fetchDouble({ status: 201, body: WORKSPACE_DETAIL_BODY });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    await client.listWorkspaces('t-1');
    const created = await client.createWorkspace('t-1', { name: 'Main' });
    await client.getWorkspace('t-1', 'ws-1');
    await client.updateWorkspace('t-1', 'ws-1', { name: 'Renamed' });
    await client.archiveWorkspace('t-1', 'ws-1');
    await client.restoreWorkspace('t-1', 'ws-1');
    await client.listWorkspaceMembers('t-1', 'ws-1');

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET /api/v1/tenants/t-1/workspaces',
      'POST /api/v1/tenants/t-1/workspaces',
      'GET /api/v1/tenants/t-1/workspaces/ws-1',
      'PATCH /api/v1/tenants/t-1/workspaces/ws-1',
      'POST /api/v1/tenants/t-1/workspaces/ws-1/archive',
      'POST /api/v1/tenants/t-1/workspaces/ws-1/restore',
      'GET /api/v1/tenants/t-1/workspaces/ws-1/members',
    ]);
    // The body carries a name only: the tenant comes from the path, the handle from the server.
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({ name: 'Main' });
    // Creation answers with the workspace *and* its automation binding, which is unassigned.
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.data.workspace.id).toBe(WORKSPACE_BODY.id);
      expect(created.data.automationBinding.state).toBe('unassigned');
      expect(created.data.automationBinding.externalProjectRef).toBeNull();
    }
  });
});

describe('session client failure mapping', () => {
  it('P4-WEB-006 reports a 401 without throwing', async () => {
    const { fetchImpl } = fetchDouble({
      status: 401,
      body: { error: { code: 'UNAUTHENTICATED', message: 'Sign in', requestId: 'req-1' } },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl });

    const result = await client.me();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('UNAUTHENTICATED');
      expect(result.error.status).toBe(401);
      expect(result.error.requestId).toBe('req-1');
    }
  });

  it('P4-WEB-006 surfaces the mail-unavailable code and its status', async () => {
    const { fetchImpl } = fetchDouble({
      status: 503,
      body: {
        error: {
          code: 'MAIL_UNAVAILABLE',
          message: 'Email delivery is not configured',
          requestId: 'req-2',
        },
      },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.register({ email: 'a@example.test', password: 'aaaaaaaaaaaa' });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MAIL_UNAVAILABLE');
      expect(result.error.status).toBe(503);
    }
  });

  it('P4-WEB-006 keeps field-level detail from a validation envelope', async () => {
    const { fetchImpl } = fetchDouble({
      status: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          requestId: 'req-3',
          details: [{ path: 'password', message: 'Password must be at least 12 characters' }],
        },
      },
    });
    const client = createSessionClient({ baseUrl: '', fetchImpl, csrf: () => CSRF });

    const result = await client.login({ email: 'a@example.test', password: 'aaaaaaaaaaaa' });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.[0]?.path).toBe('password');
    }
  });

  it('P4-WEB-006 rejects a tenancy payload that does not carry an identity', async () => {
    const { fetchImpl } = fetchDouble({ body: { unexpected: true } });
    const client = createSessionClient({ baseUrl: '', fetchImpl });

    const result = await client.listTenants();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_RESPONSE');
    }
  });
});
