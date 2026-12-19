import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Application and API security (catalogue section M, SEC-201 … SEC-220).
 *
 * These cases are written from the attacker's side: each one states the payload a hostile
 * client would send and the observable answer that proves the control held. Two rules are
 * applied throughout, because both have caught wrong tests in this phase already:
 *
 *  - A refusal is never asserted as a bare status code. Every status assertion prints the
 *    response envelope, so a 403 from the authorization guard is distinguishable from a 403
 *    produced by a broken fixture.
 *  - "Denied" is always paired with "and the target is unchanged". A cross-tenant request that
 *    answers 403 but still committed the write is not a passing security test, so the second
 *    half of every cross-tenant case re-reads the victim's state with the victim's own
 *    credentials.
 *
 * Cases that need a *tight* rate limit boot their own application instance with the limit
 * lowered through the harness overrides rather than making thirty real requests: the shipped
 * default (30 invitations per administrator per hour) exists to stop a mail relay, not to be
 * reached by a test.
 */

const API = '/api/v1';

type Method = 'get' | 'post' | 'patch' | 'delete';

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string | string[] | undefined>;
}

/** A cookie jar client, so a request carries the same session the browser would. */
class ApiClient {
  private readonly jar = new Map<string, string>();

  constructor(private readonly harness: AuthHarness) {}

  async get(path: string): Promise<Answer> {
    return await this.send('get', path);
  }

  async post(path: string, body?: unknown): Promise<Answer> {
    return await this.send('post', path, body ?? {});
  }

  async patch(path: string, body?: unknown): Promise<Answer> {
    return await this.send('patch', path, body ?? {});
  }

  async del(path: string): Promise<Answer> {
    return await this.send('delete', path);
  }

  /** Extra request headers, for the header-substitution case. */
  async getWith(path: string, headers: Record<string, string>): Promise<Answer> {
    return await this.send('get', path, undefined, headers);
  }

  /** The session secret as the browser would hold it, for the redaction case. */
  cookies(): string[] {
    return [...this.jar.values()];
  }

  private async send(
    method: Method,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Answer> {
    let pending = this.harness.http()[method](`${API}${path}`).set('origin', this.harness.origin);
    if (this.jar.size > 0) {
      const header = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
      pending = pending.set('cookie', header);
    }
    const csrf = this.jar.get(this.harness.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') {
      pending = pending.set(CSRF_HEADER_NAME, csrf);
    }
    for (const [name, value] of Object.entries(extraHeaders)) {
      pending = pending.set(name, value);
    }
    if (body !== undefined) {
      pending = pending.send(body as object);
    }
    const response = await pending;
    this.absorb(response.headers as Record<string, string | string[] | undefined>);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
      headers: response.headers as Record<string, string | string[] | undefined>,
    };
  }

  private absorb(headers: Record<string, string | string[] | undefined>): void {
    const raw = headers['set-cookie'];
    const lines = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    for (const line of lines) {
      const [pair] = line.split(';');
      if (pair === undefined) continue;
      const separator = pair.indexOf('=');
      if (separator === -1) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (/max-age=0\b/iu.test(line) || value === '') {
        this.jar.delete(name);
      } else {
        this.jar.set(name, value);
      }
    }
  }
}

let harness: AuthHarness;

/** One registered, verified, signed-in owner with a tenant and one workspace. */
interface Principal {
  readonly client: ApiClient;
  readonly email: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly workspaceId: string;
}

let alice: Principal;
let bob: Principal;

function expectStatus(answer: Answer, expected: number, what: string): Answer {
  expect(
    answer.status,
    `${what} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
  ).toBe(expected);
  return answer;
}

/** Denied means 403 or 404 — never 200 — and the envelope must not describe the resource. */
function expectDenied(answer: Answer, what: string, forbidden: readonly string[]): void {
  expect(
    [403, 404],
    `${what} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
  ).toContain(answer.status);
  const text = JSON.stringify(answer.body);
  for (const secret of forbidden) {
    expect(text, `${what} leaked "${secret}" in its refusal`).not.toContain(secret);
  }
}

function stringField(answer: Answer, name: string): string {
  const value = answer.body[name];
  if (typeof value !== 'string') {
    throw new Error(`response has no string field ${name}: ${JSON.stringify(answer.body)}`);
  }
  return value;
}

