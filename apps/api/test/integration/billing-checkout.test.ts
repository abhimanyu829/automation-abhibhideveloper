/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import {
  CheckoutService,
  IdempotencyKeyReusedError,
  PriceNotPurchasableError,
  SubscriptionExistsError,
} from '../../src/billing/checkout';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
  type PublishedPrice,
} from '../../src/billing/provider/payment-provider';
import { ProviderError } from '../../src/billing/provider/provider.errors';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Checkout against the real database with a fake PaymentProvider injected through the DI token.
 * Covers success, duplicate key (one provider call), failure then retry, an archived price and a
 * live-subscription conflict. Fixture test: it does not prove anything about Razorpay itself.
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

class FakeProvider implements PaymentProvider {
  status: 'configured' | 'not_configured' = 'configured';
  planCalls = 0;
  checkoutCalls = 0;
  failNext: ProviderError | null = null;
  lastPrice: PublishedPrice | null = null;
  lastCheckout: { providerPlanId: string; checkoutId: string; interval: string } | null = null;

  ensureProviderPlan(price: PublishedPrice): Promise<{ providerPlanId: string }> {
    this.planCalls += 1;
    this.lastPrice = price;
    return Promise.resolve({ providerPlanId: `plan_${price.priceId.slice(0, 8)}` });
  }
  createCheckout(input: {
    providerPlanId: string;
    checkoutId: string;
    interval: 'monthly' | 'annual';
  }): Promise<{ providerSubscriptionId: string; hostedUrl: string }> {
    this.checkoutCalls += 1;
    this.lastCheckout = input;
    if (this.failNext !== null) {
      const error = this.failNext;
      this.failNext = null;
      return Promise.reject(error);
    }
    return Promise.resolve({
      providerSubscriptionId: `sub_${randomUUID().replace(/-/gu, '').slice(0, 14)}`,
      hostedUrl: `https://pay.example.test/${input.checkoutId}`,
    });
  }
  fetchSubscription(): never {
    throw new Error('not used');
  }
  cancelSubscription(): never {
    throw new Error('not used');
  }
  verifyWebhook(): never {
    throw new Error('not used');
  }
  mapWebhookEvent(): never {
    throw new Error('not used');
  }
}

let testApp: TestApplication;
let database: DatabaseService;
let catalog: PlanCatalogService;
let checkout: CheckoutService;
let provider: FakeProvider;
let staff: PlatformContext;
let userId: string;
const createdPlanIds: string[] = [];
const suffix = String(Date.now()).slice(-9);
let counter = 0;

