/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as fc from 'fast-check';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import type {
  MappedProviderEvent,
  PaymentProvider,
  ProviderSubscriptionSnapshot,
} from '../../src/billing/provider/payment-provider';
import { SAFE_METADATA_KEYS } from '../../src/billing/provider/webhook-mapper';
import { DatabaseService } from '../../src/database/database.service';
import { SubscriptionService } from '../../src/subscriptions/subscription.service';
import { SubscriptionsModule } from '../../src/subscriptions/subscriptions.module';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Property tests for payment recording in SubscriptionService.applyVerifiedProviderEvent, against the
 * real database as the runtime role. The payment provider is a local stand-in that is never called by
 * these flows. Billing tables have no delete policy, so every run uses a fresh tenant and the suite
 * archives the plan it makes.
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

class StubProvider implements PaymentProvider {
  status: 'configured' | 'not_configured' = 'configured';
  ensureProviderPlan(): Promise<{ providerPlanId: string }> {
    throw new Error('not used');
  }
  createCheckout(): Promise<{ providerSubscriptionId: string; hostedUrl: string }> {
    throw new Error('not used');
  }
  fetchSubscription(): Promise<ProviderSubscriptionSnapshot> {
    throw new Error('not used');
  }
  cancelSubscription(): Promise<ProviderSubscriptionSnapshot> {
    throw new Error('not used');
  }
  verifyWebhook(): { eventId: string } {
    throw new Error('not used');
  }
  mapWebhookEvent(): MappedProviderEvent {
    throw new Error('not used');
  }
}

const PRICE_AMOUNT = '49900';
const PRICE_CURRENCY = 'INR';
const NUM_RUNS = 30;

let testApp: TestApplication;
let database: DatabaseService;
let audit: AuditService;
let catalog: PlanCatalogService;
let service: SubscriptionService;
let staff: PlatformContext;
let staffUserId = '';
let customerUserId = '';
let planId = '';
let versionId = '';
let priceId = '';
const suffix = String(Date.now()).slice(-9);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

interface Fixture {
  tenantId: string;
  subscriptionId: string;
  providerSubscriptionId: string;
  checkoutId: string;
}

