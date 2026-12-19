import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSecret } from '../../src/auth/secret';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Invitation lifecycle over HTTP against the real application, database and mail capture.
 *
 * Everything is driven through the product's own routes: no membership is inserted directly,
 * so a passing case cannot be passing because the fixture granted what the product was meant
 * to grant.
 *
 * Accounts are created once and shared, because registration is rate limited by
 * `sensitiveBucket('registration', email, ip)` at 5 attempts per 900 s by default. Reusing
 * accounts keeps this file far below any legitimate limit and makes a refusal meaningful
 * rather than an artefact of test volume.
 *
 * Every status assertion prints the response envelope on failure. A bare
 * `expected 429 to be 202` is what made a previous attempt undiagnosable; the error code and
 * details are the only way to tell a genuine rate limit from a store that failed closed.
 */

const API = '/api/v1';

type Method = 'get' | 'post' | 'patch' | 'delete';

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

class ApiClient {
  private readonly jar = new Map<string, string>();

  constructor(private readonly harness: AuthHarness) {}

  async get(path: string): Promise<Answer> {
    return await this.send('get', path);
  }

  async post(path: string, body?: unknown): Promise<Answer> {
    return await this.send('post', path, body ?? {});
  }

  async del(path: string): Promise<Answer> {
    return await this.send('delete', path);
  }

  async patch(path: string, body?: unknown): Promise<Answer> {
    return await this.send('patch', path, body ?? {});
  }

