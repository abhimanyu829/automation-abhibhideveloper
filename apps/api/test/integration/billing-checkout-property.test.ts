/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { checkoutRequestSchema } from '@saas/contracts';
import * as fc from 'fast-check';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext, TenantContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { CheckoutController, CheckoutService } from '../../src/billing/checkout';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
  type PublishedPrice,
} from '../../src/billing/provider/payment-provider';
import { ZodValidationPipe } from '../../src/common/pipes/zod-validation.pipe';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Property 6 against the real database with a fake PaymentProvider injected through the DI token.
 *
 * HTTP is not practical here: `BillingCheckoutModule` is not imported by `AppModule`, the test
 * app cannot override `PAYMENT_PROVIDER`, and the route needs a signed-in session plus CSRF. The
 * test therefore drives the real `CheckoutController.start` with the same `ZodValidationPipe` and
 * schema the route declares, and the real `CheckoutService`.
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
  readonly status = 'configured' as const;
  checkoutCalls = 0;
  planCalls = 0;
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
let controller: CheckoutController;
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
      [`p8-checkout-prop-${label}-${suffix}@example.test`],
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
      `Checkout prop ${counter}`,
      `p8-checkout-prop-${suffix}-${counter}`,
    ]);
  });
  return id;
}

async function publishedPrice(
  interval: 'monthly' | 'annual',
  amountMinor: number,
): Promise<{ priceId: string }> {
  counter += 1;
  const plan = await catalog.createDraft(staff, {
    slug: `p8-checkout-prop-${suffix}-${counter}`,
    name: 'Checkout property plan',
    prices: [{ interval, currency: 'INR', amountMinor: String(amountMinor) }],
    entitlements: { 'workspace.max_count': 3 },
  });
  createdPlanIds.push(plan.id);
  const published = await catalog.publish(staff, plan.id, plan.versions[0]!.id);
  return { priceId: published.versions[0]!.prices[0]!.id };
}

async function subscriptionRows(
  tenantId: string,
): Promise<Array<{ price_id: string; tenant_id: string }>> {
  return runScoped(database, { userId, tenantId }, async (tx) => {
    const result = await tx.query<{ price_id: string; tenant_id: string }>(
      `select price_id, tenant_id from billing_subscriptions where tenant_id = $1`,
      [tenantId],
    );
    return result.rows;
  });
}

const extraKeys = ['amount', 'currency', 'planVersionId', 'tenantId', 'priceVersion'] as const;
const extraValue = fc.oneof(
  fc.integer(),
  fc.string(),
  fc.uuid(),
  fc.constantFrom('USD', 'EUR', 'INR'),
  fc.boolean(),
  fc.constant(null),
);
const extrasArb = fc
  .subarray([...extraKeys], { minLength: 1 })
  .chain((keys) =>
    fc
      .tuple(...keys.map(() => extraValue))
      .map((values) => Object.fromEntries(keys.map((k, i) => [k, values[i]]))),
  );

describe('Property 6: checkout (billing)', () => {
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
    // Guards are bypassed on purpose: this property is about the body and the derived tenant.
    controller = new CheckoutController(moduleRef.get(CheckoutService));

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
        // best-effort cleanup
      }
    }
    await testApp?.close();
  }, 120_000);

  it('**Property 6: Checkout uses only stored price data** **Validates: Requirements 4.5, 5.2, 5.3**', async () => {
    const pipe = new ZodValidationPipe(checkoutRequestSchema);
    await fc.assert(
      fc.asyncProperty(
        extrasArb,
        fc.constantFrom<'monthly' | 'annual'>('monthly', 'annual'),
        fc.integer({ min: 100, max: 5_000_000 }),
        async (extras, interval, amountMinor) => {
          const tenantId = await makeTenant();
          const { priceId } = await publishedPrice(interval, amountMinor);
          const idempotencyKey = `idem-${randomUUID()}`;
          const base = { priceId, idempotencyKey };

          // The strict schema rejects every body carrying client-supplied pricing/tenant fields.
          expect(checkoutRequestSchema.safeParse({ ...base, ...extras }).success).toBe(false);
          const callsBefore = provider.checkoutCalls;
          const plansBefore = provider.planCalls;
          expect(() => pipe.transform({ ...base, ...extras })).toThrow();
          expect(provider.checkoutCalls).toBe(callsBefore);
          expect(provider.planCalls).toBe(plansBefore);
          expect(await subscriptionRows(tenantId)).toHaveLength(0);

          // The accepted body yields a provider request built from stored data and the
          // membership-derived tenant, whatever the rejected body claimed.
          const context = { tenantId, userId } as unknown as TenantContext;
          const result = await controller.start(context, pipe.transform(base));
          expect(result.status).toBe('created');
          expect(provider.checkoutCalls).toBe(callsBefore + 1);
          expect(provider.lastPrice).toMatchObject({
            priceId,
            amountMinor: String(amountMinor),
            currency: 'INR',
            interval,
          });
          expect(provider.lastCheckout?.interval).toBe(interval);
          expect(provider.lastCheckout?.checkoutId).toBe(result.checkoutId);
          expect(await subscriptionRows(tenantId)).toEqual([
            { price_id: priceId, tenant_id: tenantId },
          ]);
          if (typeof extras['tenantId'] === 'string') {
            expect(extras['tenantId']).not.toBe(tenantId);
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 300_000);
});