async function makeUser(label: string): Promise<string> {
  const client = await database.connect();
  try {
    const result = await client.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status) values ($1, $1, 'active') returning id`,
      [`p8-pay-${label}-${suffix}@example.test`],
    );
    return result.rows[0]!.id;
  } finally {
    client.release();
  }
}

/** A tenant with a `pending` subscription on the shared published price. */
async function fixture(): Promise<Fixture> {
  const tenantId = randomUUID();
  const checkoutId = randomUUID();
  const subscriptionId = randomUUID();
  const providerSubscriptionId = `sub_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
  await runScoped(database, { userId: staffUserId, tenantId: null }, async (tx) => {
    await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
      tenantId,
      'Payment properties',
      `p8-pay-${tenantId.slice(0, 8)}`,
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

let eventCounter = 0;
async function ledgerEvent(type: string): Promise<string> {
  eventCounter += 1;
  const result = await database.query<{ id: string }>(
    `select id from billing_record_webhook_event('razorpay', $1, $2, $3, now())`,
    [
      `evt_${suffix}_${eventCounter}_${randomUUID().slice(0, 8)}`,
      type,
      createHash('sha256').update(`${type}${eventCounter}`).digest('hex'),
    ],
  );
  return result.rows[0]!.id;
}

function event(f: Fixture, over: Partial<MappedProviderEvent>): MappedProviderEvent {
  return {
    eventId: 'ignored',
    type: 'subscription.activated',
    createdAtEpochS: NOW,
    providerSubscriptionId: f.providerSubscriptionId,
    notesCheckoutId: f.checkoutId,
    providerStatus: 'active',
    currentStartEpochS: NOW,
    currentEndEpochS: NOW + 30 * DAY,
    payment: null,
    ...over,
  };
}

function payment(
  id: string,
  over: Record<string, unknown> = {},
): NonNullable<MappedProviderEvent['payment']> {
  return {
    id,
    invoiceId: null,
    amountMinor: PRICE_AMOUNT,
    currency: PRICE_CURRENCY,
    status: 'captured',
    createdAtEpochS: NOW,
    receiptUrl: null,
    ...over,
  };
}

async function apply(f: Fixture, over: Partial<MappedProviderEvent>): Promise<void> {
  const ledgerId = await ledgerEvent(over.type ?? 'subscription.activated');
  await service.applyVerifiedProviderEvent(event(f, over), ledgerId);
}

/** Creates a fixture and activates it so charged events are applied. */
async function activeFixture(): Promise<Fixture> {
  const f = await fixture();
  await apply(f, {});
  return f;
}

let chargeClock = 0;
async function charge(
  f: Fixture,
  pay: NonNullable<MappedProviderEvent['payment']>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  chargeClock += 1;
  await apply(f, {
    type: 'subscription.charged',
    createdAtEpochS: NOW + chargeClock,
    payment: pay,
    ...extra,
  });
}

interface PaymentRow {
  id: string;
  mismatch: boolean;
  safe_metadata: Record<string, unknown>;
}
async function paymentRows(f: Fixture): Promise<PaymentRow[]> {
  return runScoped(database, { userId: customerUserId, tenantId: f.tenantId }, async (tx) => {
    const r = await tx.query<PaymentRow>(
      `select provider_payment_id as id, mismatch, safe_metadata
         from billing_payments where tenant_id = $1 order by provider_payment_id`,
      [f.tenantId],
    );
    return r.rows;
  });
}

describe('billing payment recording (properties)', () => {
  beforeAll(async () => {
    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) throw new Error('MIGRATION_DATABASE_URL is required');
    testApp = await startTestApplication(
      { NODE_ENV: 'test' },
      { extraModules: [SubscriptionsModule] },
    );
    database = testApp.app.get(DatabaseService);
    audit = testApp.app.get(AuditService);
    catalog = new PlanCatalogService(database, audit);
    service = new SubscriptionService(database, audit, new StubProvider());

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
      slug: `p8-pay-${suffix}`,
      name: 'Payment properties plan',
      prices: [{ interval: 'monthly', currency: PRICE_CURRENCY, amountMinor: PRICE_AMOUNT }],
      entitlements: { 'workspace.max_count': 3, 'ai.enabled': true },
    });
    planId = plan.id;
    versionId = plan.versions[0]!.id;
    priceId = plan.versions[0]!.prices[0]!.id;
    await catalog.publish(staff, planId, versionId);
  }, 120_000);

  afterAll(async () => {
    try {
      if (planId !== '') await catalog.archive(staff, planId);
    } catch {
      // already archived
    }
    await testApp?.close();
  }, 120_000);

  it('Property 13: One payment record per provider payment', async () => {
    // **Property 13: One payment record per provider payment**
    // **Validates: Requirements 10.1**
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }),
        async (picks) => {
          const f = await activeFixture();
          const runId = randomUUID().slice(0, 8);
          for (const pick of picks) await charge(f, payment(`pay_${runId}_${pick}`));
          const rows = await paymentRows(f);
          const distinct = new Set(picks.map((p) => `pay_${runId}_${p}`));
          return (
            rows.length === distinct.size &&
            new Set(rows.map((r) => r.id)).size === rows.length &&
            [...distinct].every((id) => rows.some((r) => r.id === id))
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 300_000);

  it('Property 14: Amount mismatch detection', async () => {
    // **Property 14: Amount mismatch detection**
    // **Validates: Requirements 10.3**
    const amount = fc.oneof(
      fc.constant(PRICE_AMOUNT),
      fc.bigInt({ min: 0n, max: 10_000_000n }).map((n) => n.toString()),
    );
    const currency = fc.oneof(fc.constant(PRICE_CURRENCY), fc.constantFrom('USD', 'EUR', 'GBP'));
    await fc.assert(
      fc.asyncProperty(amount, currency, async (amountMinor, cur) => {
        const f = await activeFixture();
        const id = `pay_${randomUUID().slice(0, 12)}`;
        await charge(f, payment(id, { amountMinor, currency: cur }));
        const rows = await paymentRows(f);
        const expected = amountMinor !== PRICE_AMOUNT || cur !== PRICE_CURRENCY;
        return rows.length === 1 && rows[0]!.mismatch === expected;
      }),
      { numRuns: NUM_RUNS },
    );
  }, 300_000);

  it('Property 15: Stored metadata is allow-listed', async () => {
    // **Property 15: Stored metadata is allow-listed**
    // **Validates: Requirements 10.4**
    const digits = fc.stringMatching(/^[0-9]{12,19}$/u);
    const sensitiveFields = fc.record({
      card: fc.record({ number: digits.map((d) => `CARD${d}`), cvv: digits.map((d) => `CVV${d}`) }),
      card_number: digits.map((d) => `CARDNUM${d}`),
      last4: digits.map((d) => `LAST${d}`),
      vpa: digits.map((d) => `vpa${d}@bank`),
      bank_account: digits.map((d) => `ACCT${d}`),
      ifsc: digits.map((d) => `IFSC${d}`),
      bank: digits.map((d) => `BANK${d}`),
      contact: digits.map((d) => `+91${d}`),
    });
    await fc.assert(
      fc.asyncProperty(
        sensitiveFields,
        sensitiveFields,
        fc.boolean(),
        async (onPayment, onEvent, withInvoice) => {
          const f = await activeFixture();
          const id = `pay_${randomUUID().slice(0, 12)}`;
          await charge(
            f,
            payment(id, { ...onPayment, invoiceId: withInvoice ? `inv_${id}` : null }),
            onEvent,
          );
          const rows = await paymentRows(f);
          if (rows.length !== 1) return false;
          const meta = rows[0]!.safe_metadata;
          const allowed = new Set<string>(SAFE_METADATA_KEYS);
          const keysOk = Object.keys(meta).every((k) => allowed.has(k));
          const serialized = JSON.stringify(meta);
          const leaked = [onPayment, onEvent]
            .flatMap((o) => [
              o.card.number,
              o.card.cvv,
              o.card_number,
              o.last4,
              o.vpa,
              o.bank_account,
              o.ifsc,
              o.bank,
              o.contact,
            ])
            .some((v) => serialized.includes(v));
          return keysOk && !leaked;
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 300_000);
});
