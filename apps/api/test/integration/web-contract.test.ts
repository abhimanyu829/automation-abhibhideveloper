/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { generateSync } from 'otplib';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
} from '../../src/billing/provider/payment-provider';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';
import { templatePackage } from '../helpers/template-package';
import { createAiClient } from '../../../web/lib/ai';
import type { ApiResult } from '../../../web/lib/api-client';
import { createBillingClient } from '../../../web/lib/billing';
import { createSessionClient } from '../../../web/lib/session-client';
import { createTemplateClient } from '../../../web/lib/templates';
import { createUsageClient } from '../../../web/lib/usage';

/**
 * Web-to-API contract proof (Phase 12, requirement 2).
 *
 * The REAL web clients from `apps/web/lib` are pointed at the REAL API listening on an ephemeral
 * port, with a real session cookie and CSRF token. The clients zod-parse every response against the
 * `@saas/contracts` schema, so a shape mismatch surfaces here as `ok: false / INVALID_RESPONSE`.
 *
 * Only the payment provider's network methods are stubbed (as in billing-flow.test.ts); webhooks are
 * signed with a test secret. No claim is made about Razorpay itself.
 */

const API = API_V1_PREFIX;
const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString('hex')}`;
const KEY_SECRET = `rzpsec_${randomBytes(16).toString('hex')}`;
const DAY = 86_400;
const RUN = Math.random().toString(36).slice(2, 8);

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** A cookie-jar client over supertest, used only to build fixtures and sessions. */
class Jar {
  readonly jar = new Map<string, string>();
  constructor(private readonly h: AuthHarness) {}

  cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  csrf(): string {
    return this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
  }

  async send(
    method: 'get' | 'post' | 'put',
    path: string,
    payload?: object,
    headers: Record<string, string> = {},
    raw?: Buffer,
  ): Promise<Reply> {
    const all: Record<string, string> = { origin: this.h.origin, ...headers };
    if (this.jar.size > 0) all['cookie'] = this.cookieHeader();
    if (this.csrf() !== '') all['x-csrf-token'] = this.csrf();
    const req = this.h.http()[method](`${API}${path}`).set(all);
    if (raw !== undefined) req.set('content-type', 'application/zip').send(raw);
    else if (method !== 'get') req.send(payload ?? {});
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
  put = (path: string, payload?: object) => this.send('put', path, payload);
}

function ok(reply: Reply, status: number, label: string): Reply {
  expect(reply.status, `${label}: ${JSON.stringify(reply.body).slice(0, 500)}`).toBe(status);
  return reply;
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Unwraps a client result, failing with the client error (code, status) when it is a refusal. */
function data<T>(result: ApiResult<T>, label: string): T {
  if (!result.ok) {
    throw new Error(
      `${label}: ${result.error.code} status=${String(result.error.status)} ${result.error.message} ${JSON.stringify(result.error.details ?? [])}`,
    );
  }
  return result.data;
}

/** A customer call to a staff method must be a refusal with no data. */
function expectRefused(result: ApiResult<unknown>, label: string): void {
  expect(result.ok, `${label} must be refused`).toBe(false);
  if (!result.ok) {
    expect([401, 403], `${label}: ${result.error.code}/${String(result.error.status)}`).toContain(
      result.error.status,
    );
    expect(result).not.toHaveProperty('data');
  }
}

let harness: AuthHarness;
let migrationUrl: string;
let baseUrl: string;
let provider: PaymentProvider;

interface Actor {
  jar: Jar;
  userId: string;
}
let staff: Actor;
let owner: Actor;
let tenantId = '';
let workspaceId = '';
let noSubOwner: Actor;
let noSubTenantId = '';
let subscriptionBefore: unknown = 'unset';

let planId = '';
let versionId = '';
let priceId = '';
const templateSlug = `wc-tpl-${RUN}`;
let templateId = '';

async function actor(label: string, mfa = false): Promise<Actor> {
  const email = harness.email(`wc-${label}-${RUN}`);
  const jar = new Jar(harness);
  ok(
    await jar.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  ok(
    await jar.post('/auth/email/verification/confirm', { token: harness.capturedToken(email) }),
    200,
    `verify ${label}`,
  );
  ok(await jar.post('/auth/login', { email, password: TEST_PASSWORD }), 200, `login ${label}`);
  const me = ok(await jar.get('/auth/me'), 200, 'me').body['user'] as Record<string, unknown>;
  const userId = str(me['id']);
  if (mfa) {
    const seed = str(
      ok(await jar.post('/auth/mfa/enrollment'), 200, 'enrol').body['manualEntryKey'],
    );
    ok(
      await jar.post('/auth/mfa/enrollment/confirm', { code: generateSync({ secret: seed }) }),
      200,
      'confirm',
    );
    ok(await jar.post('/auth/login', { email, password: TEST_PASSWORD }), 200, 'relogin');
    ok(
      await jar.post('/auth/mfa/verify', { code: generateSync({ secret: seed }) }),
      200,
      'step-up',
    );
  }
  return { jar, userId };
}

async function adminSql<T>(run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

/** The real web clients for one actor: their cookie, their CSRF token, the browser's origin header. */
function clientsFor(a: Actor) {
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', harness.origin);
    return fetch(input, { ...init, headers });
  };
  const common = {
    baseUrl,
    fetchImpl,
    cookieSource: () => a.jar.cookieHeader(),
  };
  const csrf = () => {
    const token = a.jar.csrf();
    return token === '' ? null : { headerName: 'x-csrf-token', token };
  };
  return {
    billing: createBillingClient({ ...common, csrf }),
    usage: createUsageClient(common),
    ai: createAiClient({ ...common, csrf }),
    templates: createTemplateClient({ ...common, csrf }),
    session: createSessionClient({ ...common, csrf }),
  };
}

async function activate(a: Actor, tid: string): Promise<void> {
  const calls = vi.mocked(provider.createCheckout).mock.results.length;
  const res = ok(
    await a.jar.post(
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      { 'x-tenant-id': tid },
    ),
    201,
    'checkout',
  );
  const made = await vi.mocked(provider.createCheckout).mock.results[calls]!.value;
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      event: 'subscription.activated',
      created_at: now,
      payload: {
        subscription: {
          entity: {
            id: made.providerSubscriptionId,
            status: 'active',
            current_start: now,
            current_end: now + 30 * DAY,
            notes: { checkout_id: str(res.body['checkoutId']) },
          },
        },
      },
    }),
  );
  const hook = await harness
    .http()
    .post(`${API}/billing/webhooks/razorpay`)
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex'))
    .set('x-razorpay-event-id', `evt_${RUN}_${randomUUID().replaceAll('-', '').slice(0, 12)}`)
    .send(body.toString('utf8'));
  expect(hook.status).toBe(200);
}

beforeAll(async () => {
  const url = process.env['MIGRATION_DATABASE_URL'];
  harness = await createAuthHarness({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BILLING_ENFORCEMENT: 'on',
    AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '50',
    RAZORPAY_KEY_ID: 'rzp_test_fixture00001',
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  // The harness loads the repository environment files, so read the variable afterwards.
  migrationUrl = process.env['MIGRATION_DATABASE_URL'] ?? url ?? '';
  if (migrationUrl === '') throw new Error('MIGRATION_DATABASE_URL is required');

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

  // Real HTTP on an ephemeral port: the web clients use real fetch against it.
  await harness.app.listen(0, '127.0.0.1');
  const address = harness.app.getHttpServer().address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  staff = await actor('staff', true);
  await adminSql((pool) =>
    pool.query(
      `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
      [staff.userId],
    ),
  );

  // Staff fixtures: a published plan, a published template, an AI catalogue entry.
  const created = ok(
    await staff.jar.post('/admin/billing/plans', {
      slug: `wc-${RUN}`,
      name: `Contract plan ${RUN}`,
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 3, 'ai.enabled': true },
    }),
    201,
    'create plan',
  );
  planId = str(created.body['id']);
  const version = (created.body['versions'] as Array<Record<string, unknown>>)[0]!;
  versionId = str(version['id']);
  priceId = str((version['prices'] as Array<Record<string, unknown>>)[0]!['id']);
  ok(
    await staff.jar.post(`/admin/billing/plans/${planId}/versions/${versionId}/publish`),
    200,
    'publish',
  );

  const tpl = ok(
    await staff.jar.post('/admin/templates', {
      slug: templateSlug,
      name: 'Lead router',
      summary: 'Routes inbound leads to the right owner based on region and score.',
      description: 'A starter workflow for teams that receive leads from several channels.',
      category: 'sales',
      tags: ['crm', 'lead-routing'],
      pricing: { type: 'free', amount: null, currency: null, note: 'Included with every plan' },
    }),
    201,
    'create template',
  );
  templateId = str(tpl.body['id']);
  const upload = ok(
    await staff.jar.send(
      'post',
      `/admin/templates/${templateId}/versions`,
      undefined,
      {},
      templatePackage({ manifestOverrides: { templateSlug } }),
    ),
    201,
    'upload',
  );
  const tplVersionId = str((upload.body['version'] as Record<string, unknown>)['id']);
  ok(
    await staff.jar.post(`/admin/templates/${templateId}/publish`, { versionId: tplVersionId }),
    200,
    'publish template',
  );

  const providerType = `wc-${RUN}`;
  const prov = ok(
    await staff.jar.post('/admin/ai/providers', {
      providerType,
      displayName: `${providerType} primary`,
      gatewayProvider: 'litellm',
      credentialReference: `env:WC_${RUN.toUpperCase()}_API_KEY`,
    }),
    201,
    'ai provider',
  );
  const alias = `wc-model-${RUN}`;
  const model = ok(
    await staff.jar.post('/admin/ai/models', {
      alias,
      providerConfigId: str(prov.body['id']),
      upstreamModel: `openai/${alias}`,
      enabled: true,
      features: ['chat'],
      maxOutputTokens: 4096,
    }),
    201,
    'ai model',
  );
  ok(
    await staff.jar.post(`/admin/ai/models/${str(model.body['id'])}/prices`, {
      currency: 'USD',
      inputPerMillionMinor: 100,
      outputPerMillionMinor: 200,
      minorUnitsPerMajor: 100,
      verified: true,
    }),
    201,
    'ai price',
  );

  // Customers: one that will subscribe, one that never does.
  owner = await actor('owner');
  noSubOwner = await actor('nosub');
  const t1 = ok(await owner.jar.post('/tenants', { name: `WC ${RUN}` }), 201, 'tenant');
  tenantId = str(t1.body['id']);
  const t2 = ok(await noSubOwner.jar.post('/tenants', { name: `WC none ${RUN}` }), 201, 'tenant 2');
  noSubTenantId = str(t2.body['id']);

  // Before activation the web client sees no subscription; after the signed webhook it sees a DTO.
  const ownerClients = clientsFor(owner);
  subscriptionBefore = data(await ownerClients.billing.getSubscription(tenantId), 'sub before');
  await activate(owner, tenantId);

  // The workspace is created through the real web client; its creator is an active member, which the
  // AI request surface requires (the default workspace made with the tenant has no member row).
  const created2 = data(
    await ownerClients.session.createWorkspace(tenantId, { name: `WC ws ${RUN}` }),
    'createWorkspace',
  );
  workspaceId = created2.workspace.id;
  // Workspace creation adds no member row, and /ai/* requires an active workspace membership.
  ok(
    await owner.jar.post(`/tenants/${tenantId}/workspaces/${workspaceId}/members`, {
      userId: owner.userId,
      role: 'workspace_operator',
    }),
    201,
    'add owner as workspace member',
  );

  ok(
    await staff.jar.put('/admin/ai/policies', {
      tenantId,
      workspaceId,
      enabled: true,
      allowedModelAliases: [alias],
      defaultModelAlias: alias,
      requestsPerMinute: 60,
      maxOutputTokens: 1024,
      budgetPeriod: 'monthly',
      budgetLimitMinor: null,
      budgetCurrency: 'USD',
    }),
    200,
    'ai policy',
  );
  await harness.sql(
    `insert into ai_usage_events
       (request_id, tenant_id, workspace_id, actor_type, model_alias, provider_type, upstream_model,
        prompt_tokens, completion_tokens, total_tokens, status, created_at)
     values ($1, $2, $3, 'user', $4, 'test', 'test-model', 10, 5, 15, 'success', now())`,
    [`wc-${RUN}-${randomUUID()}`, tenantId, workspaceId, alias],
    { userId: owner.userId, tenantId },
  );
}, 240_000);

