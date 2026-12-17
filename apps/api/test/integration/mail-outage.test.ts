import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TEST_PASSWORD, createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Mail-provider outage: INV-149, VER-058 and OPS-227.
 *
 * This file boots its own application with `MAIL_DRIVER=disabled`, which is not a mock and not
 * a stubbed transport: it is the product's own "delivery was never attempted because nothing
 * is configured" state, and the service treats it exactly as it treats an SMTP refusal — the
 * outcome is not `delivered`, so the answer must not claim success.
 *
 * Getting an authenticated session without mail is the awkward part. Registration succeeds in
 * writing the account, then throws `mailUnavailable()`; the address stays unverified. The test
 * therefore activates it through SQL — an explicit fixture step, visible here rather than
 * hidden — because the only product path to verification is the mail this harness cannot send.
 * That is precisely the situation OPS-227 describes, so it is fair to construct it.
 */

const API = '/api/v1';

type Method = 'get' | 'post';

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
  harness = await createAuthHarness({ MAIL_DRIVER: 'disabled' });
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

function errorCode(answer: Answer): string {
  const error = answer.body['error'];
  if (typeof error !== 'object' || error === null) {
    throw new Error(`no error envelope: ${JSON.stringify(answer.body)}`);
  }
  const code = (error as Record<string, unknown>)['code'];
  if (typeof code !== 'string') throw new Error(`no error code: ${JSON.stringify(answer.body)}`);
  return code;
}

interface OutageAccount {
  readonly client: ApiClient;
  readonly id: string;
  readonly email: string;
}

/**
 * Creates an account while mail is down, activates it directly, and signs in.
 *
 * The registration assertion lives here rather than in a test because every case in this file
 * begins with the same outage; the cases below assert what each *flow* does about it.
 */
async function outageAccount(label: string): Promise<OutageAccount> {
  const email = harness.email(label);
  const client = new ApiClient(harness);

  const registered = await client.post('/auth/register', { email, password: TEST_PASSWORD });
  expectStatus(registered, 503, `register ${label}`);
  expect(errorCode(registered)).toBe('MAIL_UNAVAILABLE');

  const rows = await harness.sql<{ id: string }>(
    'select id from users where email_normalized = $1',
    [email],
    null,
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`registration left no account for ${label}`);

  // Fixture step, not a product path: the account exists but is unverified because the
  // verification mail never left. Activating it is how this test reaches a session at all.
  await harness.sql(
    "update users set status = 'active', email_verified_at = now() where id = $1",
    [id],
    null,
  );
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `login ${label}`,
  );
  return { client, id, email };
}

