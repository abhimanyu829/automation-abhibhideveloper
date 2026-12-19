/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { RateLimitService } from '../../src/auth/rate-limit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { BillingWebhooksModule } from '../../src/billing/webhooks/billing-webhooks.module';
import { DatabaseService } from '../../src/database/database.service';
import { SubscriptionService } from '../../src/subscriptions/subscription.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Webhook ingestion through real HTTP, the real raw-body parser, the real database and the real
 * rate limiter. Bodies are signed with a test secret using the same HMAC the adapter verifies, so
 * these are fixture-signed tests: they prove this service's behaviour, not that Razorpay's
 * signatures verify. Billing tables have no delete policy, so each test uses a fresh tenant and
 * unique event ids, and the suite archives the plan it creates.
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

const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString('hex')}`;
const KEY_SECRET = `rzpsec_${randomBytes(16).toString('hex')}`;
const PATH = '/api/v1/billing/webhooks/razorpay';
const suffix = String(Date.now()).slice(-9);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

let testApp: TestApplication;
let database: DatabaseService;
let subscriptions: SubscriptionService;
let rateLimit: RateLimitService;
let staffUserId = '';
let customerUserId = '';
let planId = '';
let versionId = '';
let priceId = '';
let catalog: PlanCatalogService;
let staff: PlatformContext;

interface Fixture {
  tenantId: string;
  subscriptionId: string;
  providerSubscriptionId: string;
  checkoutId: string;
}

const sign = (body: Buffer, secret = WEBHOOK_SECRET): string =>
  createHmac('sha256', secret).update(body).digest('hex');

function eventBody(
  f: { providerSubscriptionId: string; checkoutId: string },
  type = 'subscription.activated',
): Buffer {
  return Buffer.from(
    JSON.stringify({
      event: type,
      created_at: NOW,
      payload: {
        subscription: {
          entity: {
            id: f.providerSubscriptionId,
            status: 'active',
            current_start: NOW,
            current_end: NOW + 30 * DAY,
            notes: { checkout_id: f.checkoutId },
          },
        },
      },
    }),
  );
}

function newEventId(): string {
  return `evt_${suffix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function post(body: Buffer, headers: Record<string, string | undefined>) {
  let req = testApp.http().post(PATH).set('content-type', 'application/json');
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) req = req.set(name, value);
  }
  // A string keeps superagent from re-serialising the bytes; every fixture body is ASCII.
  return req.send(body.toString('utf8'));
}

function signed(body: Buffer, eventId: string | undefined = newEventId()) {
  return post(body, { 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId });
}

async function makeUser(label: string): Promise<string> {
  const result = await database.query<{ id: string }>(
    `insert into users (email_normalized, email_display, status) values ($1, $1, 'active') returning id`,
    [`p8-wh-${label}-${suffix}@example.test`],
  );
  return result.rows[0]!.id;
}