async function principal(label: string, tenantName: string): Promise<Principal> {
  const client = new ApiClient(harness);
  const email = harness.email(label);

  expectStatus(
    await client.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  expectStatus(
    await client.post('/auth/email/verification/confirm', { token: harness.capturedToken(email) }),
    200,
    `verify ${label}`,
  );
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `login ${label}`,
  );
  const me = expectStatus(await client.get('/auth/me'), 200, `me ${label}`);
  const user = me.body['user'];
  if (typeof user !== 'object' || user === null) {
    throw new Error(`no user in me answer: ${JSON.stringify(me.body)}`);
  }
  const userId = (user as Record<string, unknown>)['id'];
  if (typeof userId !== 'string') throw new Error('no user id');

  const tenant = expectStatus(
    await client.post('/tenants', { name: tenantName }),
    201,
    `create tenant ${label}`,
  );
  const tenantId = stringField(tenant, 'id');

  const workspace = expectStatus(
    await client.post(`/tenants/${tenantId}/workspaces`, { name: `${tenantName} workspace` }),
    201,
    `create workspace ${label}`,
  );
  const nested = workspace.body['workspace'];
  if (typeof nested !== 'object' || nested === null) {
    throw new Error(`no workspace in answer: ${JSON.stringify(workspace.body)}`);
  }
  const workspaceId = (nested as Record<string, unknown>)['id'];
  if (typeof workspaceId !== 'string') throw new Error('no workspace id');

  return { client, email, userId, tenantId, tenantName, workspaceId };
}

beforeAll(async () => {
  harness = await createAuthHarness();
  alice = await principal('sec-alice', 'Sec Alice Tenant');
  bob = await principal('sec-bob', 'Sec Bob Tenant');
}, 240_000);

afterAll(async () => {
  await harness.close();
});

/** The victim's own view of its state, used to prove a refused write changed nothing. */
async function bobTenantName(): Promise<string> {
  const answer = expectStatus(
    await bob.client.get(`/tenants/${bob.tenantId}`),
    200,
    'bob reads own tenant',
  );
  return stringField(answer, 'name');
}

async function bobWorkspaceStatus(): Promise<string> {
  const answer = expectStatus(
    await bob.client.get(`/tenants/${bob.tenantId}/workspaces/${bob.workspaceId}`),
    200,
    'bob reads own workspace',
  );
  // The single-workspace read answers `{ workspace: {...} }`, unlike the list below.
  const nested = answer.body['workspace'];
  if (typeof nested !== 'object' || nested === null) {
    throw new Error(`no workspace in answer: ${JSON.stringify(answer.body)}`);
  }
  const status = (nested as Record<string, unknown>)['status'];
  if (typeof status !== 'string') throw new Error('no workspace status');
  return status;
}

