import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Ownership transfer, driven over HTTP through the product's own routes.
 *
 * The recipient is made a member the only way a customer can become one — an invitation that
 * they accept — so a passing case cannot be passing because a fixture granted authority the
 * product would not grant.
 *
 * Every tenant in this file is created fresh inside its own case: a transfer changes who owns
 * the tenant, so sharing one would make the cases depend on execution order.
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

interface Account {
  readonly client: ApiClient;
  readonly email: string;
  readonly id: string;
}

/** The tenant owner, created once: this file needs one stable actor, not one per case. */
let owner: Account;

async function signUp(label: string): Promise<Account> {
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
  return { client, email, id };
}

async function currentAccount(): Promise<Account> {
  if (owner !== undefined) return owner;
  owner = await signUp('transfer-owner');
  return owner;
}

/** A fresh tenant owned by `owner`, named so the cases stay distinguishable in the data. */
async function freshTenant(name: string): Promise<string> {
  const actor = await currentAccount();
  const created = expectStatus(
    await actor.client.post('/tenants', { name }),
    201,
    `create tenant ${name}`,
  );
  return field(created, 'id');
}

/**
 * Turns a new address into an active member of `tenantId` by inviting it and accepting, which
 * is the only path the product offers. Returns the signed-in account.
 */
async function join(
  tenantId: string,
  label: string,
  role: 'tenant_member' | 'tenant_admin',
): Promise<Account> {
  const actor = await currentAccount();
  const email = harness.email(label);
  expectStatus(
    await actor.client.post(`/tenants/${tenantId}/invitations`, { email, role }),
    201,
    `invite ${label}`,
  );
  // Captured before registering: registration sends a verification mail, and the token reader
  // returns the newest message for the address.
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
  expectStatus(await client.post('/invitations/accept', { token }), 200, `accept ${label}`);

  const me = expectStatus(await client.get('/auth/me'), 200, `me ${label}`);
  const user = me.body['user'];
  const id =
    typeof user === 'object' && user !== null ? (user as Record<string, unknown>)['id'] : undefined;
  if (typeof id !== 'string') throw new Error(`no user id for ${label}`);
  return { client, email, id };
}

/** Active owners of a tenant, read as the runtime role inside a scoped transaction. */
async function activeOwnersAs(tenantId: string, userId: string): Promise<readonly string[]> {
  const rows = await harness.sql<{ user_id: string }>(
    "select user_id from tenant_memberships where tenant_id = $1 and role_id = 'tenant_owner' and status = 'active'",
    [tenantId],
    { userId, tenantId },
  );
  return rows.map((row) => row.user_id);
}

async function activeOwners(tenantId: string): Promise<readonly string[]> {
  const actor = await currentAccount();
  return await activeOwnersAs(tenantId, actor.id);
}

async function roleOf(tenantId: string, userId: string): Promise<string | null> {
  const actor = await currentAccount();
  const rows = await harness.sql<{ role_id: string }>(
    'select role_id from tenant_memberships where tenant_id = $1 and user_id = $2',
    [tenantId, userId],
    { userId: actor.id, tenantId },
  );
  return rows[0]?.role_id ?? null;
}