async function fixture(): Promise<Fixture> {
  const tenantId = randomUUID();
  const checkoutId = randomUUID();
  const subscriptionId = randomUUID();
  const providerSubscriptionId = `sub_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
  await runScoped(database, { userId: staffUserId, tenantId: null }, async (tx) => {
    await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
      tenantId,
      'Webhook tenant',
      `p8-wh-${tenantId.slice(0, 8)}`,
    ]);
  });
  await runScoped(database, { userId: customerUserId, tenantId }, async (tx) => {
    await tx.query(
      `insert into billing_checkout_attempts (id, tenant_id, idempotency_key, price_id, state)
       values ($1, $2, $3, $4, 'created')`,
      [checkoutId, tenantId, `key-${checkoutId}`, priceId],
    );
    await tx.query(
      `insert into billing_subscriptions
         (id, tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id)
       values ($1, $2, $3, $4, $5, $6)`,
      [subscriptionId, tenantId, priceId, versionId, checkoutId, providerSubscriptionId],
    );
  });
  return { tenantId, subscriptionId, providerSubscriptionId, checkoutId };
}

async function subscriptionStatus(f: Fixture): Promise<string> {
  return runScoped(database, { userId: customerUserId, tenantId: f.tenantId }, async (tx) => {
    const r = await tx.query<{ status: string }>(
      `select status from billing_subscriptions where id = $1`,
      [f.subscriptionId],
    );
    return r.rows[0]!.status;
  });
}

async function ledger(eventId: string): Promise<Array<{ state: string; event_type: string }>> {
  return runScoped(database, { userId: staffUserId, tenantId: null }, async (tx) => {
    const r = await tx.query<{ state: string; event_type: string }>(
      `select state, event_type from billing_webhook_events
        where provider = 'razorpay' and provider_event_id = $1`,
      [eventId],
    );
    return r.rows;
  });
}

/** Total ledger rows plus every subscription status, to prove a rejected request wrote nothing. */
async function snapshot(): Promise<{ events: number; statuses: string }> {
  return runScoped(database, { userId: staffUserId, tenantId: null }, async (tx) => {
    const e = await tx.query<{ n: string }>(
      `select count(*)::text as n from billing_webhook_events`,
    );
    const s = await tx.query<{ v: string }>(
      `select coalesce(string_agg(id::text || status, ',' order by id), '') as v from billing_subscriptions`,
    );
    return { events: Number(e.rows[0]!.n), statuses: s.rows[0]!.v };
  });
}

/** Clears the invalid-signature budget for the loopback addresses the test client can present. */
async function resetInvalidBudget(): Promise<void> {
  for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) {
    await rateLimit.reset(rateLimit.sensitiveBucket('billing-webhook-invalid', 'razorpay', ip));
  }
}

describe('billing webhook ingestion (fixture-signed, not provider proof)', () => {
  beforeAll(async () => {
    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) throw new Error('MIGRATION_DATABASE_URL is required');
    testApp = await startTestApplication(
      {
        NODE_ENV: 'test',
        RAZORPAY_KEY_ID: 'rzp_test_fixture00001',
        RAZORPAY_KEY_SECRET: KEY_SECRET,
        RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
      },
      { extraModules: [BillingWebhooksModule] },
    );
    database = testApp.app.get(DatabaseService);
    subscriptions = testApp.app.get(SubscriptionService);
    rateLimit = testApp.app.get(RateLimitService);
    catalog = new PlanCatalogService(database, testApp.app.get(AuditService));
    staffUserId = await makeUser('staff');
    customerUserId = await makeUser('customer');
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
    const plan = await catalog.createDraft(staff, {
      slug: `p8-wh-${suffix}`,
      name: 'Webhook plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 3 },
    });
    planId = plan.id;
    versionId = plan.versions[0]!.id;
    priceId = plan.versions[0]!.prices[0]!.id;
    await catalog.publish(staff, planId, versionId);
    await resetInvalidBudget();
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await resetInvalidBudget();
      if (planId !== '') await catalog.archive(staff, planId);
    } catch {
      // already archived
    }
    await testApp?.close();
  });

  it('accepts a validly signed event and activates the subscription', async () => {
    const f = await fixture();
    const eventId = newEventId();
    const res = await signed(eventBody(f), eventId);
    expect(res.status).toBe(200);
    expect(await subscriptionStatus(f)).toBe('active');
    expect((await ledger(eventId))[0]?.state).toBe('processed');
  });

  it('rejects an invalid or missing signature and leaves row counts unchanged', async () => {
    const f = await fixture();
    const before = await snapshot();
    const body = eventBody(f);
    const wrong = await post(body, {
      'x-razorpay-signature': sign(body, 'not-the-secret-not-the-secret'),
      'x-razorpay-event-id': newEventId(),
    });
    const missing = await post(body, { 'x-razorpay-event-id': newEventId() });
    // 429 only if an earlier run left the source's budget spent; both refuse and write nothing.
    expect([400, 429]).toContain(wrong.status);
    expect([400, 429]).toContain(missing.status);
    expect(await snapshot()).toEqual(before);
    expect(await subscriptionStatus(f)).toBe('pending');
  });

  it('rejects a body modified after signing', async () => {
    const f = await fixture();
    const original = eventBody(f);
    const tampered = Buffer.from(original.toString('utf8').replace('"active"', '"cancelled"'));
    const before = await snapshot();
    const res = await post(tampered, {
      'x-razorpay-signature': sign(original),
      'x-razorpay-event-id': newEventId(),
    });
    expect([400, 429]).toContain(res.status);
    expect(await snapshot()).toEqual(before);
  });

  it('processes a duplicate delivery once', async () => {
    const f = await fixture();
    const eventId = newEventId();
    const spy = vi.spyOn(subscriptions, 'applyVerifiedProviderEvent');
    const first = await signed(eventBody(f), eventId);
    const second = await signed(eventBody(f), eventId);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await ledger(eventId)).toHaveLength(1);
  });

  it('rejects a validly signed request without an event id and stores nothing', async () => {
    const f = await fixture();
    const before = await snapshot();
    const body = eventBody(f);
    const res = await post(body, { 'x-razorpay-signature': sign(body) });
    expect(res.status).toBe(400);
    expect(await snapshot()).toEqual(before);
  });

  it('answers 413 for a body over 262144 bytes and stores nothing', async () => {
    const before = await snapshot();
    const big = Buffer.alloc(262_145, 0x61);
    const res = await post(big, {
      'x-razorpay-signature': sign(big),
      'x-razorpay-event-id': newEventId(),
    });
    expect(res.status).toBe(413);
    expect(await snapshot()).toEqual(before);
  });

  it('answers 400 for a verified but malformed body, quarantining only with an event id', async () => {
    const junk = Buffer.from('this is not json');
    const eventId = newEventId();
    const withId = await signed(junk, eventId);
    expect(withId.status).toBe(400);
    expect((await ledger(eventId))[0]?.state).toBe('quarantined');

    const before = await snapshot();
    const withoutId = await post(junk, { 'x-razorpay-signature': sign(junk) });
    expect(withoutId.status).toBe(400);
    expect(await snapshot()).toEqual(before);
  });

  it('marks the event failed and returns 500, then succeeds on the provider retry', async () => {
    const f = await fixture();
    const eventId = newEventId();
    vi.spyOn(subscriptions, 'applyVerifiedProviderEvent').mockRejectedValueOnce(
      new Error('injected processing failure'),
    );
    const failed = await signed(eventBody(f), eventId);
    expect(failed.status).toBe(500);
    expect((await ledger(eventId))[0]?.state).toBe('failed');
    expect(await subscriptionStatus(f)).toBe('pending');

    const retry = await signed(eventBody(f), eventId);
    expect(retry.status).toBe(200);
    expect((await ledger(eventId))[0]?.state).toBe('processed');
    expect(await subscriptionStatus(f)).toBe('active');
  });

  it('quarantines an event for an unknown subscription and answers 200', async () => {
    const eventId = newEventId();
    const body = eventBody({
      providerSubscriptionId: `sub_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
      checkoutId: randomUUID(),
    });
    const res = await signed(body, eventId);
    expect(res.status).toBe(200);
    expect((await ledger(eventId))[0]?.state).toBe('quarantined');
  });

  it('limits repeated invalid signatures per source but never a valid one', async () => {
    await resetInvalidBudget();
    const body = eventBody({
      providerSubscriptionId: 'sub_ratelimit0000',
      checkoutId: randomUUID(),
    });
    const statuses: number[] = [];
    for (let i = 0; i < 60 && !statuses.includes(429); i += 1) {
      const res = await post(body, {
        'x-razorpay-signature': 'a'.repeat(64),
        'x-razorpay-event-id': newEventId(),
      });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
    // The source is now limited for invalid requests; a validly signed one still gets through.
    const valid = await signed(body);
    expect(valid.status).toBe(200);
    await resetInvalidBudget();
  });

  it('logs no secret, signature or payload content', async () => {
    const f = await fixture();
    const body = eventBody(f);
    const signature = sign(body);
    await post(body, { 'x-razorpay-signature': signature, 'x-razorpay-event-id': newEventId() });
    await post(body, {
      'x-razorpay-signature': 'b'.repeat(64),
      'x-razorpay-event-id': newEventId(),
    });
    const text = testApp.logs.text();
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).not.toContain(KEY_SECRET);
    expect(text).not.toContain(signature);
    expect(text).not.toContain('b'.repeat(64));
    expect(text).not.toContain(f.providerSubscriptionId);
    expect(text).not.toContain(f.checkoutId);
  });
});