describe('injection and mass assignment (SEC-201, SEC-202)', () => {
  it('SEC-201 injection payloads in every user-controlled text field are stored as data', async () => {
    const payloads = [
      "'; drop table tenants; --",
      "' or 1=1 --",
      '"); delete from tenant_memberships; --',
      '\\"; select pg_sleep(5); --',
    ];

    // Tenant and workspace names accept free text, so this is a field that genuinely reaches
    // SQL. Each payload must round-trip byte for byte: a driver that interpolated it would
    // either raise a syntax error (500) or destroy the row.
    for (const [index, payload] of payloads.entries()) {
      const tenantName = `${payload} ${String(index)}`;
      const created = await alice.client.post('/tenants', { name: tenantName });
      expectStatus(created, 201, `create tenant with payload ${String(index)}`);

      const read = expectStatus(
        await alice.client.get(`/tenants/${stringField(created, 'id')}`),
        200,
        `read tenant ${String(index)}`,
      );
      expect(read.body['name'], 'the stored name was altered, which means it was interpreted').toBe(
        tenantName,
      );

      const workspace = expectStatus(
        await alice.client.post(`/tenants/${stringField(created, 'id')}/workspaces`, {
          name: `${payload} ws`,
        }),
        201,
        `create workspace with payload ${String(index)}`,
      );
      const nested = workspace.body['workspace'];
      if (typeof nested !== 'object' || nested === null) throw new Error('no workspace');
      expect((nested as Record<string, unknown>)['name']).toBe(`${payload} ws`);
    }

    // The same payloads through the email fields are refused by validation before any
    // statement is prepared — a 500 here would mean the payload reached the driver.
    for (const payload of payloads) {
      const registration = await alice.client.post('/auth/register', {
        email: `${payload}@example.com`,
        password: TEST_PASSWORD,
      });
      expectStatus(registration, 400, `register with injected email "${payload}"`);

      const login = await alice.client.post('/auth/login', {
        email: payload,
        password: TEST_PASSWORD,
      });
      expectStatus(login, 400, `login with injected email "${payload}"`);

      const invitation = await alice.client.post(`/tenants/${alice.tenantId}/invitations`, {
        email: `${payload}@example.com`,
        role: 'tenant_member',
      });
      expectStatus(invitation, 400, `invite with injected email "${payload}"`);
    }

    // Nothing was dropped, and the injected text created no account.
    const tables = await harness.sql<{ tenants: string | null; memberships: string | null }>(
      "select to_regclass('public.tenants')::text as tenants, to_regclass('public.tenant_memberships')::text as memberships",
      [],
      null,
    );
    expect(tables[0]?.tenants).not.toBeNull();
    expect(tables[0]?.memberships).not.toBeNull();

    const injectedUsers = await harness.sql<{ count: number }>(
      "select count(*)::int as count from users where email_normalized like '%drop table%' or email_normalized like '%or 1=1%'",
      [],
      null,
    );
    expect(injectedUsers[0]?.count).toBe(0);
  });

  it('SEC-202 mass-assignment fields are refused and cannot move authority', async () => {
    const payloads = [
      { name: 'Renamed by attacker', ownerId: bob.userId },
      { name: 'Renamed by attacker', status: 'suspended' },
      { name: 'Renamed by attacker', tenantId: bob.tenantId },
      { name: 'Renamed by attacker', role: 'tenant_owner' },
    ];

    for (const [index, payload] of payloads.entries()) {
      const answer = await alice.client.patch(`/tenants/${alice.tenantId}`, payload);
      expectStatus(answer, 400, `tenant patch with extra field ${String(index)}`);
    }

    // Registration carries the account-state fields an attacker would want to set.
    const registration = await harness
      .http()
      .post(`${API}/auth/register`)
      .set('origin', harness.origin)
      .send({
        email: harness.email('sec202-mass'),
        password: TEST_PASSWORD,
        status: 'active',
        role: 'platform_super_admin',
        emailVerifiedAt: new Date().toISOString(),
      });
    expect(registration.status, JSON.stringify(registration.body)).toBe(400);

    // A workspace cannot be created into, or moved to, another tenant by body field.
    expectStatus(
      await alice.client.post(`/tenants/${alice.tenantId}/workspaces`, {
        name: 'Sneaky workspace',
        tenantId: bob.tenantId,
      }),
      400,
      'workspace create with tenantId',
    );
    expectStatus(
      await alice.client.patch(`/tenants/${alice.tenantId}/workspaces/${alice.workspaceId}`, {
        name: 'Moved workspace',
        tenantId: bob.tenantId,
      }),
      400,
      'workspace patch with tenantId',
    );

    // Workspace membership accepts a userId and a role, never a tenant of its own.
    expectStatus(
      await alice.client.post(
        `/tenants/${alice.tenantId}/workspaces/${alice.workspaceId}/members`,
        {
          userId: bob.userId,
          role: 'workspace_admin',
          tenantId: bob.tenantId,
        },
      ),
      400,
      'workspace member with tenantId',
    );

    // Authority and lifecycle state are unchanged by all of the above.
    const memberships = await harness.sql<{ role_id: string }>(
      'select role_id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [alice.tenantId, alice.userId],
      { userId: alice.userId, tenantId: alice.tenantId },
    );
    expect(memberships.map((row) => row.role_id)).toEqual(['tenant_owner']);

    const tenants = await harness.sql<{ status: string; name: string }>(
      'select status, name from tenants where id = $1',
      [alice.tenantId],
      { userId: alice.userId, tenantId: alice.tenantId },
    );
    expect(tenants[0]?.status).toBe('active');
    expect(tenants[0]?.name).toBe(alice.tenantName);
  });
});

