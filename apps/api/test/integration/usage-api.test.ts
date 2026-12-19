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
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Usage summaries over real HTTP: GET /usage/summary (tenant) and GET /admin/usage (staff).
 * Real guards, real RLS, real database. Fixture ai_usage_events rows are inserted through the
 * harness inside the owning tenant's request scope, the same RLS path the gateway writes through.
 *
 * Billing boundary: as in billing-flow.test.ts, the payment provider's network calls are stubbed and
 * the subscription is activated by a webhook signed with a test secret. This proves the platform's
 * period selection, not that Razorpay produces such events.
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

interface Item {
  resourceType: string;
  unit: string;
  status: string;
  reason?: string;
  quantity: string | null;
  limit: string | null;
  limitState: string;
}
const itemsOf = (reply: Reply): Item[] => reply.body['items'] as Item[];
const item = (reply: Reply, type: string): Item => {
  const found = itemsOf(reply).find((i) => i.resourceType === type);
  expect(found, `item ${type} in ${JSON.stringify(reply.body).slice(0, 400)}`).toBeDefined();
  return found!;
};
const periodOf = (reply: Reply) =>
  obj(reply.body['period']) as { start: string; end: string; source: string };

let harness: AuthHarness;
let migrationUrl: string;
let provider: PaymentProvider;
let staff: Actor;
let planId = '';
let priceId = '';

interface Actor {
  client: Client;
  userId: string;
}
interface Tenant {
  owner: Actor;
  tenantId: string;
  workspaceId: string;
}

async function actor(label: string, mfa = false): Promise<Actor> {
  const email = harness.email(`usage-${label}-${RUN}`);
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

async function firstWorkspace(owner: Actor, tenantId: string): Promise<string> {
  const rows = await harness.sql<{ id: string }>(
    `select id from workspaces where tenant_id = $1 order by created_at limit 1`,
    [tenantId],
    { userId: owner.userId, tenantId },
  );
  return rows[0]!.id;
}

async function tenant(label: string): Promise<Tenant> {
  const owner = await actor(label);
  const created = ok(
    await owner.client.post('/tenants', { name: `Usage ${label} ${RUN}` }),
    201,
    'tenant',
  );
  const tenantId = str(created.body['id']);
  return { owner, tenantId, workspaceId: await firstWorkspace(owner, tenantId) };
}

const header = (t: Tenant): Record<string, string> => ({ 'x-tenant-id': t.tenantId });
const summary = (t: Tenant, query = '', headers: Record<string, string> = header(t)) =>
  t.owner.client.get(`/usage/summary${query}`, headers);
const adminUsage = (query: string) => staff.client.get(`/admin/usage?${query}`);

/** Inserts one ai_usage_events row inside the tenant's own request scope (RLS applies). */
async function event(
  t: { owner: Actor; tenantId: string },
  workspaceId: string,
  at: Date,
  prompt: number | null,
  completion: number | null,
): Promise<void> {
  await harness.sql(
    `insert into ai_usage_events
       (request_id, tenant_id, workspace_id, actor_type, model_alias, provider_type, upstream_model,
        prompt_tokens, completion_tokens, total_tokens, status, created_at)
     values ($1, $2, $3, 'user', 'test-alias', 'test', 'test-model', $4, $5, $6, 'success', $7)`,
    [
      `usage-${RUN}-${randomUUID()}`,
      t.tenantId,
      workspaceId,
      prompt,
      completion,
      prompt === null && completion === null ? null : (prompt ?? 0) + (completion ?? 0),
      at,
    ],
    { userId: t.owner.userId, tenantId: t.tenantId },
  );
}

async function adminPool<T>(run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

function monthWindow(now = new Date()): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

async function subscribe(t: Tenant, periodEndSeconds: number): Promise<{ startS: number }> {
  const calls = vi.mocked(provider.createCheckout).mock.results.length;
  const res = ok(
    await t.owner.client.post(
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      header(t),
    ),
    201,
    'checkout',
  );
  const made = await vi.mocked(provider.createCheckout).mock.results[calls]!.value;
  const startS = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      event: 'subscription.activated',
      created_at: startS,
      payload: {
        subscription: {
          entity: {
            id: made.providerSubscriptionId,
            status: 'active',
            current_start: startS,
            current_end: periodEndSeconds,
            notes: { checkout_id: str(res.body['checkoutId']) },
          },
        },
      },
    }),
  );
  const hook = await harness
    .http()
    .post(WEBHOOK_PATH)
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex'))
    .set('x-razorpay-event-id', `evt_${RUN}_${randomUUID().replaceAll('-', '').slice(0, 12)}`)
    .send(body.toString('utf8'));
  expect(hook.status).toBe(200);
  return { startS };
}