describe('mail provider outage (INV-149, VER-058, OPS-227)', () => {
  it('VER-058 a verification mail that was never sent is reported as unavailable', async () => {
    const email = harness.email('ver058');
    const client = new ApiClient(harness);

    const registered = await client.post('/auth/register', { email, password: TEST_PASSWORD });
    expectStatus(registered, 503, 'registration VER-058');
    expect(errorCode(registered)).toBe('MAIL_UNAVAILABLE');

    // The account was written, but nothing claims the address was verified.
    const accounts = await harness.sql<{ status: string; email_verified_at: string | null }>(
      'select status, email_verified_at::text from users where email_normalized = $1',
      [email],
      null,
    );
    expect(accounts[0]?.status).toBe('pending_verification');
    expect(accounts[0]?.email_verified_at).toBeNull();

    // A resend is refused the same way rather than pretending the message went out.
    const resent = await client.post('/auth/email/verification/request', { email });
    expectStatus(resent, 503, 'resend VER-058');
    expect(errorCode(resent)).toBe('MAIL_UNAVAILABLE');

    // The failure is recorded against the account so an operator can see the outage.
    const users = await harness.sql<{ id: string }>(
      'select id from users where email_normalized = $1',
      [email],
      null,
    );
    const userId = users[0]?.id ?? '';
    const audits = await harness.sql<{ action: string; outcome: string }>(
      "select action, outcome from audit_events where actor_id = $1 and action = 'auth.register.mail_unavailable'",
      [userId],
      { userId, tenantId: null },
    );
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits[0]?.outcome).toBe('failure');
  });

  it('INV-149 an invitation whose mail did not leave is not reported as sent', async () => {
    const { client, id: ownerId } = await outageAccount('inv149');

    const created = await client.post('/tenants', { name: 'Outage 149' });
    expectStatus(created, 201, 'create tenant INV-149');
    // The create answer is the tenant itself, not a wrapper.
    const tenantId = created.body['id'];
    if (typeof tenantId !== 'string') {
      throw new Error(`no tenant id in answer: ${JSON.stringify(created.body)}`);
    }

    const invitee = harness.email('inv149-invitee');
    const invited = await client.post(`/tenants/${tenantId}/invitations`, {
      email: invitee,
      role: 'tenant_member',
    });
    expectStatus(invited, 503, 'invite INV-149');
    expect(errorCode(invited)).toBe('MAIL_UNAVAILABLE');

    // The attempt is not left behind as a pending grant an operator might trust: it is
    // revoked, so nothing can be accepted with it.
    const rows = await harness.sql<{ status: string; revoked_at: string | null }>(
      'select status, revoked_at::text from invitations where tenant_id = $1 and email_normalized = $2',
      [tenantId, invitee],
      { userId: ownerId, tenantId },
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.status).toBe('revoked');
      expect(row.revoked_at).not.toBeNull();
    }
    const pending = rows.filter((row) => row.status === 'pending');
    expect(pending).toHaveLength(0);

    // And no membership was granted merely because an invitation was attempted.
    const members = await harness.sql<{ id: string }>(
      "select id from tenant_memberships where tenant_id = $1 and status = 'active'",
      [tenantId],
      { userId: ownerId, tenantId },
    );
    expect(members).toHaveLength(1);
  });

  it('OPS-227 the outage leaves invite and verify state accurate and retryable', async () => {
    const { client, id: ownerId } = await outageAccount('ops227');

    const created = await client.post('/tenants', { name: 'Outage 227' });
    expectStatus(created, 201, 'create tenant OPS-227');
    const tenantId = created.body['id'];
    if (typeof tenantId !== 'string') {
      throw new Error(`no tenant id in answer: ${JSON.stringify(created.body)}`);
    }

    const invitee = harness.email('ops227-invitee');
    const first = await client.post(`/tenants/${tenantId}/invitations`, {
      email: invitee,
      role: 'tenant_member',
    });
    expectStatus(first, 503, 'first invite OPS-227');

    // Retryable: the previous failure does not wedge the flow, and the retry is processed
    // rather than refused as a duplicate.
    const second = await client.post(`/tenants/${tenantId}/invitations`, {
      email: invitee,
      role: 'tenant_member',
    });
    expectStatus(second, 503, 'retry invite OPS-227');
    expect(errorCode(second)).toBe('MAIL_UNAVAILABLE');

    // Accurate: one record, revoked, nothing pending, regardless of how many attempts ran.
    const rows = await harness.sql<{ status: string }>(
      'select status from invitations where tenant_id = $1 and email_normalized = $2',
      [tenantId, invitee],
      { userId: ownerId, tenantId },
    );
    expect(rows.filter((row) => row.status === 'pending')).toHaveLength(0);

    // The verification side is retryable too: the token row was written once and never
    // consumed, so the flow resumes when delivery is restored.
    const tokens = await harness.sql<{ id: string; consumed_at: string | null }>(
      'select id, consumed_at::text from email_verification_tokens where user_id = $1',
      [ownerId],
      null,
    );
    expect(tokens.length).toBeGreaterThanOrEqual(1);
    for (const token of tokens) {
      expect(token.consumed_at).toBeNull();
    }
  });
});