describe('cross-tenant access (SEC-203, SEC-204, SEC-205)', () => {
  it('SEC-203 every tenant resource family refuses a cross-tenant identifier', async () => {
    const forbidden = [bob.tenantName, bob.email, bob.workspaceId];

    const attempts: readonly { readonly what: string; readonly run: () => Promise<Answer> }[] = [
      { what: 'read tenant', run: async () => await alice.client.get(`/tenants/${bob.tenantId}`) },
      {
        what: 'list workspaces',
        run: async () => await alice.client.get(`/tenants/${bob.tenantId}/workspaces`),
      },
      {
        what: 'list members',
        run: async () => await alice.client.get(`/tenants/${bob.tenantId}/members`),
      },
      {
        what: 'list invitations',
        run: async () => await alice.client.get(`/tenants/${bob.tenantId}/invitations`),
      },
      {
        what: 'rename tenant',
        run: async () =>
          await alice.client.patch(`/tenants/${bob.tenantId}`, { name: 'Owned by alice' }),
      },
      {
        what: 'suspend tenant',
        run: async () => await alice.client.post(`/tenants/${bob.tenantId}/suspend`),
      },
      {
        what: 'remove member',
        run: async () => await alice.client.del(`/tenants/${bob.tenantId}/members/${bob.userId}`),
      },
      {
        what: 'change member role',
        run: async () =>
          await alice.client.patch(`/tenants/${bob.tenantId}/members/${bob.userId}`, {
            role: 'tenant_member',
          }),
      },
      {
        what: 'create invitation',
        run: async () =>
          await alice.client.post(`/tenants/${bob.tenantId}/invitations`, {
            email: harness.email('sec203-invite'),
            role: 'tenant_member',
          }),
      },
      {
        what: 'claim ownership',
        // A correct step-up proof is supplied on purpose: the refusal under test is the
        // authorization one, not a missing re-authentication.
        run: async () =>
          await alice.client.post(`/tenants/${bob.tenantId}/ownership/transfer`, {
            userId: alice.userId,
            password: TEST_PASSWORD,
          }),
      },
      {
        what: 'read workspace',
        run: async () =>
          await alice.client.get(`/tenants/${bob.tenantId}/workspaces/${bob.workspaceId}`),
      },
      {
        what: 'list workspace members',
        run: async () =>
          await alice.client.get(`/tenants/${bob.tenantId}/workspaces/${bob.workspaceId}/members`),
      },
    ];

    for (const attempt of attempts) {
      expectDenied(await attempt.run(), `SEC-203 ${attempt.what} across tenants`, forbidden);
    }

    // The victim is untouched: same name, still active, still the sole owner.
    expect(await bobTenantName()).toBe(bob.tenantName);
    const owners = await harness.sql<{ count: number }>(
      "select count(*)::int as count from tenant_memberships where tenant_id = $1 and role_id = 'tenant_owner' and status = 'active'",
      [bob.tenantId],
      { userId: bob.userId, tenantId: bob.tenantId },
    );
    expect(owners[0]?.count).toBe(1);
  });

  it('SEC-204 a foreign workspace id is refused inside an owned tenant path', async () => {
    const base = `/tenants/${alice.tenantId}/workspaces/${bob.workspaceId}`;
    const forbidden = [bob.tenantName, bob.workspaceId];

    expectDenied(await alice.client.get(base), 'SEC-204 read via substituted workspace', forbidden);
    expectDenied(
      await alice.client.patch(base, { name: 'Captured' }),
      'SEC-204 rename via substituted workspace',
      forbidden,
    );
    expectDenied(
      await alice.client.post(`${base}/archive`),
      'SEC-204 archive via substituted workspace',
      forbidden,
    );
    expectDenied(
      await alice.client.get(`${base}/members`),
      'SEC-204 members via substituted workspace',
      forbidden,
    );
    expectDenied(
      await alice.client.post(`${base}/members`, { userId: alice.userId, role: 'workspace_admin' }),
      'SEC-204 add member via substituted workspace',
      forbidden,
    );

    // The workspace is still active in its own tenant.
    expect(await bobWorkspaceStatus()).toBe('active');
  });

  it('SEC-205 a substituted tenant id is refused in the path, the body, the query and the header', async () => {
    const forbidden = [bob.tenantName, bob.email];

    // Path: covered by SEC-203; repeated here as the control for the other three channels.
    expectDenied(
      await alice.client.get(`/tenants/${bob.tenantId}`),
      'SEC-205 tenant id in path',
      forbidden,
    );

    // Header: the selector is a hint, never authority.
    expectDenied(
      await alice.client.getWith(`/tenants/${bob.tenantId}`, {
        'x-tenant-id': bob.tenantId,
      }),
      'SEC-205 tenant id in header',
      forbidden,
    );

    // Header on a list: the answer may only describe alice's own tenants.
    const listed = expectStatus(
      await alice.client.getWith('/tenants', { 'x-tenant-id': bob.tenantId }),
      200,
      'SEC-205 list with foreign selector',
    );
    const tenants = listed.body['tenants'];
    expect(Array.isArray(tenants)).toBe(true);
    // The list answers membership entries, whose key for the tenant is `tenantId`.
    const ids = (tenants as Record<string, unknown>[]).map((row) => row['tenantId']);
    expect(ids).toContain(alice.tenantId);
    expect(ids).not.toContain(bob.tenantId);

    // Query: an unsupported filter cannot widen the result set either.
    const queried = await alice.client.get(`/tenants?tenantId=${bob.tenantId}`);
    expect(queried.status, JSON.stringify(queried.body)).toBe(200);
    expect(JSON.stringify(queried.body)).not.toContain(bob.tenantName);

    // Body: a workspace created with a foreign tenant in the body lands in alice's tenant.
    const created = await alice.client.post(`/tenants/${alice.tenantId}/workspaces`, {
      name: 'Body tenant workspace',
      tenantId: bob.tenantId,
    });
    // Either the strict schema refuses the field, or the field is ignored — both are safe,
    // and the second assertion is the one that matters.
    expect([201, 400]).toContain(created.status);
    if (created.status === 201) {
      const nested = created.body['workspace'];
      const workspaceId =
        typeof nested === 'object' && nested !== null
          ? (nested as Record<string, unknown>)['id']
          : undefined;
      const rows = await harness.sql<{ tenant_id: string }>(
        'select tenant_id from workspaces where id = $1',
        [workspaceId],
        { userId: alice.userId, tenantId: alice.tenantId },
      );
      expect(rows[0]?.tenant_id).toBe(alice.tenantId);
    }
  });
});

