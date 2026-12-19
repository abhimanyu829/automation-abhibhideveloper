/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as fc from 'fast-check';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { RateLimitService } from '../../src/auth/rate-limit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { BillingWebhooksModule } from '../../src/billing/webhooks/billing-webhooks.module';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Property 10 over real HTTP, the real raw-body parser and the real database. Bodies are
 * fixture-signed with the same HMAC the adapter verifies (see billing-webhooks.test.ts), so this
 * proves this service's idempotence, not that Razorpay's signatures verify.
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
const AMOUNT = '49900';

let testApp: TestApplication;
let database: DatabaseService;
let rateLimit: RateLimitService;
let catalog: PlanCatalogService;
let staff: PlatformContext;
let staffUserId = '';
let customerUserId = '';
let planId = '';
let versionId = '';
let priceId = '';

interface Fixture {
  tenantId: string;
  subscriptionId: string;
  providerSubscriptionId: string;
  checkoutId: string;
}

// Only event types that never need provider reconciliation when created_at strictly increases.
const EVENT_TYPES = [
  'subscription.authenticated',
  'subscription.activated',
  'subscription.charged',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
] as const;

interface GeneratedEvent {
  type: (typeof EVENT_TYPES)[number];
  withPayment: boolean;
  endDays: number;
}

const eventArb: fc.Arbitrary<GeneratedEvent> = fc.record({
  type: fc.constantFrom(...EVENT_TYPES),
  withPayment: fc.boolean(),
  endDays: fc.integer({ min: 1, max: 90 }),
});

const scenarioArb = fc.record({
  events: fc.array(eventArb, { minLength: 1, maxLength: 5 }),
  // repeats[i] lists redeliveries (as indices, reduced modulo i + 1) made right after event i.
  repeats: fc.array(fc.array(fc.nat({ max: 20 }), { maxLength: 3 }), {
    minLength: 5,
    maxLength: 5,
  }),
});

const sign = (body: Buffer): string =>
  createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');

function bodyFor(f: Fixture, tag: string, e: GeneratedEvent, index: number): Buffer {
  const createdAt = NOW + (index + 1) * 10;
  const payload: Record<string, unknown> = {
    subscription: {
      entity: {
        id: f.providerSubscriptionId,
        status: 'active',
        current_start: createdAt,
        current_end: createdAt + e.endDays * DAY,
        notes: { checkout_id: f.checkoutId },
      },
    },
  };
  if (e.withPayment) {
    payload.payment = {
      entity: {
        id: `pay_${tag}_${index}`,
        amount: Number(AMOUNT),
        currency: 'INR',
        status: 'captured',
        created_at: createdAt,
      },
    };
  }
  return Buffer.from(JSON.stringify({ event: e.type, created_at: createdAt, payload }));
}

function deliver(body: Buffer, eventId: string) {
  return testApp
    .http()
    .post(PATH)
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', sign(body))
    .set('x-razorpay-event-id', eventId)
    .send(body.toString('utf8'));
}

async function makeUser(label: string): Promise<string> {
  const result = await database.query<{ id: string }>(
    `insert into users (email_normalized, email_display, status) values ($1, $1, 'active') returning id`,
    [`p10-wh-${label}-${suffix}@example.test`],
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
      'Idempotence tenant',
      `p10-wh-${tenantId.slice(0, 8)}`,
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

interface Outcome {
  status: string;
  periodEnd: string | null;
  payments: string[];
}

async function outcome(f: Fixture, tag: string): Promise<Outcome> {
  return runScoped(database, { userId: customerUserId, tenantId: f.tenantId }, async (tx) => {
    const s = await tx.query<{ status: string; end_s: string | null }>(
      `select status, floor(extract(epoch from current_period_end))::bigint::text as end_s
         from billing_subscriptions where id = $1`,
      [f.subscriptionId],
    );
    const p = await tx.query<{ row: string }>(
      `select concat_ws('|', provider_payment_id, amount_minor::text, currency::text, status,
                        mismatch::text, extract(epoch from provider_created_at)::text) as row
         from billing_payments where subscription_id = $1`,
      [f.subscriptionId],
    );
    return {
      status: s.rows[0]!.status,
      periodEnd: s.rows[0]!.end_s,
      // Strip the per-subscription tag so the two runs are comparable.
      payments: p.rows.map((r) => r.row.replace(tag, 'T')).sort(),
    };
  });
}

async function resetInvalidBudget(): Promise<void> {
  for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) {
    await rateLimit.reset(rateLimit.sensitiveBucket('billing-webhook-invalid', 'razorpay', ip));
  }
}

describe('billing webhook idempotence (fixture-signed, not provider proof)', () => {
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
      slug: `p10-wh-${suffix}`,
      name: 'Idempotence plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: AMOUNT }],
      entitlements: { 'workspace.max_count': 3 },
    });
    planId = plan.id;
    versionId = plan.versions[0]!.id;
    priceId = plan.versions[0]!.prices[0]!.id;
    await catalog.publish(staff, planId, versionId);
    await resetInvalidBudget();
  }, 120_000);

  afterAll(async () => {
    try {
      await resetInvalidBudget();
      if (planId !== '') await catalog.archive(staff, planId);
    } catch {
      // already archived
    }
    await testApp?.close();
  });

  it('Property 10: Webhook delivery is idempotent', async () => {
    // **Property 10: Webhook delivery is idempotent**
    // **Validates: Requirements 7.8, 7.9, 8.11**
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ events, repeats }) => {
        await resetInvalidBudget();
        const run = randomUUID().replaceAll('-', '').slice(0, 10);
        const repeated = await fixture();
        const single = await fixture();
        const tagR = `r${run}`;
        const tagS = `s${run}`;
        const eventId = (tag: string, i: number): string => `evt_${suffix}_${tag}_${i}`;

        // Repeated path: every event delivered in order, each followed by redeliveries of any
        // already-delivered event (including older ones, after newer ones have been applied).
        for (let i = 0; i < events.length; i += 1) {
          const body = bodyFor(repeated, tagR, events[i]!, i);
          const first = await deliver(body, eventId(tagR, i));
          expect(first.status).toBe(200);
          for (const r of repeats[i] ?? []) {
            const j = r % (i + 1);
            const again = await deliver(bodyFor(repeated, tagR, events[j]!, j), eventId(tagR, j));
            expect(again.status).toBe(200);
          }
        }

        // Reference path: each distinct event id exactly once.
        for (let i = 0; i < events.length; i += 1) {
          const res = await deliver(bodyFor(single, tagS, events[i]!, i), eventId(tagS, i));
          expect(res.status).toBe(200);
        }

        const a = await outcome(repeated, tagR);
        const b = await outcome(single, tagS);
        expect(a).toEqual(b);
      }),
      { numRuns: 25 },
    );
  }, 600_000);
});