beforeAll(async () => {
  const url = localEnv('MIGRATION_DATABASE_URL');
  if (url === undefined) throw new Error('MIGRATION_DATABASE_URL is required');
  migrationUrl = url;
  harness = await createAuthHarness({
    NODE_ENV: 'test',
    RAZORPAY_KEY_ID: 'rzp_test_fixture00001',
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  provider = harness.app.get<PaymentProvider>(PAYMENT_PROVIDER);
  vi.spyOn(provider, 'ensureProviderPlan').mockImplementation((price) =>
    Promise.resolve({ providerPlanId: `plan_${price.priceId.slice(0, 8)}` }),
  );
  vi.spyOn(provider, 'createCheckout').mockImplementation((input) =>
    Promise.resolve({
      providerSubscriptionId: `sub_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
      hostedUrl: `https://pay.example.test/${input.checkoutId}`,
    }),
  );
  staff = await actor('staff', true);
  await adminPool((pool) =>
    pool.query(
      `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
      [staff.userId],
    ),
  );
  const created = ok(
    await staff.client.post('/admin/billing/plans', {
      slug: `usage-${RUN}`,
      name: `Usage plan ${RUN}`,
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 5 },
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

describe('usage API over HTTP', () => {
  // Shared fixture for the calendar-month cases: tenant A (two workspaces) and a foreign tenant B.
  let a: Tenant;
  let b: Tenant;
  let a2 = '';
  let win: { start: Date; end: Date };

  beforeAll(async () => {
    a = await tenant('a');
    b = await tenant('b');
    ok(
      await a.owner.client.post(`/tenants/${a.tenantId}/workspaces`, { name: `Second ${RUN}` }),
      201,
      'ws2',
    );
    const second = await harness.sql<{ id: string }>(
      `select id from workspaces where tenant_id = $1 and id <> $2`,
      [a.tenantId, a.workspaceId],
      { userId: a.owner.userId, tenantId: a.tenantId },
    );
    expect(second).toHaveLength(1);
    a2 = second[0]!.id;
    win = monthWindow();
    const mid = new Date(win.start.getTime() + 3 * DAY * 1000);
    await event(a, a.workspaceId, win.start, 100, 50); // period start: included
    await event(a, a.workspaceId, mid, 7, 3);
    await event(a, a.workspaceId, mid, null, null); // null tokens: counts as nothing
    await event(a, a.workspaceId, mid, 11, null); // partially null
    await event(a, a2, mid, 40, 2); // other workspace of the same tenant
    await event(a, a.workspaceId, new Date(win.start.getTime() - 1), 1000, 1000); // just before start
    await event(a, a.workspaceId, win.end, 2000, 2000); // period end: excluded
    await event(b, b.workspaceId, mid, 5000, 5000); // another tenant, inside the period
  }, 120_000);

  it('sums exactly the tenant rows in [start, end) and excludes other tenants', async () => {
    const res = ok(await summary(a), 200, 'summary');
    expect(res.body['tenantId']).toBe(a.tenantId);
    expect(res.body['workspaceId']).toBeNull();
    expect(periodOf(res)).toEqual({
      start: win.start.toISOString(),
      end: win.end.toISOString(),
      source: 'calendar_month',
    });
    // 100+7+11+40 prompt, 50+3+2 completion; null rows add zero; boundary rows are not counted.
    expect(item(res, 'ai_input_tokens')).toMatchObject({ status: 'measured', quantity: '158' });
    expect(item(res, 'ai_output_tokens')).toMatchObject({ status: 'measured', quantity: '55' });
    expect(item(res, 'ai_tokens_total')).toMatchObject({ status: 'measured', quantity: '213' });
    expect(JSON.stringify(res.body)).not.toContain('5000');

    const other = ok(await summary(b), 200, 'summary b');
    expect(item(other, 'ai_input_tokens').quantity).toBe('5000');
    expect(item(other, 'ai_output_tokens').quantity).toBe('5000');
    expect(item(other, 'ai_tokens_total').quantity).toBe('10000');
  });

  it('answers 404 for a workspaceId that belongs to a foreign tenant', async () => {
    const own = ok(await summary(a, `?workspaceId=${a2}`), 200, 'own workspace');
    expect(own.body['workspaceId']).toBe(a2);
    expect(item(own, 'ai_tokens_total').quantity).toBe('42');

    const foreign = await summary(a, `?workspaceId=${b.workspaceId}`);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toContain('5000');
    const unknown = await summary(a, `?workspaceId=${randomUUID()}`);
    expect(unknown.status).toBe(404);
  });

  it('reports unmetered items as unavailable with BLOCKED_SOURCE_NOT_AVAILABLE and no quantity', async () => {
    const res = ok(await summary(a), 200, 'summary');
    for (const type of [
      'workflow_execution',
      'worker_runtime_ms',
      'storage_bytes',
      'active_concurrency',
    ]) {
      const it = item(res, type);
      expect(it, type).toMatchObject({
        status: 'unavailable',
        reason: 'BLOCKED_SOURCE_NOT_AVAILABLE',
        quantity: null,
        limit: null,
      });
    }
  });

  it('refuses a spoofed tenant header or query and leaks no foreign data', async () => {
    // Header names tenant A while the caller is only a member of B.
    const header403 = await b.owner.client.get('/usage/summary', header(a));
    expect([403, 404], JSON.stringify(header403.body)).toContain(header403.status);
    expect(JSON.stringify(header403.body)).not.toContain(a.tenantId + '"');
    expect(header403.body['items']).toBeUndefined();

    // A tenantId query parameter is not part of the customer contract; it must never switch tenant.
    const spoofQuery = await summary(b, `?tenantId=${a.tenantId}`);
    expect([400, 403, 404], JSON.stringify(spoofQuery.body)).toContain(spoofQuery.status);
    expect(spoofQuery.body['items']).toBeUndefined();

    // Header and query together still resolve only to the caller's verified tenant or fail.
    const both = await b.owner.client.get(`/usage/summary?tenantId=${a.tenantId}`, header(a));
    expect([400, 403, 404]).toContain(both.status);
    expect(both.body['items']).toBeUndefined();

    // Without a header the caller's own sole membership is used; it can only ever be B, never A.
    const none = await b.owner.client.get('/usage/summary');
    if (none.status === 200) {
      expect(none.body['tenantId']).toBe(b.tenantId);
      expect(item(none, 'ai_tokens_total').quantity).toBe('10000');
    } else {
      expect(none.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('uses the subscription period for a subscribed tenant and the calendar month otherwise', async () => {
    const t = await tenant('sub');
    const before = ok(await summary(t), 200, 'no subscription');
    expect(periodOf(before).source).toBe('calendar_month');
    expect(periodOf(before).start).toBe(win.start.toISOString());

    const endS = Math.floor(Date.now() / 1000) + 10 * DAY;
    const { startS } = await subscribe(t, endS);
    const at = (s: number) => new Date(s * 1000);
    await event(t, t.workspaceId, at(startS - DAY), 900, 900); // inside the month, before the period
    await event(t, t.workspaceId, at(startS + DAY), 4, 6); // inside the subscription period
    await event(t, t.workspaceId, at(endS), 800, 800); // period end: excluded

    const res = ok(await summary(t), 200, 'subscribed');
    expect(periodOf(res).source).toBe('subscription');
    expect(periodOf(res).end).toBe(at(endS).toISOString());
    const startMs = new Date(periodOf(res).start).getTime();
    expect(Math.abs(startMs - startS * 1000)).toBeLessThanOrEqual(5_000);
    expect(item(res, 'ai_input_tokens').quantity).toBe('4');
    expect(item(res, 'ai_output_tokens').quantity).toBe('6');
  });

  it('denies /admin/usage to a non-staff user and allows staff, with 404 for an unknown tenant', async () => {
    const q = `tenantId=${a.tenantId}`;
    const denied = await a.owner.client.get(`/admin/usage?${q}`);
    expect(denied.status).toBe(403);
    expect(denied.body['items']).toBeUndefined();

    const allowed = ok(await adminUsage(q), 200, 'staff');
    expect(allowed.body['tenantId']).toBe(a.tenantId);
    expect(item(allowed, 'ai_tokens_total').quantity).toBe('213');

    expect((await adminUsage(`tenantId=${randomUUID()}`)).status).toBe(404);
    expect((await staff.client.get('/admin/usage')).status).toBe(400); // tenantId is required
  });

  it('filters admin usage by tenant, workspace and range, and rejects ranges over 366 days', async () => {
    const q = `tenantId=${a.tenantId}`;
    const inWs1 = ok(await adminUsage(`${q}&workspaceId=${a.workspaceId}`), 200, 'ws1');
    expect(item(inWs1, 'ai_input_tokens').quantity).toBe('118');
    expect(item(inWs1, 'ai_output_tokens').quantity).toBe('53');
    const inWs2 = ok(await adminUsage(`${q}&workspaceId=${a2}`), 200, 'ws2');
    expect(item(inWs2, 'ai_tokens_total').quantity).toBe('42');
    expect((await adminUsage(`${q}&workspaceId=${b.workspaceId}`)).status).toBe(404);

    // Range start is inclusive and end exclusive; explicit bounds replace the default period.
    const full = ok(
      await adminUsage(`${q}&from=${win.start.toISOString()}&to=${win.end.toISOString()}`),
      200,
      'full',
    );
    expect(item(full, 'ai_tokens_total').quantity).toBe('213');
    const afterStart = ok(
      await adminUsage(
        `${q}&from=${new Date(win.start.getTime() + 1).toISOString()}&to=${win.end.toISOString()}`,
      ),
      200,
      'after start',
    );
    expect(item(afterStart, 'ai_input_tokens').quantity).toBe('58'); // start-boundary row (100) gone
    const wide = ok(
      await adminUsage(
        `${q}&from=${new Date(win.start.getTime() - 1).toISOString()}&to=${new Date(win.end.getTime() + 1).toISOString()}`,
      ),
      200,
      'wide',
    );
    expect(item(wide, 'ai_input_tokens').quantity).toBe(String(158 + 1000 + 2000));
    expect(periodOf(full).start).toBe(win.start.toISOString());

    // Foreign tenant rows never appear for tenant A, even over a wide range.
    expect(JSON.stringify(wide.body)).not.toContain('5000');

    const from = new Date(Date.UTC(2024, 0, 1));
    const iso = (d: Date) => d.toISOString();
    const max = new Date(from.getTime() + 366 * DAY * 1000);
    ok(await adminUsage(`${q}&from=${iso(from)}&to=${iso(max)}`), 200, '366 days');
    const tooLong = await adminUsage(
      `${q}&from=${iso(from)}&to=${iso(new Date(max.getTime() + 1))}`,
    );
    expect(tooLong.status).toBe(400);
    const reversed = await adminUsage(`${q}&from=${iso(max)}&to=${iso(from)}`);
    expect(reversed.status).toBe(400);
  });
});