describe('rendering and redirect safety (SEC-209, SEC-210)', () => {
  it('SEC-209 an XSS payload in a display field is stored verbatim and never served as HTML', async () => {
    const payload = '<img src=x onerror="alert(1)">';
    const created = expectStatus(
      await alice.client.post('/tenants', { name: payload }),
      201,
      'create tenant with markup name',
    );

    const read = expectStatus(
      await alice.client.get(`/tenants/${stringField(created, 'id')}`),
      200,
      'read tenant with markup name',
    );
    // The API stores and returns the exact bytes. It does not escape, and it must not: the
    // value is data, and the escaping belongs at render time. What the API owes the browser is
    // a content type that cannot be interpreted as markup.
    expect(read.body['name']).toBe(payload);
    expect(String(read.headers['content-type'])).toContain('application/json');
    expect(read.headers['content-disposition']).toBeUndefined();

    // The same field through the registration path (display name).
    const registration = await harness
      .http()
      .post(`${API}/auth/register`)
      .set('origin', harness.origin)
      .send({
        email: harness.email('sec209'),
        password: TEST_PASSWORD,
        displayName: payload,
      });
    expectStatus(
      {
        status: registration.status,
        body: registration.body as Record<string, unknown>,
        headers: {},
      },
      202,
      'register with markup display name',
    );
    expect(String(registration.headers['content-type'])).toContain('application/json');
    expect(JSON.stringify(registration.body)).not.toContain('<img');
  });

  it('SEC-210 a redirect target supplied by the client is refused on every entry point', async () => {
    const absolute = 'https://evil.example/steal';

    const login = await alice.client.post('/auth/login', {
      email: alice.email,
      password: TEST_PASSWORD,
      returnTo: absolute,
    });
    expectStatus(login, 400, 'login with returnTo');
    expect(login.headers['location']).toBeUndefined();

    const forgot = await alice.client.post('/auth/password/forgot', {
      email: alice.email,
      returnTo: absolute,
      redirect: absolute,
    });
    expectStatus(forgot, 400, 'forgot password with redirect');
    expect(forgot.headers['location']).toBeUndefined();

    const verification = await alice.client.post('/auth/email/verification/request', {
      email: alice.email,
      returnTo: absolute,
    });
    expectStatus(verification, 400, 'verification request with returnTo');
    expect(verification.headers['location']).toBeUndefined();

    // Invitation acceptance takes a return path, but only a safe relative one.
    const invitation = expectStatus(
      await alice.client.post(`/tenants/${alice.tenantId}/invitations`, {
        email: harness.email('sec210'),
        role: 'tenant_member',
      }),
      201,
      'invite for SEC-210',
    );
    expect(stringField(invitation, 'email')).toBe(harness.email('sec210'));
    const token = harness.capturedToken(harness.email('sec210'));
    const invitee = new ApiClient(harness);
    expectStatus(
      await invitee.post('/auth/register', {
        email: harness.email('sec210'),
        password: TEST_PASSWORD,
      }),
      202,
      'register SEC-210 invitee',
    );
    expectStatus(
      await invitee.post('/auth/email/verification/confirm', {
        token: harness.capturedToken(harness.email('sec210')),
      }),
      200,
      'verify SEC-210 invitee',
    );
    expectStatus(
      await invitee.post('/auth/login', {
        email: harness.email('sec210'),
        password: TEST_PASSWORD,
      }),
      200,
      'login SEC-210 invitee',
    );

    const refused = await invitee.post('/invitations/accept', { token, returnPath: absolute });
    expectStatus(refused, 400, 'accept with absolute return path');
    expect(refused.headers['location']).toBeUndefined();

    // A relative destination is accepted, and the token still works afterwards.
    const accepted = await invitee.post('/invitations/accept', {
      token,
      returnPath: '/workspaces',
    });
    expectStatus(accepted, 200, 'accept with relative return path');
  });
});