afterAll(async () => {
  try {
    if (planId !== '') await staff.jar.post(`/admin/billing/plans/${planId}/archive`);
  } catch {
    // already archived
  }
  vi.restoreAllMocks();
  await harness?.close();
});

describe('web clients against the real API: customer', () => {
  it('session me() and billing plans', async () => {
    const c = clientsFor(owner);
    const me = data(await c.session.me(), 'me');
    expect(me.user.id).toBe(owner.userId);

    const plans = data(await c.billing.listPlans(tenantId), 'listPlans');
    expect(JSON.stringify(plans)).toContain(planId);
  });

  it('getSubscription is null before activation and a DTO after, then payments', async () => {
    const c = clientsFor(owner);
    expect(subscriptionBefore).toBeNull();
    expect(
      data(await clientsFor(noSubOwner).billing.getSubscription(noSubTenantId), 'none'),
    ).toBeNull();

    const sub = data(await c.billing.getSubscription(tenantId), 'getSubscription');
    expect(sub).not.toBeNull();
    expect(sub?.status).toBe('active');

    const payments = data(await c.billing.listPayments(tenantId), 'listPayments');
    expect(Array.isArray(payments.items)).toBe(true);
  });

  it('usage summary reflects the fixture ai_usage_events row', async () => {
    const c = clientsFor(owner);
    const summary = data(await c.usage.getUsageSummary(tenantId), 'getUsageSummary');
    expect(JSON.stringify(summary)).toContain('15');
    data(await c.usage.getUsageSummary(tenantId, workspaceId), 'getUsageSummary(workspace)');
  });

  it('AI workspaceAccess and workspaceUsage', async () => {
    const c = clientsFor(owner);
    const access = data(await c.ai.workspaceAccess(tenantId, workspaceId), 'workspaceAccess');
    expect(access.enabled).toBe(true);
    data(await c.ai.workspaceUsage(tenantId, workspaceId), 'workspaceUsage');
  });

  it('template marketplace list, detail, and both preflights', async () => {
    const c = clientsFor(owner);
    const list = data(await c.templates.listMarketplace({ query: templateSlug } as never), 'list');
    expect(JSON.stringify(list)).toContain(templateSlug);
    const detail = data(await c.templates.getMarketplaceTemplate(templateSlug), 'detail');
    expect(detail.slug).toBe(templateSlug);
    data(await c.templates.deploymentPreflight(templateSlug), 'deploymentPreflight');
    data(await c.templates.globalDeploymentPreflight(), 'globalDeploymentPreflight');
  });
});