async function makeUser(label: string): Promise<string> {
  const client = await database.connect();
  try {
    const result = await client.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status)
       values ($1, $1, 'active') returning id`,
      [`p8-checkout-${label}-${suffix}@example.test`],
    );
    return result.rows[0]!.id;
  } finally {
    client.release();
  }
}

async function makeTenant(): Promise<string> {
  const id = randomUUID();
  counter += 1;
  await runScoped(database, { userId, tenantId: id }, async (tx) => {
    await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
      id,
      `Checkout ${counter}`,
      `p8-checkout-${suffix}-${counter}`,
    ]);
  });
  return id;
}

async function publishedPrice(): Promise<{ planId: string; priceId: string }> {
  counter += 1;
  const plan = await catalog.createDraft(staff, {
    slug: `p8-checkout-${suffix}-${counter}`,
    name: 'Checkout plan',
    prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
    entitlements: { 'workspace.max_count': 3 },
  });
  createdPlanIds.push(plan.id);
  const published = await catalog.publish(staff, plan.id, plan.versions[0]!.id);
  return { planId: plan.id, priceId: published.versions[0]!.prices[0]!.id };
}

const key = (): string => `idem-${randomUUID()}`;

async function attemptRow(
  tenantId: string,
  idempotencyKey: string,
): Promise<{
  state: string;
  failure_code: string | null;
  provider_subscription_id: string | null;
}> {
  return runScoped(database, { userId, tenantId }, async (tx) => {
    const result = await tx.query<{
      state: string;
      failure_code: string | null;
      provider_subscription_id: string | null;
    }>(
      `select state, failure_code, provider_subscription_id
         from billing_checkout_attempts where tenant_id = $1 and idempotency_key = $2`,
      [tenantId, idempotencyKey],
    );
    return result.rows[0]!;
  });
}

async function subscriptions(
  tenantId: string,
): Promise<Array<{ status: string; price_id: string }>> {
  return runScoped(database, { userId, tenantId }, async (tx) => {
    const result = await tx.query<{ status: string; price_id: string }>(
      `select status, price_id from billing_subscriptions where tenant_id = $1`,
      [tenantId],
    );
    return result.rows;
  });
}

async function auditOutcomes(tenantId: string): Promise<string[]> {
  return runScoped(database, { userId, tenantId }, async (tx) => {
    const result = await tx.query<{ outcome: string; reason: string | null }>(
      `select outcome, metadata->>'reason' as reason from audit_events
        where tenant_id = $1 and action = 'billing.checkout.started' order by occurred_at, id`,
      [tenantId],
    );
    return result.rows.map((row) => `${row.outcome}:${row.reason ?? ''}`);
  });
}

describe('checkout (billing)', () => {
  beforeAll(async () => {
    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) {
      throw new Error('MIGRATION_DATABASE_URL is required to provision the staff fixture');
    }
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    provider = new FakeProvider();
    const moduleRef = await Test.createTestingModule({
      providers: [
        { provide: DatabaseService, useValue: database },
        { provide: AuditService, useValue: testApp.app.get(AuditService) },
        { provide: PAYMENT_PROVIDER, useValue: provider },
        PlanCatalogService,
        CheckoutService,
      ],
    }).compile();
    catalog = moduleRef.get(PlanCatalogService);
    checkout = moduleRef.get(CheckoutService);

    const staffUserId = await makeUser('staff');
    userId = await makeUser('customer');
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
  }, 120_000);

  afterAll(async () => {
    for (const planId of createdPlanIds) {
      try {
        await catalog.archive(staff, planId);
      } catch {
        // already archived by the test
      }
    }
    await testApp?.close();
  }, 120_000);

  it('creates a hosted checkout and a pending subscription from the stored price', async () => {
    const tenantId = await makeTenant();
    const { priceId } = await publishedPrice();
    const idempotencyKey = key();
    const before = provider.checkoutCalls;

    const result = await checkout.start(tenantId, userId, priceId, idempotencyKey);

    expect(result.status).toBe('created');
    expect(result.hostedUrl).toBe(`https://pay.example.test/${result.checkoutId}`);
    expect(provider.checkoutCalls).toBe(before + 1);
    expect(provider.lastPrice).toMatchObject({
      priceId,
      amountMinor: '49900',
      currency: 'INR',
      interval: 'monthly',
    });
    expect(provider.lastCheckout?.checkoutId).toBe(result.checkoutId);
    expect((await attemptRow(tenantId, idempotencyKey)).state).toBe('created');
    expect(await subscriptions(tenantId)).toEqual([{ status: 'pending', price_id: priceId }]);
    expect(await auditOutcomes(tenantId)).toEqual(['success:']);
  });

  it('returns the stored checkout for a duplicate key with one provider call', async () => {
    const tenantId = await makeTenant();
    const { priceId } = await publishedPrice();
    const idempotencyKey = key();
    const before = provider.checkoutCalls;

    const first = await checkout.start(tenantId, userId, priceId, idempotencyKey);
    const second = await checkout.start(tenantId, userId, priceId, idempotencyKey);

    expect(second).toEqual(first);
    expect(provider.checkoutCalls).toBe(before + 1);
    expect(await subscriptions(tenantId)).toHaveLength(1);

    const other = await publishedPrice();
    await expect(
      checkout.start(tenantId, userId, other.priceId, idempotencyKey),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it('marks a provider failure failed with a sanitized error, then retries with the same key', async () => {
    const tenantId = await makeTenant();
    const { priceId } = await publishedPrice();
    const idempotencyKey = key();
    provider.failNext = new ProviderError('unavailable', 503);

    const failure = await checkout
      .start(tenantId, userId, priceId, idempotencyKey)
      .catch((e: unknown) => e);
    expect(failure).toMatchObject({ status: 502 });
    expect(JSON.stringify((failure as { getResponse(): unknown }).getResponse())).toBe(
      JSON.stringify({
        code: 'BILLING_PROVIDER_UNAVAILABLE',
        message: 'The payment provider is unavailable',
      }),
    );
    expect(await attemptRow(tenantId, idempotencyKey)).toMatchObject({
      state: 'failed',
      failure_code: 'unavailable',
      provider_subscription_id: null,
    });
    expect(await subscriptions(tenantId)).toHaveLength(0);

    const retry = await checkout.start(tenantId, userId, priceId, idempotencyKey);
    expect(retry.status).toBe('created');
    expect(await attemptRow(tenantId, idempotencyKey)).toMatchObject({
      state: 'created',
      failure_code: null,
    });
    expect(await subscriptions(tenantId)).toHaveLength(1);
  });

  it('refuses an archived price with PRICE_NOT_PURCHASABLE and an audited denial', async () => {
    const tenantId = await makeTenant();
    const { planId, priceId } = await publishedPrice();
    await catalog.archive(staff, planId);
    const before = provider.checkoutCalls;

    await expect(checkout.start(tenantId, userId, priceId, key())).rejects.toBeInstanceOf(
      PriceNotPurchasableError,
    );
    expect(provider.checkoutCalls).toBe(before);
    expect(await subscriptions(tenantId)).toHaveLength(0);
    expect(await auditOutcomes(tenantId)).toEqual(['denied:price_not_purchasable']);
  });

  it('refuses a second checkout while a live subscription exists', async () => {
    const tenantId = await makeTenant();
    const { priceId } = await publishedPrice();
    await checkout.start(tenantId, userId, priceId, key());
    const before = provider.checkoutCalls;

    await expect(checkout.start(tenantId, userId, priceId, key())).rejects.toBeInstanceOf(
      SubscriptionExistsError,
    );
    expect(provider.checkoutCalls).toBe(before);
    expect(await subscriptions(tenantId)).toHaveLength(1);
    expect(await auditOutcomes(tenantId)).toEqual(['success:', 'denied:subscription_exists']);
  });

  it('answers 503 when the provider is not configured and stores nothing', async () => {
    const tenantId = await makeTenant();
    const { priceId } = await publishedPrice();
    provider.status = 'not_configured';
    try {
      await expect(checkout.start(tenantId, userId, priceId, key())).rejects.toMatchObject({
        status: 503,
      });
    } finally {
      provider.status = 'configured';
    }
    expect(await subscriptions(tenantId)).toHaveLength(0);
  });
});