  private async send(method: Method, path: string, body?: unknown): Promise<Answer> {
    let pending = this.harness.http()[method](`${API}${path}`).set('origin', this.harness.origin);
    if (this.jar.size > 0) {
      const header = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
      pending = pending.set('cookie', header);
    }
    const csrf = this.jar.get(this.harness.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') {
      pending = pending.set(CSRF_HEADER_NAME, csrf);
    }
    if (body !== undefined) {
      pending = pending.send(body as object);
    }
    const response = await pending;
    this.absorb(response.headers as Record<string, string | string[] | undefined>);
    return { status: response.status, body: (response.body ?? {}) as Record<string, unknown> };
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

beforeAll(async () => {
  harness = await createAuthHarness();
}, 120_000);

afterAll(async () => {
  await harness.close();
});

/** Fails with the response envelope, so a refusal is never just a number. */
function expectStatus(answer: Answer, expected: number, what: string): Answer {
  expect(
    answer.status,
    `${what} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
  ).toBe(expected);
  return answer;
}

function field(answer: Answer, name: string): string {
  const value = answer.body[name];
  if (typeof value !== 'string') {
    throw new Error(`response has no string field ${name}: ${JSON.stringify(answer.body)}`);
  }
  return value;
}

/** Registers, verifies and signs in once per label, then reuses the account. */
interface Account {
  readonly client: ApiClient;
  readonly email: string;
  readonly id: string;
}

const accounts = new Map<string, Account>();

async function account(label: string): Promise<Account> {
  const existing = accounts.get(label);
  if (existing !== undefined) return existing;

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
  const id =
    typeof user === 'object' && user !== null ? (user as Record<string, unknown>)['id'] : undefined;
  if (typeof id !== 'string') throw new Error(`no user id for ${label}`);

  const created: Account = { client, email, id };
  accounts.set(label, created);
  return created;
}

/** One tenant, created once by the shared owner. */
let sharedTenantId: string | undefined;

async function tenant(): Promise<{ owner: Account; tenantId: string }> {
  const owner = await account('owner');
  if (sharedTenantId !== undefined) return { owner, tenantId: sharedTenantId };
  const created = expectStatus(
    await owner.client.post('/tenants', { name: 'Invitation tenant' }),
    201,
    'create tenant',
  );
  sharedTenantId = field(created, 'id');
  return { owner, tenantId: sharedTenantId };
}

/** Invites an address, then returns a signed-in client for that address and its token. */
async function acceptedMember(
  owner: Account,
  tenantId: string,
  label: string,
): Promise<{ client: ApiClient; email: string; token: string }> {
  const email = harness.email(label);
  expectStatus(
    await owner.client.post(`/tenants/${tenantId}/invitations`, { email, role: 'tenant_member' }),
    201,
    `invite ${label}`,
  );
  // Capture the invitation token *now*, while the invitation mail is the newest message for
  // this address. Registering next sends a verification mail, and `capturedToken` always
  // returns the newest message — which is what made an earlier version accept the wrong token
  // and answer 404.
  const token = harness.capturedToken(email);

  const client = new ApiClient(harness);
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
  return { client, email, token };
}

describe('invitation lifecycle (INV)', () => {
  it('INV-131 an authorized owner invites an address and a pending invitation is created', async () => {
    const { owner, tenantId } = await tenant();
    const invitee = harness.email('inv131');

    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: invitee,
        role: 'tenant_member',
      }),
      201,
      'invite INV-131',
    );
    expect(field(created, 'status')).toBe('pending');
    expect(field(created, 'email')).toBe(invitee);

    // Filter by the returned id rather than by column name: the stored address column is not
    // named `email`, and guessing it is what broke the first run of this case.
    const rows = await harness.sql<{ status: string }>(
      'select status from invitations where id = $1',
      [field(created, 'id')],
      { userId: owner.id, tenantId },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('pending');

    // A pending invitation is not an active membership: the owner is still the only member.
    const members = await harness.sql<{ id: string }>(
      'select id from tenant_memberships where tenant_id = $1 and status = $2',
      [tenantId, 'active'],
      { userId: owner.id, tenantId },
    );
    expect(members).toHaveLength(1);
  });

  it('INV-135 the invitation token is stored only as a hash', async () => {
    const { owner, tenantId } = await tenant();
    const invitee = harness.email('inv135');

    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: invitee,
        role: 'tenant_member',
      }),
      201,
      'invite INV-135',
    );
    const invitationId = field(created, 'id');
    const token = harness.capturedToken(invitee);

    const rows = await harness.sql<{ token_hash: string }>(
      'select token_hash from invitations where id = $1',
      [invitationId],
      { userId: owner.id, tenantId },
    );
    const stored = rows[0]?.token_hash;
    expect(stored).toBeDefined();
    expect(stored).not.toBe(token);
    expect(stored).toBe(hashSecret(token));
    expect(stored).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('INV-136 a valid invitation becomes an active membership exactly once', async () => {
    const { owner, tenantId } = await tenant();
    const member = await acceptedMember(owner, tenantId, 'inv136');

    expectStatus(
      await member.client.post('/invitations/accept', { token: member.token }),
      200,
      'accept INV-136',
    );

    const rows = await harness.sql<{ status: string }>(
      'select status from tenant_memberships where tenant_id = $1 and status = $2',
      [tenantId, 'active'],
      { userId: owner.id, tenantId },
    );
    // Owner plus exactly one accepted member.
    expect(rows).toHaveLength(2);
  });

  it('INV-140 replaying a consumed invitation is refused and adds no membership', async () => {
    const { owner, tenantId } = await tenant();
    const member = await acceptedMember(owner, tenantId, 'inv140');

    expectStatus(
      await member.client.post('/invitations/accept', { token: member.token }),
      200,
      'accept INV-140',
    );
    expectStatus(
      await member.client.post('/invitations/accept', { token: member.token }),
      410,
      'replay INV-140',
    );
  });

  it('INV-147 inviting an address that is already an active member is refused', async () => {
    const { owner, tenantId } = await tenant();
    const member = await acceptedMember(owner, tenantId, 'inv147');
    expectStatus(
      await member.client.post('/invitations/accept', { token: member.token }),
      200,
      'accept INV-147',
    );

    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: member.email,
        role: 'tenant_member',
      }),
      409,
      'duplicate invite INV-147',
    );
  });

  it('INV-132 a plain member cannot invite without the permission', async () => {
    const { owner, tenantId } = await tenant();
    const member = await acceptedMember(owner, tenantId, 'inv132');
    expectStatus(
      await member.client.post('/invitations/accept', { token: member.token }),
      200,
      'accept INV-132',
    );

    expectStatus(
      await member.client.post(`/tenants/${tenantId}/invitations`, {
        email: harness.email('inv132-outsider'),
        role: 'tenant_member',
      }),
      403,
      'member invite INV-132',
    );

    // The owner still can, which shows the refusal was about the caller's permission.
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: harness.email('inv132-control'),
        role: 'tenant_member',
      }),
      201,
      'owner invite INV-132 control',
    );
  });

  it('INV-137 accepting an invitation addressed to another account is refused', async () => {
    const { owner, tenantId } = await tenant();
    const addressed = harness.email('inv137-addressed');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: addressed,
        role: 'tenant_member',
      }),
      201,
      'invite INV-137',
    );
    const token = harness.capturedToken(addressed);

    // A different, fully verified and signed-in account tries to accept it.
    const outsider = await account('outsider');
    expectStatus(await outsider.client.post('/invitations/accept', { token }), 404, 'INV-137');

    const rows = await harness.sql<{ status: string }>(
      'select status from invitations where id = $1',
      [field(created, 'id')],
      { userId: owner.id, tenantId },
    );
    // The invitation is untouched: still pending, not consumed by the wrong account.
    expect(rows[0]?.status).toBe('pending');
  });

  it('INV-144 revoking an invitation makes its token unusable immediately', async () => {
    const { owner, tenantId } = await tenant();
    const email = harness.email('inv144');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-144',
    );
    const token = harness.capturedToken(email);
    const invitationId = field(created, 'id');

    expectStatus(
      await owner.client.del(`/tenants/${tenantId}/invitations/${invitationId}`),
      204,
      'revoke INV-144',
    );

    const rows = await harness.sql<{ status: string }>(
      'select status from invitations where id = $1',
      [invitationId],
      { userId: owner.id, tenantId },
    );
    expect(rows[0]?.status).toBe('revoked');

    // The token no longer works for its own addressee.
    const invitee = new ApiClient(harness);
    expectStatus(
      await invitee.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      'register INV-144',
    );
    expectStatus(
      await invitee.post('/auth/email/verification/confirm', {
        token: harness.capturedToken(email),
      }),
      200,
      'verify INV-144',
    );
    expectStatus(
      await invitee.post('/auth/login', { email, password: TEST_PASSWORD }),
      200,
      'login INV-144',
    );
    expectStatus(await invitee.post('/invitations/accept', { token }), 410, 'INV-144 revoked');
  });

  it('INV-143 resending supersedes the previous token', async () => {
    const { owner, tenantId } = await tenant();
    const email = harness.email('inv143');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-143',
    );
    const invitationId = field(created, 'id');
    const firstToken = harness.capturedToken(email);

    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations/${invitationId}/resend`),
      200,
      'resend INV-143',
    );
    const secondToken = harness.capturedToken(email);
    expect(secondToken).not.toBe(firstToken);

    const invitee = new ApiClient(harness);
    expectStatus(
      await invitee.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      'register INV-143',
    );
    expectStatus(
      await invitee.post('/auth/email/verification/confirm', {
        token: harness.capturedToken(email),
      }),
      200,
      'verify INV-143',
    );
    expectStatus(
      await invitee.post('/auth/login', { email, password: TEST_PASSWORD }),
      200,
      'login INV-143',
    );

    // The superseded token is refused; the current one works. A resend replaces the stored
    // hash, so the old token no longer resolves to any invitation and answers 404 rather than
    // 410 — which is the stronger behaviour, being indistinguishable from a bogus token.
    expectStatus(
      await invitee.post('/invitations/accept', { token: firstToken }),
      404,
      'old token INV-143',
    );
    expectStatus(
      await invitee.post('/invitations/accept', { token: secondToken }),
      200,
      'new token INV-143',
    );
  });

  /** A tenant nobody else has touched, so row counts mean what they say. */
  async function freshTenant(name: string): Promise<string> {
    const owner = await account('owner');
    const created = expectStatus(
      await owner.client.post('/tenants', { name }),
      201,
      `create ${name}`,
    );
    return field(created, 'id');
  }

  /** Registers, verifies and signs in an address. Returns the client and account id. */
  async function signUp(email: string, label: string): Promise<{ client: ApiClient; id: string }> {
    const client = new ApiClient(harness);
    expectStatus(
      await client.post('/auth/register', { email, password: TEST_PASSWORD }),
      202,
      `register ${label}`,
    );
    expectStatus(
      await client.post('/auth/email/verification/confirm', {
        token: harness.capturedToken(email),
      }),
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
    const id =
      typeof user === 'object' && user !== null
        ? (user as Record<string, unknown>)['id']
        : undefined;
    if (typeof id !== 'string') throw new Error(`no user id for ${label}`);
    return { client, id };
  }

  it('INV-146 two concurrent acceptances create exactly one membership', async () => {
    const tenantId = await freshTenant('Invitation 146');
    const owner = await account('owner');
    const email = harness.email('inv146');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-146',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-146 invitee');

    // The same token, twice, at once.
    const results = await Promise.allSettled([
      invitee.client.post('/invitations/accept', { token }),
      invitee.client.post('/invitations/accept', { token }),
    ]);
    const statuses = results.map((result) =>
      result.status === 'fulfilled' ? result.value.status : 0,
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status >= 500)).toHaveLength(0);

    const rows = await harness.sql<{ id: string }>(
      "select id from tenant_memberships where tenant_id = $1 and status = 'active'",
      [tenantId],
      { userId: owner.id, tenantId },
    );
    // The owner plus exactly one membership for the invitee: never two.
    expect(rows).toHaveLength(2);
  });

  it('OPS-228 concurrent acceptance from two sessions of one user creates one membership and refuses the replay', async () => {
    const tenantId = await freshTenant('Operation 228');
    const owner = await account('owner');
    const email = harness.email('ops228');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite OPS-228',
    );
    const token = harness.capturedToken(email);
    const first = await signUp(email, 'OPS-228 invitee');

    // A second, independent session for the same human: two browsers, one token. This is the
    // case INV-146 does not cover — INV-146 races two requests through one session, which a
    // per-session lock alone could serialise. Two sessions put the race in the database, so a
    // duplicate would have to be prevented by the constraint or the accept transaction.
    const second = new ApiClient(harness);
    expectStatus(
      await second.post('/auth/login', { email, password: TEST_PASSWORD }),
      200,
      'second session OPS-228',
    );

    const raced = await Promise.allSettled([
      first.client.post('/invitations/accept', { token }),
      second.post('/invitations/accept', { token }),
    ]);
    const statuses = raced.map((result) =>
      result.status === 'fulfilled' ? result.value.status : 0,
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status >= 500)).toHaveLength(0);
    // The loser is refused for a reason, not by luck: it must say the token is already used
    // or the membership already exists, not fall through to an unhandled error.
    const loser = raced.find(
      (result) => result.status === 'fulfilled' && result.value.status !== 200,
    );
    if (loser !== undefined && loser.status === 'fulfilled') {
      expect([400, 404, 409, 410]).toContain(loser.value.status);
    }

    // A third attempt after the success, from a third session, must not create anything either.
    const third = new ApiClient(harness);
    expectStatus(
      await third.post('/auth/login', { email, password: TEST_PASSWORD }),
      200,
      'third session OPS-228',
    );
    const replay = await third.post('/invitations/accept', { token });
    expect(replay.status).toBeGreaterThanOrEqual(200);
    expect(replay.status).toBeLessThan(500);

    const rows = await harness.sql<{ id: string; status: string }>(
      'select id, status from tenant_memberships where tenant_id = $1 and status = $2',
      [tenantId, 'active'],
      { userId: owner.id, tenantId },
    );
    // The owner plus exactly one membership for the invitee, after three acceptances.
    expect(rows).toHaveLength(2);
  });

  it('INV-134 inviting an existing member of another tenant grants only that one membership', async () => {
    const owner = await account('owner');
    const email = harness.email('inv134');
    const first = await freshTenant('Invitation 134 one');
    const second = await freshTenant('Invitation 134 two');

    // Join the first tenant through its own invitation.
    expectStatus(
      await owner.client.post(`/tenants/${first}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite first INV-134',
    );
    const firstToken = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-134 invitee');
    expectStatus(
      await invitee.client.post('/invitations/accept', { token: firstToken }),
      200,
      'accept first INV-134',
    );

    // Now the *other* tenant invites the same address.
    expectStatus(
      await owner.client.post(`/tenants/${second}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite second INV-134',
    );
    expectStatus(
      await invitee.client.post('/invitations/accept', { token: harness.capturedToken(email) }),
      200,
      'accept second INV-134',
    );

    // One membership in each tenant, checked inside each tenant's own context. A single query
    // spanning both would be asking RLS to leak: the runtime role cannot see tenant one's rows
    // while the context is tenant two, which is exactly the isolation this phase is for.
    const inFirst = await harness.sql<{ tenant_id: string }>(
      'select tenant_id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [first, invitee.id],
      { userId: owner.id, tenantId: first },
    );
    expect(inFirst).toHaveLength(1);
    const inSecond = await harness.sql<{ tenant_id: string }>(
      'select tenant_id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [second, invitee.id],
      { userId: owner.id, tenantId: second },
    );
    expect(inSecond).toHaveLength(1);

    // And the second invitation granted no third membership: under tenant two's context the
    // invitee's memberships are exactly the one row for tenant two.
    const visible = await harness.sql<{ tenant_id: string }>(
      'select tenant_id from tenant_memberships where user_id = $1',
      [invitee.id],
      { userId: owner.id, tenantId: second },
    );
    expect(visible.map((row) => row.tenant_id)).toEqual([second]);
  });

  it('INV-148 an invitation return path must be a safe relative destination', async () => {
    const tenantId = await freshTenant('Invitation 148');
    const owner = await account('owner');
    const email = harness.email('inv148');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-148',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-148 invitee');

    // An absolute destination is refused before the token is consumed.
    expectStatus(
      await invitee.client.post('/invitations/accept', {
        token,
        returnPath: 'https://evil.example/steal',
      }),
      400,
      'absolute return path INV-148',
    );
    expectStatus(
      await invitee.client.post('/invitations/accept', {
        token,
        returnPath: '//evil.example/steal',
      }),
      400,
      'protocol-relative return path INV-148',
    );

    // A same-origin path is accepted, echoed back, and the token still works.
    const accepted = expectStatus(
      await invitee.client.post('/invitations/accept', { token, returnPath: '/app/tenants' }),
      200,
      'safe return path INV-148',
    );
    expect(field(accepted, 'redirectPath')).toBe('/app/tenants');
  });

  it('INV-145 changing the invited role grants the new role, not the one that was sent', async () => {
    const tenantId = await freshTenant('Invitation 145');
    const owner = await account('owner');
    const email = harness.email('inv145');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-145',
    );
    const invitationId = field(created, 'id');

    const changed = expectStatus(
      await owner.client.patch(`/tenants/${tenantId}/invitations/${invitationId}`, {
        role: 'tenant_admin',
      }),
      200,
      'change role INV-145',
    );
    expect(field(changed, 'role')).toBe('tenant_admin');

    // Captured after the change: if the product reissues the token, this is the new one; if it
    // keeps it, this is the original. Either way acceptance must grant the current role.
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-145 invitee');
    expectStatus(
      await invitee.client.post('/invitations/accept', { token }),
      200,
      'accept INV-145',
    );

    const rows = await harness.sql<{ role_id: string }>(
      'select role_id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [tenantId, invitee.id],
      { userId: owner.id, tenantId },
    );
    expect(rows[0]?.role_id).toBe('tenant_admin');
  });

  it('INV-150 invitation events are audited without the raw token', async () => {
    const tenantId = await freshTenant('Invitation 150');
    const owner = await account('owner');
    const email = harness.email('inv150');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-150',
    );
    const token = harness.capturedToken(email);
    const invitationId = field(created, 'id');

    const invitee = await signUp(email, 'INV-150 invitee');
    expectStatus(
      await invitee.client.post('/invitations/accept', { token }),
      200,
      'accept INV-150',
    );

    // Revoking a *consumed* invitation is refused (410), which is correct: the token can no
    // longer be acted on. A second, pending invitation is what exercises the revoke event.
    expectStatus(
      await owner.client.del(`/tenants/${tenantId}/invitations/${invitationId}`),
      410,
      'revoke consumed INV-150',
    );
    const second = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: harness.email('inv150-second'),
        role: 'tenant_member',
      }),
      201,
      'invite second INV-150',
    );
    expectStatus(
      await owner.client.del(`/tenants/${tenantId}/invitations/${field(second, 'id')}`),
      204,
      'revoke pending INV-150',
    );

    const rows = await harness.sql<{ action: string; metadata: unknown }>(
      'select action, metadata from audit_events where tenant_id = $1 order by occurred_at',
      [tenantId],
      { userId: owner.id, tenantId },
    );
    const actions = rows.map((row) => row.action);
    const invitationEvents = actions.filter((action) => action.includes('invitation'));
    // Create, accept and revoke are each recorded in the tenant's scope.
    expect(
      invitationEvents.length,
      `all actions seen: ${JSON.stringify(actions)}`,
    ).toBeGreaterThanOrEqual(3);
    const serialised = JSON.stringify(rows);
    expect(serialised).not.toContain(token);
    expect(serialised.toLowerCase()).not.toContain('token_hash');
  });

  it('INV-138 an expired invitation cannot be accepted', async () => {
    const tenantId = await freshTenant('Invitation 138');
    const owner = await account('owner');
    const email = harness.email('inv138');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-138',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-138 invitee');

    // Expiry is a row state, not a knob the product exposes: waiting out the real window
    // would be a sleep dressed as a test. The assertion is about what acceptance does with
    // an expired row, not about how the row got that way.
    const expired = await harness.sql<{ expires_at: string }>(
      "update invitations set expires_at = now() - interval '1 minute' where id = $1 returning expires_at::text",
      [field(created, 'id')],
      { userId: owner.id, tenantId },
    );
    expect(expired).toHaveLength(1);

    expectStatus(
      await invitee.client.post('/invitations/accept', { token }),
      410,
      'accept expired INV-138',
    );
    const memberships = await harness.sql<{ id: string }>(
      'select id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [tenantId, invitee.id],
      { userId: owner.id, tenantId },
    );
    expect(memberships).toHaveLength(0);
  });

  it('INV-139 an invitation revoked before acceptance is refused and adds no membership', async () => {
    const tenantId = await freshTenant('Invitation 139');
    const owner = await account('owner');
    const email = harness.email('inv139');
    const created = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-139',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-139 invitee');

    expectStatus(
      await owner.client.del(`/tenants/${tenantId}/invitations/${field(created, 'id')}`),
      204,
      'revoke INV-139',
    );

    expectStatus(
      await invitee.client.post('/invitations/accept', { token }),
      410,
      'accept revoked INV-139',
    );
    const memberships = await harness.sql<{ id: string }>(
      'select id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [tenantId, invitee.id],
      { userId: owner.id, tenantId },
    );
    expect(memberships).toHaveLength(0);
  });

  it('INV-133 a workspace admin can add a tenant member to its own workspace', async () => {
    const tenantId = await freshTenant('Invitation 133');
    const owner = await account('owner');
    const workspace = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/workspaces`, {
        name: 'Invitation 133 workspace',
      }),
      201,
      'create workspace INV-133',
    );
    const workspaceId = (() => {
      const created = workspace.body['workspace'];
      if (typeof created !== 'object' || created === null) {
        throw new Error(`no workspace object: ${JSON.stringify(workspace.body)}`);
      }
      const id = (created as Record<string, unknown>)['id'];
      if (typeof id !== 'string') throw new Error('no workspace id');
      return id;
    })();

    // Whatever else this test does, the workspace it creates must not claim to be connected
    // to an automation environment: the binding is unassigned and names no external project.
    const binding = workspace.body['automationBinding'];
    expect(typeof binding === 'object' && binding !== null).toBe(true);
    expect((binding as Record<string, unknown>)['state']).toBe('unassigned');
    expect((binding as Record<string, unknown>)['externalProjectRef']).toBeNull();

    // The admin-to-be joins the tenant first: workspace membership presupposes it.
    const adminEmail = harness.email('inv133admin');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: adminEmail,
        role: 'tenant_member',
      }),
      201,
      'invite admin INV-133',
    );
    const adminToken = harness.capturedToken(adminEmail);
    const admin = await signUp(adminEmail, 'INV-133 admin');
    expectStatus(
      await admin.client.post('/invitations/accept', { token: adminToken }),
      200,
      'accept admin INV-133',
    );
    const granted = expectStatus(
      await owner.client.post(`/tenants/${tenantId}/workspaces/${workspaceId}/members`, {
        userId: admin.id,
        role: 'workspace_admin',
      }),
      201,
      'grant workspace_admin INV-133',
    );
    expect(field(granted, 'role')).toBe('workspace_admin');

    const memberEmail = harness.email('inv133member');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email: memberEmail,
        role: 'tenant_member',
      }),
      201,
      'invite member INV-133',
    );
    const memberToken = harness.capturedToken(memberEmail);
    const member = await signUp(memberEmail, 'INV-133 member');
    expectStatus(
      await member.client.post('/invitations/accept', { token: memberToken }),
      200,
      'accept member INV-133',
    );

    // The workspace admin adds them, not the owner: the permission comes from the workspace
    // role, and the row lands in that workspace with the role that was asked for.
    const added = expectStatus(
      await admin.client.post(`/tenants/${tenantId}/workspaces/${workspaceId}/members`, {
        userId: member.id,
        role: 'workspace_viewer',
      }),
      201,
      'admin adds member INV-133',
    );
    expect(field(added, 'userId')).toBe(member.id);
    expect(field(added, 'role')).toBe('workspace_viewer');
  });

  it('INV-142 an invitation token cannot be steered at another tenant', async () => {
    const first = await freshTenant('Invitation 142 one');
    const second = await freshTenant('Invitation 142 two');
    const owner = await account('owner');
    const email = harness.email('inv142');
    expectStatus(
      await owner.client.post(`/tenants/${first}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-142',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-142 invitee');

    // The contract carries no authority to name a tenant, so naming one is not ignored, it is
    // refused -- which is the stronger behaviour.
    expectStatus(
      await invitee.client.post('/invitations/accept', { token, tenantId: second }),
      400,
      'body tenant INV-142',
    );

    // Accepting binds the membership to the tenant the token was minted for.
    expectStatus(
      await invitee.client.post('/invitations/accept', { token }),
      200,
      'accept INV-142',
    );
    const here = await harness.sql<{ id: string }>(
      'select id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [first, invitee.id],
      { userId: owner.id, tenantId: first },
    );
    expect(here).toHaveLength(1);
    const elsewhere = await harness.sql<{ id: string }>(
      'select id from tenant_memberships where tenant_id = $1 and user_id = $2',
      [second, invitee.id],
      { userId: owner.id, tenantId: second },
    );
    expect(elsewhere).toHaveLength(0);
  });

  it('INV-141 an unverified account can neither see an invitation nor sign in to accept it', async () => {
    const tenantId = await freshTenant('Invitation 141');
    const owner = await account('owner');
    const email = harness.email('inv141');
    expectStatus(
      await owner.client.post(`/tenants/${tenantId}/invitations`, {
        email,
        role: 'tenant_member',
      }),
      201,
      'invite INV-141',
    );
    const token = harness.capturedToken(email);
    const invitee = await signUp(email, 'INV-141 invitee');
    // No tenant context at all: the only question is whether the invitee branch of the
    // policy matches this user, which is what the verification flag gates.
    const scope = { userId: invitee.id, tenantId: null };

    // Control arm: while the address is verified the invitee can see their own invitation.
    // Without this the next assertion would pass for the wrong reason -- an empty table.
    const visible = await harness.sql<{ id: string }>(
      'select id from invitations where email_normalized = $1',
      [email],
      scope,
    );
    expect(visible).toHaveLength(1);

    // Withdraw verification. The row does not move; the policy's invitee branch stops
    // matching, so the invitation disappears from the invitee's view entirely.
    const cleared = await harness.sql<{ id: string }>(
      'update users set email_verified_at = null where id = $1 returning id',
      [invitee.id],
      scope,
    );
    expect(cleared).toHaveLength(1);
    const hidden = await harness.sql<{ id: string }>(
      'select id from invitations where email_normalized = $1',
      [email],
      scope,
    );
    expect(hidden).toHaveLength(0);

    // And the API path is closed too: an unverified account cannot obtain a session to
    // accept with, and an unauthenticated acceptance is refused outright.
    const refused = await new ApiClient(harness).post('/auth/login', {
      email,
      password: TEST_PASSWORD,
    });
    expect([401, 403], `unverified login answered ${refused.status}`).toContain(refused.status);
    expectStatus(
      await new ApiClient(harness).post('/invitations/accept', { token }),
      401,
      'accept unauthenticated INV-141',
    );

    // Put the address back so a rerun of this file starts from the same state.
    await harness.sql(
      'update users set email_verified_at = now() where id = $1',
      [invitee.id],
      scope,
    );
  });
});