describe('request bounds, rate limits and response hygiene (SEC-211, SEC-212, SEC-214, SEC-218)', () => {
  it('SEC-211 oversized bodies and absurd URLs are bounded', async () => {
    const oversized = 'x'.repeat(harness.config.http.bodyLimitBytes + 2048);
    const response = await harness
      .http()
      .post(`${API}/auth/register`)
      .set('origin', harness.origin)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: harness.email('sec211'), password: oversized }));
    expect(response.status, JSON.stringify(response.body)).toBe(413);
    expect((response.body as Record<string, unknown>)['error']).toBeDefined();

    // Deliberately not a run of `a`: a later assertion in this file searches the log stream
    // for absence of a 64-character `a` placeholder, and the request path is logged, so a
    // path made of `a` would trip it and turn that search into a tautology.
    const longPath = await alice.client.get(`/tenants/${'Zq7'.repeat(1500)}`);
    expect([400, 403, 404, 414]).toContain(longPath.status);

    // The oversized attempt created no account.
    const rows = await harness.sql<{ count: number }>(
      'select count(*)::int as count from users where email_normalized = $1',
      [harness.email('sec211')],
      null,
    );
    expect(rows[0]?.count).toBe(0);
  });

  it('SEC-214 logs of Phase 4 flows contain no credential, token or session secret', async () => {
    const email = harness.email('sec214');
    expectStatus(
      await alice.client.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      'register SEC-214',
    );
    const verificationToken = harness.capturedToken(email);

    expectStatus(
      await alice.client.post('/auth/password/forgot', { email }),
      202,
      'forgot SEC-214',
    );
    const resetToken = harness.capturedToken(email);

    // Cookies held by the client are the session and CSRF secrets; none may reach a log sink.
    const cookies = alice.client.cookies();
    expect(cookies.length).toBeGreaterThan(0);

    const text = harness.logs.text();

    // Positive control first. Without it every assertion below could pass on an empty or
    // truncated log stream and prove nothing at all: this line proves the register request of
    // this very flow was logged, so the same stream is what the negative checks search.
    expect(text, 'no request-completed line for the SEC-214 registration was logged').toContain(
      '/auth/register',
    );
    expect(text.length).toBeGreaterThan(2000);

    expect(text).not.toContain(TEST_PASSWORD);
    expect(text, 'the verification token was logged').not.toContain(verificationToken);
    expect(text, 'the reset token was logged').not.toContain(resetToken);
    for (const cookie of cookies) {
      expect(text, 'a session or CSRF cookie value was logged').not.toContain(cookie);
    }
    expect(text.toLowerCase()).not.toContain('authorization: bearer');
    // The MFA encryption key is deliberately *not* searched for by value here. Its local
    // placeholder is a run of one repeated character, which any long identifier in a logged
    // request path can also produce — the first version of this test failed on exactly that
    // coincidence, which is the signature of an assertion that cannot discriminate. MFA
    // secret handling is covered by MFA-079 (encrypted at rest) and MFA-080 (absent from logs).
  });

  it('SEC-218 hardening headers are present on Phase 4 responses, including refusals', async () => {
    const denied = await alice.client.get(`/tenants/${bob.tenantId}`);
    const ok = await alice.client.get('/auth/me');

    for (const [label, answer] of [
      ['refusal', denied],
      ['success', ok],
    ] as const) {
      expect(answer.headers['x-content-type-options'], label).toBe('nosniff');
      expect(answer.headers['x-frame-options'], label).toBe('DENY');
      expect(answer.headers['referrer-policy'], label).toBe('no-referrer');
      expect(answer.headers['cache-control'], label).toBe('no-store');
      expect(answer.headers['x-powered-by'], label).toBeUndefined();
      expect(answer.headers['strict-transport-security'], label).toBeUndefined();
    }
  });
});

