import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Paginated reads under row-level security (RLS-189).
 *
 * A paginated endpoint is where a tenant boundary most often leaks, because the page envelope
 * carries a `total` that is computed separately from the rows. If the count is not scoped the
 * way the list is, an attacker learns how many rows another tenant holds even when no row is
 * returned — the envelope itself becomes an oracle.
 *
 * The assertions therefore compare three things that must agree: the rows the endpoint
 * returned, the `total` it reported, and a direct scoped count taken by this test as the
 * runtime role. Agreement between all three is the property; any one alone can be true while
 * the boundary is broken.
 */

const API = '/api/v1';

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

class Client {
  private readonly jar = new Map<string, string>();

  constructor(private readonly harness: AuthHarness) {}

  async get(path: string): Promise<Answer> {
    return await this.send('get', path);
  }

  async post(path: string, body?: unknown): Promise<Answer> {
    return await this.send('post', path, body ?? {});
  }

  private async send(method: 'get' | 'post', path: string, body?: unknown): Promise<Answer> {
    let pending = this.harness.http()[method](`${API}${path}`).set('origin', this.harness.origin);
    if (this.jar.size > 0) {
      pending = pending.set(
        'cookie',
        [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '),
      );
    }
    const csrf = this.jar.get(this.harness.config.auth.csrfCookieName);
    if (csrf !== undefined) pending = pending.set(CSRF_HEADER_NAME, csrf);
    if (body !== undefined) pending = pending.send(body as object);
    const response = await pending;
    this.absorb(response.headers as Record<string, string | string[] | undefined>);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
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

interface Principal {
  readonly client: Client;
  readonly email: string;
  readonly userId: string;
  readonly tenantId: string;
}

let harness: AuthHarness;
let alice: Principal;
let bob: Principal;

function expectStatus(answer: Answer, expected: number, what: string): Answer {
  expect(
    answer.status,
    `${what} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
  ).toBe(expected);
  return answer;
}

async function principal(label: string, tenantName: string): Promise<Principal> {
  const client = new Client(harness);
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
  if (typeof user !== 'object' || user === null) throw new Error('no user in me answer');
  const userId = (user as Record<string, unknown>)['id'];
  if (typeof userId !== 'string') throw new Error('no user id');

  const tenant = expectStatus(
    await client.post('/tenants', { name: tenantName }),
    201,
    `tenant ${label}`,
  );
  const tenantId = tenant.body['id'];
  if (typeof tenantId !== 'string') throw new Error('no tenant id');

  return { client, email, userId, tenantId };
}

/** The scoped count a list endpoint's `total` must agree with. */
async function memberCount(principalRef: Principal): Promise<number> {
  const rows = await harness.sql<{ count: number }>(
    'select count(*)::int as count from tenant_memberships where tenant_id = $1',
    [principalRef.tenantId],
    { userId: principalRef.userId, tenantId: principalRef.tenantId },
  );
  return rows[0]?.count ?? -1;
}

function pageOf(answer: Answer): { limit: number; offset: number; total: number } {
  const page = answer.body['page'];
  if (typeof page !== 'object' || page === null) {
    throw new Error(`no page envelope: ${JSON.stringify(answer.body)}`);
  }
  const record = page as Record<string, unknown>;
  return {
    limit: Number(record['limit']),
    offset: Number(record['offset']),
    total: Number(record['total']),
  };
}

beforeAll(async () => {
  harness = await createAuthHarness();
  alice = await principal('rls189-alice', 'RLS 189 Alice');
  bob = await principal('rls189-bob', 'RLS 189 Bob');
}, 240_000);

afterAll(async () => {
  await harness.close();
});

describe('paginated reads and counts (RLS-189)', () => {
  it('RLS-189 a page, its total and a scoped count agree for each tenant', async () => {
    for (const [label, principalRef] of [
      ['alice', alice],
      ['bob', bob],
    ] as const) {
      const listed = expectStatus(
        await principalRef.client.get(`/tenants/${principalRef.tenantId}/members`),
        200,
        `members of ${label}`,
      );
      const members = listed.body['members'];
      expect(Array.isArray(members), `no members array for ${label}`).toBe(true);
      const rows = members as Record<string, unknown>[];

      const page = pageOf(listed);
      const counted = await memberCount(principalRef);

      expect(page.total, `the ${label} total disagrees with the scoped count`).toBe(counted);
      expect(rows.length).toBe(Math.min(page.limit, Math.max(0, counted - page.offset)));
      // A single-owner tenant, so the envelope cannot be hiding rows from anywhere else.
      expect(counted).toBe(1);
      expect(rows.map((row) => row['userId'])).toEqual([principalRef.userId]);
    }

    // Neither list contains the other tenant's owner.
    const aliceList = JSON.stringify(
      (expectStatus(
        await alice.client.get(`/tenants/${alice.tenantId}/members`),
        200,
        'alice again',
      ).body['members'] ?? []) as unknown,
    );
    expect(aliceList).not.toContain(bob.userId);
    expect(aliceList).not.toContain(bob.email);
  });

  it('RLS-189 an offset past the end reports the same total and returns no rows', async () => {
    const beyond = expectStatus(
      await alice.client.get(`/tenants/${alice.tenantId}/members?limit=10&offset=50`),
      200,
      'members beyond the end',
    );

    expect(beyond.body['members']).toEqual([]);
    const page = pageOf(beyond);
    expect(page.offset).toBe(50);
    // The total is a property of the tenant, not of the page: a browser paging past the end
    // must not be told the tenant is empty.
    expect(page.total).toBe(await memberCount(alice));
  });

  it('RLS-189 pagination bounds and unknown parameters are refused, not silently ignored', async () => {
    const tooLarge = await alice.client.get(`/tenants/${alice.tenantId}/members?limit=1000`);
    expectStatus(tooLarge, 400, 'limit above the cap');

    const negative = await alice.client.get(`/tenants/${alice.tenantId}/members?offset=-1`);
    expectStatus(negative, 400, 'negative offset');

    // A query parameter the endpoint does not define cannot be used to widen the scope. The
    // schema is strict, so it is refused rather than quietly dropped — a dropped parameter
    // would leave a caller believing it had asked for another tenant.
    const substituted = await alice.client.get(
      `/tenants/${alice.tenantId}/members?tenantId=${bob.tenantId}`,
    );
    expectStatus(substituted, 400, 'tenant substitution in the query');
    expect(JSON.stringify(substituted.body)).not.toContain(bob.email);
  });
});
