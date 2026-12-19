/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { RazorpayProvider } from '../../src/billing/provider/razorpay.provider';
import { DatabaseService } from '../../src/database/database.service';
import { SubscriptionService } from '../../src/subscriptions/subscription.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Phase 8 negative security cases that the schema and webhook suites do not cover. Real HTTP, real
 * guards, real RLS and database. The payment provider is a local loopback stand-in reached by
 * pointing the adapter at it, so this proves the platform's behaviour, not Razorpay's.
 *
 * Cases run in order: the third creates the active subscription the fourth and sixth rely on.
 */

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

const KEY_ID = `rzp_test_${randomBytes(6).toString('hex')}`;
const KEY_SECRET = `rzpsec_${randomBytes(16).toString('hex')}`;
const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString('hex')}`;
const BASIC_AUTH = Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64');
const WEBHOOK_PATH = `${API_V1_PREFIX}/billing/webhooks/razorpay`;
const suffix = String(Date.now()).slice(-9);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

class Client {
  private readonly jar = new Map<string, string>();
  constructor(private readonly h: AuthHarness) {}

  async send(
    method: 'get' | 'post',
    path: string,
    payload?: object,
    extra: Record<string, string> = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = { origin: this.h.origin, ...extra };
    if (this.jar.size > 0) {
      headers['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName);
    if (csrf !== undefined && csrf !== '') headers['x-csrf-token'] = csrf;
    const req = this.h.http()[method](`${API_V1_PREFIX}${path}`).set(headers);
    if (payload !== undefined) req.send(payload);
    const res = await req;
    for (const cookie of (res.headers['set-cookie'] ?? []) as string[]) {
      const [pair] = String(cookie).split(';');
      const i = pair === undefined ? -1 : pair.indexOf('=');
      if (pair !== undefined && i > 0) this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
  }
}

interface Actor {
  userId: string;
  email: string;
  client: Client;
}

/** Local loopback Razorpay stand-in. Records every call and can fail subscription creation. */
class StandInProvider {
  private server: Server | null = null;
  failSubscriptions = false;
  readonly calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((ok) => this.server!.listen(0, '127.0.0.1', () => ok()));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    const server = this.server;
    if (server !== null) await new Promise<void>((ok) => server.close(() => ok()));
  }
  count(pathPart: string): number {
    return this.calls.filter((c) => c.path.includes(pathPart)).length;
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const path = req.url ?? '';
    this.calls.push({ method: req.method ?? '', path, body });
    const json = (status: number, payload: object): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (path.endsWith('/plans')) {
      json(200, { id: `plan_${randomBytes(8).toString('hex')}` });
    } else if (path.endsWith('/subscriptions')) {
      if (this.failSubscriptions) {
        // A hostile upstream that echoes the caller's credentials back in its error body.
        json(500, { error: `exploded, saw ${req.headers.authorization ?? ''} ${KEY_SECRET}` });
      } else {
        json(200, {
          id: `sub_${randomBytes(8).toString('hex')}`,
          short_url: `https://rzp.example.test/${randomUUID()}`,
          status: 'created',
        });
      }
    } else if (path.endsWith('/cancel')) {
      json(200, { id: path.split('/').at(-2), status: 'active' });
    } else {
      json(404, {});
    }
  }
}

let harness: AuthHarness;
let database: DatabaseService;
let catalog: PlanCatalogService;
let staff: PlatformContext;
let provider: StandInProvider;
let owner: Actor;
let member: Actor;
let staffUserId = '';
let tenantId = '';
let planId = '';
let versionId = '';
let priceId = '';
let checkoutId = '';
let providerSubscriptionId = '';
let migrationUrl = '';

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

async function createActor(label: string): Promise<Actor> {
  const email = harness.email(label);
  const client = new Client(harness);
  expect(
    (await client.send('post', '/auth/register', { email, password: TEST_PASSWORD })).status,
  ).toBe(202);
  expect(
    (
      await client.send('post', '/auth/email/verification/confirm', {
        token: harness.capturedToken(email),
      })
    ).status,
  ).toBe(200);
  expect(
    (await client.send('post', '/auth/login', { email, password: TEST_PASSWORD })).status,
  ).toBe(200);
  const me = await client.send('get', '/auth/me');
  return { userId: str((me.body['user'] as Record<string, unknown>)['id']), email, client };
}

const asTenant = (): Record<string, string> => ({ 'x-tenant-id': tenantId });
const signBody = (body: string): string =>
  createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');

function event(type: string, createdAt: number, status: string): string {
  return JSON.stringify({
    event: type,
    created_at: createdAt,
    payload: {
      subscription: {
        entity: {
          id: providerSubscriptionId,
          status,
          current_start: NOW,
          current_end: NOW + 30 * DAY,
          notes: { checkout_id: checkoutId },
        },
      },
    },
  });
}

async function deliver(body: string, eventId = `evt_${suffix}_${randomUUID().slice(0, 12)}`) {
  return harness
    .http()
    .post(WEBHOOK_PATH)
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signBody(body))
    .set('x-razorpay-event-id', eventId)
    .send(body);
}