/**
 * The limits themselves.
 *
 * This block boots its own instance with the limits lowered, so the shipped default stays the
 * operational value and the test stays fast. Two properties are checked per endpoint: the
 * bound exists, and it is applied *before* the write, so a refused attempt leaves no row.
 */
describe('effective rate limits (SEC-212)', () => {
  let tight: AuthHarness;
  let client: ApiClient;

  beforeAll(async () => {
    tight = await createAuthHarness({
      INVITATION_RATE_LIMIT_ATTEMPTS: '3',
      INVITATION_RATE_LIMIT_WINDOW_SECONDS: '900',
      AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '2',
      AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS: '900',
    });
    client = new ApiClient(tight);
  }, 240_000);

  afterAll(async () => {
    await tight.close();
  });

  function tightStatus(answer: Answer, expected: number, what: string): Answer {
    expect(
      answer.status,
      `${what} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
    ).toBe(expected);
    return answer;
  }

  it('SEC-212 registration is bounded per address and the refusal names a retry', async () => {
    const email = tight.email('sec212-register');

    tightStatus(
      await client.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      'register 1',
    );
    tightStatus(
      await client.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      'register 2',
    );
    const refused = tightStatus(
      await client.post('/auth/register', { email, password: TEST_PASSWORD }),
      429,
      'register 3',
    );
    expect(JSON.stringify(refused.body)).toContain('RATE_LIMITED');
    expect(JSON.stringify(refused.body)).toContain('retry_after_seconds');
  });

  it('SEC-212 invitation creation is bounded, and a refused invitation writes nothing', async () => {
    const ownerEmail = tight.email('sec212-owner');
    tightStatus(
      await client.post('/auth/register', { email: ownerEmail, password: TEST_PASSWORD }),
      202,
      'tight register owner',
    );
    tightStatus(
      await client.post('/auth/email/verification/confirm', {
        token: tight.capturedToken(ownerEmail),
      }),
      200,
      'tight verify owner',
    );
    tightStatus(
      await client.post('/auth/login', { email: ownerEmail, password: TEST_PASSWORD }),
      200,
      'tight login owner',
    );
    const tenant = tightStatus(
      await client.post('/tenants', { name: 'Tight Tenant' }),
      201,
      'tight tenant',
    );

    const user = tightStatus(await client.get('/auth/me'), 200, 'tight me');
    const tightUser = user.body['user'];
    if (typeof tightUser !== 'object' || tightUser === null) throw new Error('no tight user');
    const ownerId = (tightUser as Record<string, unknown>)['id'];
    if (typeof ownerId !== 'string') throw new Error('no tight user id');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      tightStatus(
        await client.post(`/tenants/${stringField(tenant, 'id')}/invitations`, {
          email: tight.email(`sec212-invite-${String(attempt)}`),
          role: 'tenant_member',
        }),
        201,
        `invitation ${String(attempt)}`,
      );
    }

    const refused = tightStatus(
      await client.post(`/tenants/${stringField(tenant, 'id')}/invitations`, {
        email: tight.email('sec212-invite-refused'),
        role: 'tenant_member',
      }),
      429,
      'invitation beyond the budget',
    );
    expect(JSON.stringify(refused.body)).toContain('RATE_LIMITED');

    // The refused address has no invitation: the limit runs before the insert. The count is
    // taken inside the tenant's own scope — at `null` scope RLS hides every row, which would
    // make this assertion pass whether or not the guard worked.
    const rows = await tight.sql<{ count: number }>(
      'select count(*)::int as count from invitations where email_normalized = $1',
      [tight.email('sec212-invite-refused')],
      { userId: ownerId, tenantId: stringField(tenant, 'id') },
    );
    expect(rows[0]?.count).toBe(0);
  });
});