describe('web clients against the real API: platform staff', () => {
  it('billing staff surface', async () => {
    const c = clientsFor(staff);
    const plans = data(await c.billing.adminListPlans(), 'adminListPlans');
    expect(JSON.stringify(plans)).toContain(planId);
    data(await c.billing.adminPreviewVersion(planId, versionId), 'adminPreviewVersion');
    const subs = data(await c.billing.adminListSubscriptions(), 'adminListSubscriptions');
    expect(subs.items.length).toBeGreaterThan(0);
    data(await c.billing.adminListWebhookEvents(), 'adminListWebhookEvents');
    data(await c.billing.adminProviderStatus(), 'adminProviderStatus');
  });

  it('usage, AI providers, templates and the global preflight', async () => {
    const c = clientsFor(staff);
    const usage = data(await c.usage.getAdminUsage({ tenantId }), 'getAdminUsage');
    expect(JSON.stringify(usage)).toContain('15');
    const providers = data(await c.ai.listProviders(), 'listProviders');
    expect(JSON.stringify(providers)).toContain(`wc-${RUN}`);
    const templates = data(await c.templates.listAdminTemplates(), 'listAdminTemplates');
    expect(JSON.stringify(templates)).toContain(templateSlug);
    data(await c.templates.globalDeploymentPreflight(), 'globalDeploymentPreflight');
  });
});

describe('a customer session is refused every staff-only call', () => {
  it('returns a 401/403 refusal and no data', async () => {
    const c = clientsFor(owner);
    expectRefused(await c.billing.adminListPlans(), 'adminListPlans');
    expectRefused(await c.billing.adminPreviewVersion(planId, versionId), 'adminPreviewVersion');
    expectRefused(await c.billing.adminListSubscriptions(), 'adminListSubscriptions');
    expectRefused(await c.billing.adminListWebhookEvents(), 'adminListWebhookEvents');
    expectRefused(await c.billing.adminProviderStatus(), 'adminProviderStatus');
    expectRefused(await c.usage.getAdminUsage({ tenantId }), 'getAdminUsage');
    expectRefused(await c.ai.listProviders(), 'listProviders');
    expectRefused(await c.templates.listAdminTemplates(), 'listAdminTemplates');
  });

  it('refuses an unauthenticated caller the same way', async () => {
    const anon = clientsFor({ jar: new Jar(harness), userId: '' });
    expectRefused(await anon.billing.adminListPlans(), 'anon adminListPlans');
    expectRefused(await anon.session.me(), 'anon me');
  });
});