async function subscriptionRows(): Promise<
  Array<{ status: string; cancel_at_period_end: boolean }>
> {
  return runScoped(database, { userId: owner.userId, tenantId }, async (tx) => {
    const r = await tx.query<{ status: string; cancel_at_period_end: boolean }>(
      `select status, cancel_at_period_end from billing_subscriptions where tenant_id = $1`,
      [tenantId],
    );
    return r.rows;
  });
}

describe('billing negative security cases', () => {
  beforeAll(async () => {
    migrationUrl = localEnv('MIGRATION_DATABASE_URL') ?? '';
    if (migrationUrl === '') throw new Error('MIGRATION_DATABASE_URL is required');
    provider = new StandInProvider();
    await provider.start();
    harness = await createAuthHarness({
      RAZORPAY_KEY_ID: KEY_ID,
      RAZORPAY_KEY_SECRET: KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    database = harness.app.get(DatabaseService);
    // Point the adapter at the loopback stand-in (the base URL is fixed at construction).
    (
      harness.app.get(RazorpayProvider, { strict: false }) as unknown as { baseUrl: string }
    ).baseUrl = provider.baseUrl;

    const staffRow = await database.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status) values ($1, $1, 'active') returning id`,
      [`p8-neg-staff-${suffix}@example.test`],
    );
    staffUserId = staffRow.rows[0]!.id;
    const admin = new Pool({ connectionString: migrationUrl, max: 1 });
    try {
      await admin.query(
        `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
        [staffUserId],
      );
    } finally {
      await admin.end();
    }
    staff = {
      kind: 'platform',
      userId: staffUserId,
      platformRole: 'platform_super_admin',
      permissions: new Set(),
    } as unknown as PlatformContext;
    catalog = new PlanCatalogService(database, harness.app.get(AuditService));
    const plan = await catalog.createDraft(staff, {
      slug: `p8-neg-${suffix}`,
      name: 'Negative plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 3 },
    });
    planId = plan.id;
    versionId = plan.versions[0]!.id;
    priceId = plan.versions[0]!.prices[0]!.id;
    await catalog.publish(staff, planId, versionId);

    owner = await createActor('p8-neg-owner');
    member = await createActor('p8-neg-member');
    const tenant = await owner.client.send('post', '/tenants', { name: `neg ${suffix}` });
    expect(tenant.status).toBe(201);
    tenantId = str(tenant.body['id']);
    expect(
      (
        await owner.client.send('post', `/tenants/${tenantId}/invitations`, {
          email: member.email,
          role: 'tenant_member',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await member.client.send('post', '/invitations/accept', {
          token: harness.capturedToken(member.email),
        })
      ).status,
    ).toBe(200);
    await member.client.send('post', '/auth/login', {
      email: member.email,
      password: TEST_PASSWORD,
    });
  }, 180_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    try {
      if (planId !== '') await catalog.archive(staff, planId);
    } catch {
      // already archived
    }
    await provider?.stop();
    await harness?.close();
  }, 60_000);

  it('runs the API as a database role that is neither superuser nor BYPASSRLS', async () => {
    const r = await database.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `select rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('refuses a tenant_member on checkout and cancel, and offers tenants no immediate-cancel route', async () => {
    const before = provider.calls.length;
    const checkout = await member.client.send(
      'post',
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      asTenant(),
    );
    const cancel = await member.client.send('post', '/billing/subscription/cancel', {}, asTenant());
    expect(checkout.status).toBe(403);
    expect(cancel.status).toBe(403);

    // The only cancel routes are period-end ones; an owner reaching for an immediate or staff route fails.
    for (const path of [
      '/billing/subscription/cancel-now',
      '/billing/subscription/cancel/immediate',
      '/billing/subscription/terminate',
    ]) {
      expect((await owner.client.send('post', path, {}, asTenant())).status).toBe(404);
    }
    const staffRoute = await owner.client.send(
      'post',
      `/admin/billing/subscriptions/${randomUUID()}/cancel`,
      { reason: 'tenant attempt' },
      asTenant(),
    );
    expect([401, 403, 404]).toContain(staffRoute.status);
    expect(provider.calls.length).toBe(before);
    expect(await subscriptionRows()).toEqual([]);
  });

  it('rejects tenantId, amount and immediate fields in checkout and cancel bodies, then takes the stored price', async () => {
    const before = provider.count('/subscriptions');
    const rejected = await owner.client.send(
      'post',
      '/billing/checkout',
      {
        priceId,
        idempotencyKey: `idem-${randomUUID()}`,
        tenantId: randomUUID(),
        amount: 1,
        currency: 'INR',
      },
      asTenant(),
    );
    expect(rejected.status).toBe(400);
    expect(provider.count('/subscriptions')).toBe(before);
    expect(await subscriptionRows()).toEqual([]);

    const started = await owner.client.send(
      'post',
      '/billing/checkout',
      { priceId, idempotencyKey: `idem-${randomUUID()}` },
      asTenant(),
    );
    expect(started.status).toBe(201);
    checkoutId = str(started.body['checkoutId']);
    // The amount the provider plan was created with is the stored price, not anything the client sent.
    const planCall = provider.calls.find((c) => c.path.endsWith('/plans'))!;
    expect((planCall.body['item'] as Record<string, unknown>)['amount']).toBe(49_900);

    const sub = await runScoped(database, { userId: owner.userId, tenantId }, async (tx) => {
      const r = await tx.query<{ provider_subscription_id: string }>(
        `select provider_subscription_id from billing_subscriptions where tenant_id = $1`,
        [tenantId],
      );
      return r.rows[0]!.provider_subscription_id;
    });
    providerSubscriptionId = sub;
    expect((await deliver(event('subscription.activated', NOW - 100, 'active'))).status).toBe(200);
    expect((await subscriptionRows())[0]).toMatchObject({
      status: 'active',
      cancel_at_period_end: false,
    });

    const cancelsBefore = provider.count('/cancel');
    const badCancel = await owner.client.send(
      'post',
      '/billing/subscription/cancel',
      { tenantId: randomUUID(), amount: 1, immediate: true },
      asTenant(),
    );
    expect(badCancel.status).toBe(400);
    expect(provider.count('/cancel')).toBe(cancelsBefore);

    const cancel = await owner.client.send('post', '/billing/subscription/cancel', {}, asTenant());
    expect(cancel.status).toBe(200);
    expect(cancel.body['cancelAtPeriodEnd']).toBe(true);
    expect(cancel.body['status']).toBe('active');
    expect(provider.count('/cancel')).toBe(cancelsBefore + 1);
  });

  it('keeps a cancelled subscription cancelled when an old or newer activation is replayed', async () => {
    expect((await deliver(event('subscription.cancelled', NOW - 50, 'cancelled'))).status).toBe(
      200,
    );
    expect((await subscriptionRows())[0]).toMatchObject({
      status: 'canceled',
      cancel_at_period_end: false,
    });

    // The original activation again under a fresh event id, and a later-stamped one: both are no-ops.
    expect((await deliver(event('subscription.activated', NOW - 100, 'active'))).status).toBe(200);
    expect((await deliver(event('subscription.charged', NOW + 500, 'active'))).status).toBe(200);
    expect((await subscriptionRows())[0]).toMatchObject({ status: 'canceled' });
  });

  it('never logs the key id, key secret, webhook secret or basic-auth header across provider and webhook failures', async () => {
    const second = await owner.client.send('post', '/tenants', { name: `neg2 ${suffix}` });
    const otherTenant = str(second.body['id']);
    provider.failSubscriptions = true;
    let failed: Reply;
    try {
      failed = await owner.client.send(
        'post',
        '/billing/checkout',
        { priceId, idempotencyKey: `idem-${randomUUID()}` },
        { 'x-tenant-id': otherTenant },
      );
    } finally {
      provider.failSubscriptions = false;
    }
    expect(failed.status).toBe(502);
    expect(JSON.stringify(failed.body)).not.toContain(KEY_SECRET);

    // A webhook that verifies but fails while processing, and one with a bad signature.
    vi.spyOn(
      harness.app.get(SubscriptionService),
      'applyVerifiedProviderEvent',
    ).mockRejectedValueOnce(new Error('injected processing failure'));
    expect((await deliver(event('subscription.activated', NOW, 'active'))).status).toBe(500);
    await harness
      .http()
      .post(WEBHOOK_PATH)
      .set('content-type', 'application/json')
      .set('x-razorpay-signature', 'c'.repeat(64))
      .set('x-razorpay-event-id', `evt_${suffix}_${randomUUID().slice(0, 12)}`)
      .send('{}');

    const logs = harness.logs.text();
    for (const secret of [KEY_ID, KEY_SECRET, WEBHOOK_SECRET, BASIC_AUTH]) {
      expect(logs).not.toContain(secret);
    }
  });

  it('audits plan publish and subscription cancel without credential-like content', async () => {
    const published = await runScoped(
      database,
      { userId: staffUserId, tenantId: null },
      async (tx) => {
        const r = await tx.query<Record<string, unknown>>(
          `select action, outcome, actor_id, target_id, metadata from audit_events
          where action = 'billing.plan.published' and target_id = $1`,
          [versionId],
        );
        return r.rows;
      },
    );
    const cancelled = await runScoped(database, { userId: owner.userId, tenantId }, async (tx) => {
      const r = await tx.query<Record<string, unknown>>(
        `select action, outcome, actor_id, target_id, metadata from audit_events
          where tenant_id = $1 and action = 'billing.subscription.cancel_requested'`,
        [tenantId],
      );
      return r.rows;
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ outcome: 'success', actor_id: staffUserId });
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ outcome: 'success', actor_id: owner.userId });

    const serialised = JSON.stringify([...published, ...cancelled]);
    for (const secret of [KEY_ID, KEY_SECRET, WEBHOOK_SECRET, BASIC_AUTH]) {
      expect(serialised).not.toContain(secret);
    }
    expect(serialised).not.toMatch(
      /secret|token|password|authorization|credential|api_?key|rzp_|whsec_/iu,
    );
  });
});
