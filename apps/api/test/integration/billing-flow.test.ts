/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateSync } from 'otplib';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
} from '../../src/billing/provider/payment-provider';
import { EntitlementResolver } from '../../src/entitlements/entitlement.resolver';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Billing end to end over real HTTP: staff publish a plan, a tenant checks out, a signed webhook
 * activates it, and entitlements are enforced on the real workspace-create route
 * (BILLING_ENFORCEMENT=on). Real guards, real RLS, real database, real raw-body webhook parser.
 *
 * Provider boundary: the payment provider is the real RazorpayProvider instance with its network
 * methods (ensureProviderPlan, createCheckout, cancelSubscription) stubbed, and webhooks are signed
 * with a test secret using the same HMAC the adapter verifies. These cases prove this platform's
 * behaviour, not that Razorpay accepts our requests, hosts a payment page, or signs real events.
 *
 * OWNER_BLOCKED_CREDENTIALS: every provider sandbox case (a real Razorpay test-mode checkout, a real
 * test-mode payment, a real provider-signed webhook, a real provider-side cancellation) needs
 * Razorpay test credentials that this environment does not have. None is claimed here.
 *
 * Billing tables have no delete policy, so each case uses fresh tenants and the suite archives the
 * plan it creates.
 */

const API = API_V1_PREFIX;
const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString('hex')}`;
const KEY_SECRET = `rzpsec_${randomBytes(16).toString('hex')}`;
const WEBHOOK_PATH = `${API}/billing/webhooks/razorpay`;
const DAY = 86_400;
const RUN = Math.random().toString(36).slice(2, 8);

const REPO_ROOT = resolve(process.cwd(), '../..');
function localEnv(name: string): string | undefined {
  if (process.env[name] !== undefined) return process.env[name];
  try {
    for (const line of readFileSync(join(REPO_ROOT, '.env'), 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#') || !trimmed.startsWith(`${name}=`)) continue;
      return trimmed
        .slice(name.length + 1)
        .trim()
        .replace(/^["']|["']$/gu, '');
    }
  } catch {
    // fall through
  }
  return undefined;
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

class Client {
  private readonly jar = new Map<string, string>();
  constructor(private readonly h: AuthHarness) {}

  async send(
    method: 'get' | 'post',
    path: string,
    payload?: object,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const all: Record<string, string> = { origin: this.h.origin, ...headers };
    if (this.jar.size > 0) {
      all['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') all['x-csrf-token'] = csrf;
    const req = this.h.http()[method](`${API}${path}`).set(all);
    if (method === 'post') req.send(payload ?? {});
    const res = await req;
    for (const cookie of (res.headers['set-cookie'] ?? []) as string[]) {
      const [pair] = cookie.split(';');
      const i = pair?.indexOf('=') ?? -1;
      if (pair !== undefined && i > 0) this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
  }
  get = (path: string, headers?: Record<string, string>) =>
    this.send('get', path, undefined, headers);
  post = (path: string, payload?: object, headers?: Record<string, string>) =>
    this.send('post', path, payload, headers);
}

function ok(reply: Reply, status: number, label: string): Reply {
  expect(reply.status, `${label}: ${JSON.stringify(reply.body).slice(0, 500)}`).toBe(status);
  return reply;
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Record<string, unknown> => (v ?? {}) as Record<string, unknown>;
const denialReason = (reply: Reply): string =>
  str(
    (obj(reply.body['error'])['details'] as Array<{ message?: string }> | undefined)?.[0]?.message,
  );

let harness: AuthHarness;
let migrationUrl: string;
let provider: PaymentProvider;
let resolver: EntitlementResolver;
let staff: { client: Client; userId: string };
let planId = '';
let priceId = '';

interface Actor {
  client: Client;
  userId: string;
}
interface Tenant {
  owner: Actor;
  tenantId: string;
}

async function actor(label: string, mfa = false): Promise<Actor> {
  const email = harness.email(`flow-${label}-${RUN}`);
  const client = new Client(harness);
  ok(
    await client.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  ok(
    await client.post('/auth/email/verification/confirm', { token: harness.capturedToken(email) }),
    200,
    `verify ${label}`,
  );
  ok(await client.post('/auth/login', { email, password: TEST_PASSWORD }), 200, `login ${label}`);
  const userId = str(obj(ok(await client.get('/auth/me'), 200, 'me').body['user'])['id']);
  if (mfa) {
    const seed = str(
      ok(await client.post('/auth/mfa/enrollment'), 200, 'enrol').body['manualEntryKey'],
    );
    ok(
      await client.post('/auth/mfa/enrollment/confirm', { code: generateSync({ secret: seed }) }),
      200,
      'confirm',
    );
    ok(await client.post('/auth/login', { email, password: TEST_PASSWORD }), 200, 'relogin');
    ok(
      await client.post('/auth/mfa/verify', { code: generateSync({ secret: seed }) }),
      200,
      'step-up',
    );
  }
  return { client, userId };
}

async function tenant(label: string): Promise<Tenant> {
  const owner = await actor(label);
  const created = ok(
    await owner.client.post('/tenants', { name: `Flow ${label} ${RUN}` }),
    201,
    'tenant',
  );
  return { owner, tenantId: str(created.body['id']) };
}

async function admin<T>(run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

const tenantHeader = (t: Tenant): Record<string, string> => ({ 'x-tenant-id': t.tenantId });

async function startCheckout(
  t: Tenant,
): Promise<{ checkoutId: string; providerSubscriptionId: string; hostedUrl: string }> {
  const calls = vi.mocked(provider.createCheckout).mock.results.length;
  const res = ok(
    await t.owner.client.post(
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      tenantHeader(t),
    ),
    201,
    'checkout',
  );
  const made = await vi.mocked(provider.createCheckout).mock.results[calls]!.value;
  return {
    checkoutId: str(res.body['checkoutId']),
    hostedUrl: str(res.body['hostedUrl']),
    providerSubscriptionId: made.providerSubscriptionId as string,
  };
}

function webhook(
  f: { providerSubscriptionId: string; checkoutId: string },
  periodEndSeconds: number,
) {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      event: 'subscription.activated',
      created_at: now,
      payload: {
        subscription: {
          entity: {
            id: f.providerSubscriptionId,
            status: 'active',
            current_start: now,
            current_end: periodEndSeconds,
            notes: { checkout_id: f.checkoutId },
          },
        },
      },
    }),
  );
  return harness
    .http()
    .post(WEBHOOK_PATH)
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex'))
    .set('x-razorpay-event-id', `evt_${RUN}_${randomUUID().replaceAll('-', '').slice(0, 12)}`)
    .send(body.toString('utf8'));
}

async function subscribed(
  t: Tenant,
): Promise<{ checkoutId: string; providerSubscriptionId: string }> {
  const f = await startCheckout(t);
  expect((await webhook(f, Math.floor(Date.now() / 1000) + 30 * DAY)).status).toBe(200);
  return f;
}

const createWorkspace = (t: Tenant, name: string) =>
  t.owner.client.post(`/tenants/${t.tenantId}/workspaces`, { name });

beforeAll(async () => {
  const url = localEnv('MIGRATION_DATABASE_URL');
  if (url === undefined) throw new Error('MIGRATION_DATABASE_URL is required');
  migrationUrl = url;
  harness = await createAuthHarness({
    NODE_ENV: 'test',
    BILLING_ENFORCEMENT: 'on',
    RAZORPAY_KEY_ID: 'rzp_test_fixture00001',
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  provider = harness.app.get<PaymentProvider>(PAYMENT_PROVIDER);
  resolver = harness.app.get(EntitlementResolver);
  vi.spyOn(provider, 'ensureProviderPlan').mockImplementation((price) =>
    Promise.resolve({ providerPlanId: `plan_${price.priceId.slice(0, 8)}` }),
  );
  vi.spyOn(provider, 'createCheckout').mockImplementation((input) =>
    Promise.resolve({
      providerSubscriptionId: `sub_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
      hostedUrl: `https://pay.example.test/${input.checkoutId}`,
    }),
  );
  vi.spyOn(provider, 'cancelSubscription').mockImplementation((id) =>
    Promise.resolve({
      providerSubscriptionId: id,
      status: 'active',
      currentStartEpochS: null,
      currentEndEpochS: null,
      paidCount: 1,
    }),
  );
  const s = await actor('staff', true);
  await admin((pool) =>
    pool.query(
      `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
      [s.userId],
    ),
  );
  staff = s;
}, 240_000);

afterAll(async () => {
  try {
    if (planId !== '') await staff.client.post(`/admin/billing/plans/${planId}/archive`);
  } catch {
    // already archived
  }
  vi.restoreAllMocks();
  await harness?.close();
});

describe('billing flow over HTTP', () => {
  it('lets staff create and publish a plan that tenants then see', async () => {
    const created = ok(
      await staff.client.post('/admin/billing/plans', {
        slug: `flow-${RUN}`,
        name: `Flow plan ${RUN}`,
        prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
        entitlements: { 'workspace.max_count': 2 },
      }),
      201,
      'create plan',
    );
    planId = str(created.body['id']);
    const version = (created.body['versions'] as Array<Record<string, unknown>>)[0]!;
    priceId = str((version['prices'] as Array<Record<string, unknown>>)[0]!['id']);
    ok(
      await staff.client.post(
        `/admin/billing/plans/${planId}/versions/${str(version['id'])}/publish`,
      ),
      200,
      'publish',
    );

    const t = await tenant('catalogue');
    const listed = ok(
      await t.owner.client.get('/billing/plans', tenantHeader(t)),
      200,
      'customer plans',
    );
    expect(JSON.stringify(listed.body)).toContain(planId);
  });

  it('refuses a tenant_member checkout and a tenant admin plan creation with 403', async () => {
    const t = await tenant('rbac');
    const member = await actor('member');
    await harness.sql(
      `insert into tenant_memberships (tenant_id, user_id, role_id) values ($1, $2, 'tenant_member')`,
      [t.tenantId, member.userId],
      { userId: t.owner.userId, tenantId: t.tenantId },
    );
    const before = vi.mocked(provider.createCheckout).mock.calls.length;
    const denied = await member.client.post(
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      tenantHeader(t),
    );
    expect(denied.status).toBe(403);
    expect(vi.mocked(provider.createCheckout).mock.calls.length).toBe(before);

    // The tenant owner holds tenant.billing.manage but is not platform staff.
    const plan = await t.owner.client.post('/admin/billing/plans', {
      slug: `flow-deny-${RUN}`,
      name: 'Denied',
      prices: [],
      entitlements: {},
    });
    expect(plan.status).toBe(403);
  });

  it('starts a checkout over HTTP: pending subscription with a hosted URL', async () => {
    const t = await tenant('checkout');
    const f = await startCheckout(t);
    expect(f.hostedUrl).toBe(`https://pay.example.test/${f.checkoutId}`);
    const current = obj(
      ok(await t.owner.client.get('/billing/subscription', tenantHeader(t)), 200, 'current').body[
        'subscription'
      ],
    );
    expect(current).toMatchObject({ status: 'pending', priceId, cancelAtPeriodEnd: false });
  });

  it('keeps a subscription pending and entitlement denied after the success redirect without a webhook', async () => {
    const t = await tenant('redirect');
    await startCheckout(t);
    // The browser returning from the hosted page is not a signal the API receives. Nothing but a
    // verified webhook may activate, so the state is unchanged and the capability is refused.
    const current = obj(
      ok(await t.owner.client.get('/billing/subscription', tenantHeader(t)), 200, 'current').body[
        'subscription'
      ],
    );
    expect(current['status']).toBe('pending');
    expect((await resolver.resolve(t.tenantId, 'workspace.max_count')).allowed).toBe(false);
    const ws = await createWorkspace(t, 'blocked');
    expect(ws.status).toBe(403);
    expect(denialReason(ws)).toBe('subscription_pending');
  });

  it('activates on a signed webhook, then enforces workspace.max_count', async () => {
    const t = await tenant('activate');
    await subscribed(t);
    const current = obj(
      ok(await t.owner.client.get('/billing/subscription', tenantHeader(t)), 200, 'current').body[
        'subscription'
      ],
    );
    expect(current['status']).toBe('active');
    expect((await resolver.resolve(t.tenantId, 'workspace.max_count')).allowed).toBe(true);

    // Tenant creation already made the first workspace, so the plan's limit of 2 leaves one slot.
    ok(await createWorkspace(t, 'two'), 201, 'workspace 2');
    const third = await createWorkspace(t, 'three');
    expect(third.status).toBe(403);
    expect(denialReason(third)).toBe('limit_reached');
  });

  it('cancel at period end keeps access until the period ends', async () => {
    const t = await tenant('cancel');
    await subscribed(t);
    const cancelled = ok(
      await t.owner.client.post('/billing/subscription/cancel', {}, tenantHeader(t)),
      200,
      'cancel',
    );
    expect(cancelled.body).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
    expect(vi.mocked(provider.cancelSubscription)).toHaveBeenCalledWith(expect.any(String), true);

    ok(await createWorkspace(t, 'still-allowed'), 201, 'workspace during notice period');
    const decision = await resolver.resolve(t.tenantId, 'workspace.max_count');
    expect(decision.allowed).toBe(true);
    const end = new Date(String(cancelled.body['currentPeriodEnd']));
    const after = await resolver.resolve(
      t.tenantId,
      'workspace.max_count',
      new Date(end.getTime() + 1000),
    );
    expect(after).toMatchObject({ allowed: false, code: 'period_ended' });
  });

  it('does not let tenant A read tenant B billing data', async () => {
    const a = await tenant('iso-a');
    const b = await tenant('iso-b');
    await subscribed(a);
    ok(await a.owner.client.get('/billing/subscription', tenantHeader(a)), 200, 'a reads own');

    // B naming A's tenant is refused outright, and B's own view holds none of A's data.
    for (const path of ['/billing/subscription', '/billing/payments']) {
      const cross = await b.owner.client.get(path, tenantHeader(a));
      expect([403, 404], `${path}: ${JSON.stringify(cross.body)}`).toContain(cross.status);
    }
    const own = ok(
      await b.owner.client.get('/billing/subscription', tenantHeader(b)),
      200,
      'b own',
    );
    expect(own.body['subscription']).toBeNull();
    const payments = ok(
      await b.owner.client.get('/billing/payments', tenantHeader(b)),
      200,
      'b payments',
    );
    expect(payments.body['items']).toEqual([]);
  });
});
