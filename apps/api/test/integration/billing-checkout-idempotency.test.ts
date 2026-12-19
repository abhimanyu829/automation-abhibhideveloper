/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import * as fc from 'fast-check';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { CheckoutInProgressError, CheckoutService } from '../../src/billing/checkout';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
  type PublishedPrice,
} from '../../src/billing/provider/payment-provider';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';
/**
 * Property 7 against the real database with a fake PaymentProvider (same harness as
 * billing-checkout.test.ts). The fake delays createCheckout briefly so concurrent callers overlap.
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
  checkoutCalls = 0;
  ensureProviderPlan(price: PublishedPrice): Promise<{ providerPlanId: string }> {
    return Promise.resolve({ providerPlanId: `plan_${price.priceId.slice(0, 8)}` });
  }
  async createCheckout(input: {
    providerPlanId: string;
    checkoutId: string;
    interval: 'monthly' | 'annual';
  }): Promise<{ providerSubscriptionId: string; hostedUrl: string }> {
    this.checkoutCalls += 1;
    await new Promise((done) => setTimeout(done, 25));
    return {
      providerSubscriptionId: `sub_${randomUUID().replace(/-/gu, '').slice(0, 14)}`,
      hostedUrl: `https://pay.example.test/${input.checkoutId}`,
    };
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
let priceId: string;
const createdPlanIds: string[] = [];
const suffix = String(Date.now()).slice(-9);
let counter = 0;
async function makeUser(label: string): Promise<string> {
  const client = await database.connect();
  try {
    const result = await client.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status)
       values ($1, $1, 'active') returning id`,
      [`p7-idem-${label}-${suffix}@example.test`],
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
      `Idem ${counter}`,
      `p7-idem-${suffix}-${counter}`,
    ]);
  });
  return id;
}
/** Valid idempotency key: /^[A-Za-z0-9._:-]{8,128}$/ made unique per run by a uuid suffix. */
const keyArb = fc
  .stringMatching(/^[A-Za-z0-9._:-]{8,40}$/u)
  .map((base) => `${base}-${randomUUID()}`);
type Outcome = { ok: true; checkoutId: string } | { ok: false; error: unknown };
async function attempt(tenantId: string, idempotencyKey: string): Promise<Outcome> {
  try {
    const response = await checkout.start(tenantId, userId, priceId, idempotencyKey);
    return { ok: true, checkoutId: response.checkoutId };
  } catch (error) {
    return { ok: false, error };
  }
}
describe('checkout idempotency (billing)', () => {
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
    counter += 1;
    const plan = await catalog.createDraft(staff, {
      slug: `p7-idem-${suffix}-${counter}`,
      name: 'Idempotency plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 3 },
    });
    createdPlanIds.push(plan.id);
    const published = await catalog.publish(staff, plan.id, plan.versions[0]!.id);
    priceId = published.versions[0]!.prices[0]!.id;
  }, 120_000);
  afterAll(async () => {
    for (const planId of createdPlanIds) {
      try {
        await catalog.archive(staff, planId);
      } catch {
        // already archived
      }
    }
    await testApp?.close();
  }, 120_000);
  /**
   * **Property 7: Checkout idempotency**
   * **Validates: Requirements 5.6**
   */
  it('Property 7: Checkout idempotency - repeated start() calls make at most one provider call', async () => {
    await fc.assert(
      fc.asyncProperty(
        keyArb,
        fc.integer({ min: 1, max: 6 }),
        fc.constantFrom<'sequential' | 'concurrent'>('sequential', 'concurrent'),
        async (idempotencyKey, n, mode) => {
          const tenantId = await makeTenant();
          const before = provider.checkoutCalls;
          let outcomes: Outcome[];
          if (mode === 'sequential') {
            outcomes = [];
            for (let i = 0; i < n; i += 1) outcomes.push(await attempt(tenantId, idempotencyKey));
          } else {
            outcomes = await Promise.all(
              Array.from({ length: n }, () => attempt(tenantId, idempotencyKey)),
            );
          }
          expect(provider.checkoutCalls - before).toBeLessThanOrEqual(1);
          for (const outcome of outcomes) {
            if (!outcome.ok) {
              // Only a concurrent loser may be refused, and only as checkout_in_progress.
              expect(mode).toBe('concurrent');
              expect(outcome.error).toBeInstanceOf(CheckoutInProgressError);
            }
          }
          const ids = new Set(outcomes.flatMap((o) => (o.ok ? [o.checkoutId] : [])));
          expect(ids.size).toBeLessThanOrEqual(1);
          if (mode === 'sequential') expect(ids.size).toBe(1);
        },
      ),
      { numRuns: 30 },
    );
  }, 180_000);
});