describe('ownership transfer (TEN/RBAC/AUD/SEC)', () => {
  it('TEN-107 transfers ownership to an active verified member in one transaction', async () => {
    const tenantId = await freshTenant('Transfer one');
    const heir = await join(tenantId, 'ten107-heir', 'tenant_member');
    const actor = await currentAccount();

    const promoted = expectStatus(
      await actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: heir.id,
        password: TEST_PASSWORD,
      }),
      200,
      'transfer TEN-107',
    );
    expect(field(promoted, 'role')).toBe('tenant_owner');

    const owners = await activeOwners(tenantId);
    // Exactly one owner, and it is the recipient: the previous owner was demoted, not removed.
    expect(owners).toEqual([heir.id]);
    expect(await roleOf(tenantId, heir.id)).toBe('tenant_owner');
    expect(await roleOf(tenantId, actor.id)).toBe('tenant_admin');
  });

  it('TEN-108 refuses to transfer to somebody who is not a member', async () => {
    const tenantId = await freshTenant('Transfer two');
    const actor = await currentAccount();
    const before = await activeOwners(tenantId);

    expectStatus(
      await actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        // A well-formed id that belongs to nobody.
        userId: '00000000-0000-4000-8000-000000000000',
        password: TEST_PASSWORD,
      }),
      404,
      'transfer to non-member',
    );

    // Nothing moved: the caller still owns the tenant, alone.
    expect(await activeOwners(tenantId)).toEqual(before);
    expect(await roleOf(tenantId, actor.id)).toBe('tenant_owner');
  });

  it('TEN-109 two concurrent transfers leave exactly one active owner', async () => {
    const tenantId = await freshTenant('Transfer three');
    const first = await join(tenantId, 'ten109-first', 'tenant_member');
    const second = await join(tenantId, 'ten109-second', 'tenant_member');
    const actor = await currentAccount();

    const results = await Promise.allSettled([
      actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: first.id,
        password: TEST_PASSWORD,
      }),
      actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: second.id,
        password: TEST_PASSWORD,
      }),
    ]);
    const statuses = results.map((result) =>
      result.status === 'fulfilled' ? result.value.status : 0,
    );

    // Exactly one succeeds. Both requests pass the permission guard before either commits, so
    // this is precisely the race the service must close by re-reading the caller's role inside
    // the transaction; the loser is refused as no longer the owner.
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(1);
    const owners = await activeOwners(tenantId);
    expect(owners).toHaveLength(1);
  });

  it('RBAC-153 a tenant_admin cannot transfer ownership', async () => {
    const tenantId = await freshTenant('Transfer four');
    const admin = await join(tenantId, 'rbac153-admin', 'tenant_admin');
    const victim = await join(tenantId, 'rbac153-member', 'tenant_member');

    expectStatus(
      await admin.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: victim.id,
        password: TEST_PASSWORD,
      }),
      403,
      'admin transfer RBAC-153',
    );

    // The refusal is about authority, not about the proof: the tenant is unchanged.
    expect(await roleOf(tenantId, admin.id)).toBe('tenant_admin');
  });

  it('SEC-219 a transfer without a step-up proof is refused', async () => {
    const tenantId = await freshTenant('Transfer five');
    const heir = await join(tenantId, 'sec219-heir', 'tenant_member');
    const actor = await currentAccount();

    // Session alone is not enough, and neither is a wrong password.
    expectStatus(
      await actor.client.post(`/tenants/${tenantId}/ownership/transfer`, { userId: heir.id }),
      403,
      'no proof SEC-219',
    );
    expectStatus(
      await actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: heir.id,
        password: 'definitely-not-the-password',
      }),
      403,
      'wrong proof SEC-219',
    );

    expect(await roleOf(tenantId, heir.id)).toBe('tenant_member');
    expect(await roleOf(tenantId, actor.id)).toBe('tenant_owner');
  });

  it('OPS-229 a removal racing a transfer still leaves exactly one owner', async () => {
    const tenantId = await freshTenant('Transfer seven');
    const heir = await join(tenantId, 'ops229-heir', 'tenant_member');
    const actor = await currentAccount();

    // The owner hands the tenant over and removes themselves at the same instant. Whichever
    // order the database serializes them in, the tenant must end with exactly one owner — the
    // recipient — and must never be committed without an owner.
    const results = await Promise.allSettled([
      actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: heir.id,
        password: TEST_PASSWORD,
      }),
      actor.client.del(`/tenants/${tenantId}/members/${actor.id}`),
    ]);
    const statuses = results.map((result) =>
      result.status === 'fulfilled' ? result.value.status : 0,
    );
    // Neither request may fail in a way that hides a broken invariant.
    expect(statuses.filter((status) => status >= 500)).toHaveLength(0);

    // Read as the recipient: the caller may have ended up removed, and the point of the case is
    // what the tenant looks like afterwards, not what the caller can still see.
    expect(await activeOwnersAs(tenantId, heir.id)).toEqual([heir.id]);
  });

  it('AUD-194 the transfer is audited with correct tenant scope and no secrets', async () => {
    const tenantId = await freshTenant('Transfer six');
    const heir = await join(tenantId, 'aud194-heir', 'tenant_member');
    const actor = await currentAccount();
    expectStatus(
      await actor.client.post(`/tenants/${tenantId}/ownership/transfer`, {
        userId: heir.id,
        password: TEST_PASSWORD,
      }),
      200,
      'transfer AUD-194',
    );

    const rows = await harness.sql<{ action: string; tenant_id: string; metadata: unknown }>(
      "select action, tenant_id, metadata from audit_events where action = 'tenant.ownership.transferred' and tenant_id = $1",
      [tenantId],
      { userId: heir.id, tenantId },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant_id).toBe(tenantId);

    const metadata = JSON.stringify(rows[0]?.metadata ?? {});
    // The record explains the change without carrying credentials.
    expect(metadata).toContain('tenant_member');
    expect(metadata).toContain('tenant_admin');
    expect(metadata).not.toContain(TEST_PASSWORD);
    expect(metadata.toLowerCase()).not.toContain('password');
  });
});
