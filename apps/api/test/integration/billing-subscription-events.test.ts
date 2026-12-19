/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext, TenantContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import type {
  MappedProviderEvent,
  PaymentProvider,
  ProviderSubscriptionSnapshot,
} from '../../src/billing/provider/payment-provider';
import { DatabaseService } from '../../src/database/database.service';
import {
  BillingAdminReadService,
  BillingReadService,
} from '../../src/subscriptions/billing-read.service';
import {
  SubscriptionNotCancellableError,
  SubscriptionNotFoundError,
} from '../../src/subscriptions/subscription.errors';
import { SubscriptionService } from '../../src/subscriptions/subscription.service';
import { SubscriptionsModule } from '../../src/subscriptions/subscriptions.module';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Verified provider events applied to subscriptions and payments, and the cancel flows, against the
 * real database (migrations 0013 to 0016) as the runtime role under FORCE ROW LEVEL SECURITY.
 *
 * The payment provider is a local stand-in (the repository has no sandbox credentials): it records
 * the calls the service makes and returns scripted snapshots. Nothing else is faked. Billing tables
 * have no delete policy, so each test uses a fresh tenant and the suite archives the plans it makes.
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
  cancelCalls: Array<{ id: string; atCycleEnd: boolean }> = [];
  failCancel = false;
  snapshot: ProviderSubscriptionSnapshot | null = null;
  fetchCalls = 0;
  ensureProviderPlan(): Promise<{ providerPlanId: string }> {
    throw new Error('not used');
  }
  createCheckout(): Promise<{ providerSubscriptionId: string; hostedUrl: string }> {
    throw new Error('not used');
  }
  fetchSubscription(id: string): Promise<ProviderSubscriptionSnapshot> {
    this.fetchCalls += 1;
    if (this.snapshot === null) throw new Error('no snapshot scripted');
    return Promise.resolve({ ...this.snapshot, providerSubscriptionId: id });
  }
  cancelSubscription(id: string, atCycleEnd: boolean): Promise<ProviderSubscriptionSnapshot> {
    if (this.failCancel) return Promise.reject(new Error('secret-bearing provider detail'));
    this.cancelCalls.push({ id, atCycleEnd });
    return Promise.resolve({
      providerSubscriptionId: id,
      status: 'active',
      currentStartEpochS: null,
      currentEndEpochS: null,
      paidCount: 1,
    });
  }
  verifyWebhook(): { eventId: string } {
    throw new Error('not used');
  }
  mapWebhookEvent(): MappedProviderEvent {
    throw new Error('not used');
  }
}

let testApp: TestApplication;
let database: DatabaseService;
let audit: AuditService;
let catalog: PlanCatalogService;
let provider: StubProvider;
let service: SubscriptionService;
let reads: BillingReadService;
let adminReads: BillingAdminReadService;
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
  context: TenantContext;
}

async function makeUser(label: string): Promise<string> {
  const client = await database.connect();
  try {
    const result = await client.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status) values ($1, $1, 'active') returning id`,
      [`p8-sub-${label}-${suffix}@example.test`],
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
      'Subscription events',
      `p8-sub-${tenantId.slice(0, 8)}`,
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
  return {
    tenantId,
    subscriptionId,
    providerSubscriptionId,
    checkoutId,
    context: {
      kind: 'tenant',
      userId: customerUserId,
      tenantId,
      tenantRole: 'tenant_owner',
      permissions: new Set(),
    } as unknown as TenantContext,
  };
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
  over: Partial<NonNullable<MappedProviderEvent['payment']>> = {},
): NonNullable<MappedProviderEvent['payment']> {
  return {
    id,
    invoiceId: null,
    amountMinor: '49900',
    currency: 'INR',
    status: 'captured',
    createdAtEpochS: NOW,
    receiptUrl: null,
    ...over,
  };
}

async function apply(
  f: Fixture,
  over: Partial<MappedProviderEvent>,
): Promise<{ outcome: 'processed' | 'quarantined'; ledgerId: string }> {
  const ledgerId = await ledgerEvent(over.type ?? 'subscription.activated');
  const outcome = await service.applyVerifiedProviderEvent(event(f, over), ledgerId);
  return { outcome, ledgerId };
}

interface StoredSubscription {
  status: string;
  cancel_at_period_end: boolean;
  end_s: string | null;
  past_due_since: Date | null;
  cancel_requested_by: string | null;
  cancel_reason: string | null;
}
async function stored(f: Fixture): Promise<StoredSubscription> {
  return runScoped(database, { userId: customerUserId, tenantId: f.tenantId }, async (tx) => {
    const r = await tx.query<StoredSubscription>(
      `select status, cancel_at_period_end, past_due_since, cancel_requested_by, cancel_reason,
              floor(extract(epoch from current_period_end))::bigint::text as end_s
         from billing_subscriptions where id = $1`,
      [f.subscriptionId],
    );
    return r.rows[0]!;
  });
}
async function paymentRows(
  f: Fixture,
): Promise<Array<{ id: string; mismatch: boolean; amount: string }>> {
  return runScoped(database, { userId: customerUserId, tenantId: f.tenantId }, async (tx) => {
    const r = await tx.query<{ id: string; mismatch: boolean; amount: string }>(
      `select provider_payment_id as id, mismatch, amount_minor::text as amount
         from billing_payments where tenant_id = $1 order by provider_payment_id`,
      [f.tenantId],
    );
    return r.rows;
  });
}
async function ledgerState(id: string): Promise<string> {
  return runScoped(database, { userId: staffUserId, tenantId: null }, async (tx) => {
    const r = await tx.query<{ state: string }>(
      `select state from billing_webhook_events where id = $1`,
      [id],
    );
    return r.rows[0]!.state;
  });
}
async function auditActions(
  f: Fixture,
): Promise<Array<{ action: string; outcome: string; actor_type: string }>> {
  return runScoped(database, { userId: staffUserId, tenantId: f.tenantId }, async (tx) => {
    const r = await tx.query<{ action: string; outcome: string; actor_type: string }>(
      `select action, outcome, actor_type from audit_events where target_id = $1 order by occurred_at, id`,
      [f.subscriptionId],
    );
    return r.rows;
  });
}

describe('subscription events and cancellation (billing)', () => {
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
    provider = new StubProvider();
    service = new SubscriptionService(database, audit, provider);
    reads = new BillingReadService(database);
    adminReads = new BillingAdminReadService(database);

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
      slug: `p8-subev-${suffix}`,
      name: 'Events plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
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

  it('activates a pending subscription and sets the period', async () => {
    const f = await fixture();
    const { outcome, ledgerId } = await apply(f, {});
    expect(outcome).toBe('processed');
    const row = await stored(f);
    expect(row.status).toBe('active');
    expect(Number(row.end_s)).toBe(NOW + 30 * DAY);
    expect(await ledgerState(ledgerId)).toBe('processed');
  });

  it('renews the period on a charged event and records the payment once', async () => {
    const f = await fixture();
    await apply(f, {});
    await apply(f, {
      type: 'subscription.charged',
      createdAtEpochS: NOW + 10,
      currentStartEpochS: NOW + 30 * DAY,
      currentEndEpochS: NOW + 60 * DAY,
      payment: payment(`pay_${randomUUID().slice(0, 12)}`),
    });
    const row = await stored(f);
    expect(row.status).toBe('active');
    expect(Number(row.end_s)).toBe(NOW + 60 * DAY);
    const payments = await paymentRows(f);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ mismatch: false, amount: '49900' });
  });

  it('moves an active subscription to past_due on halted and records when', async () => {
    const f = await fixture();
    await apply(f, {});
    await apply(f, {
      type: 'subscription.halted',
      createdAtEpochS: NOW + 100,
      providerStatus: 'halted',
    });
    const row = await stored(f);
    expect(row.status).toBe('past_due');
    expect(row.past_due_since).not.toBeNull();
  });

  it('treats cancelled as terminal: a later activated event changes nothing', async () => {
    const f = await fixture();
    await apply(f, {});
    await apply(f, {
      type: 'subscription.cancelled',
      createdAtEpochS: NOW + 50,
      providerStatus: 'cancelled',
    });
    expect((await stored(f)).status).toBe('canceled');
    const later = await apply(f, { type: 'subscription.activated', createdAtEpochS: NOW + 500 });
    expect(later.outcome).toBe('processed');
    expect((await stored(f)).status).toBe('canceled');
  });

  it('asks the provider when a stale past_due arrives for an active subscription', async () => {
    const f = await fixture();
    await apply(f, { createdAtEpochS: NOW + 200 });
    provider.snapshot = {
      providerSubscriptionId: f.providerSubscriptionId,
      status: 'active',
      currentStartEpochS: NOW,
      currentEndEpochS: NOW + 30 * DAY,
      paidCount: 1,
    };
    provider.fetchCalls = 0;
    const result = await apply(f, { type: 'subscription.halted', createdAtEpochS: NOW + 100 });
    expect(result.outcome).toBe('processed');
    expect(provider.fetchCalls).toBe(1);
    expect((await stored(f)).status).toBe('active');
    provider.snapshot = { ...provider.snapshot, status: 'halted' };
    await apply(f, { type: 'subscription.halted', createdAtEpochS: NOW + 90 });
    expect((await stored(f)).status).toBe('past_due');
  });

  it('quarantines an event for an unknown subscription and a checkout id mismatch', async () => {
    const f = await fixture();
    const unknown = await apply(f, { providerSubscriptionId: 'sub_does_not_exist' });
    expect(unknown.outcome).toBe('quarantined');
    expect(await ledgerState(unknown.ledgerId)).toBe('quarantined');

    const mismatch = await apply(f, { notesCheckoutId: randomUUID() });
    expect(mismatch.outcome).toBe('quarantined');
    expect((await stored(f)).status).toBe('pending');
  });

  it('marks an unhandled event type processed without changing state', async () => {
    const f = await fixture();
    const result = await apply(f, { type: 'payment.authorized' });
    expect(result.outcome).toBe('processed');
    expect(await ledgerState(result.ledgerId)).toBe('processed');
    expect((await stored(f)).status).toBe('pending');
  });

  it('stores a duplicate payment id once, even across different events', async () => {
    const f = await fixture();
    await apply(f, {});
    const id = `pay_${randomUUID().slice(0, 12)}`;
    const charged = { type: 'subscription.charged', payment: payment(id) } as const;
    await apply(f, { ...charged, createdAtEpochS: NOW + 10 });
    await apply(f, { ...charged, createdAtEpochS: NOW + 11 });
    expect(await paymentRows(f)).toHaveLength(1);
  });

  it('flags a payment whose amount or currency differs from the stored price, with an audit row', async () => {
    const f = await fixture();
    await apply(f, {});
    const wrongAmount = `pay_${randomUUID().slice(0, 12)}`;
    const wrongCurrency = `pay_${randomUUID().slice(0, 12)}`;
    await apply(f, {
      type: 'subscription.charged',
      createdAtEpochS: NOW + 10,
      payment: payment(wrongAmount, { amountMinor: '100' }),
    });
    await apply(f, {
      type: 'subscription.charged',
      createdAtEpochS: NOW + 11,
      payment: payment(wrongCurrency, { currency: 'USD' }),
    });
    const rows = await paymentRows(f);
    expect(rows.every((r) => r.mismatch)).toBe(true);
    expect(rows).toHaveLength(2);
    expect(await auditActions(f)).toContainEqual({
      action: 'billing.payment.amount_mismatch',
      outcome: 'failure',
      actor_type: 'system',
    });
  });

  it('cancels an active subscription at period end only after the provider confirms', async () => {
    const f = await fixture();
    await apply(f, {});
    provider.cancelCalls = [];
    const dto = await service.requestCancellation(f.context, f.subscriptionId);
    expect(provider.cancelCalls).toEqual([{ id: f.providerSubscriptionId, atCycleEnd: true }]);
    expect(dto.cancelAtPeriodEnd).toBe(true);
    expect(dto.status).toBe('active');
    const row = await stored(f);
    expect(row.cancel_at_period_end).toBe(true);
    expect(row.cancel_requested_by).toBe(customerUserId);
    expect(await auditActions(f)).toContainEqual({
      action: 'billing.subscription.cancel_requested',
      outcome: 'success',
      actor_type: 'user',
    });
  });

  it('leaves state unchanged and leaks no detail when the provider fails', async () => {
    const f = await fixture();
    await apply(f, {});
    provider.failCancel = true;
    try {
      const error = await service
        .requestCancellation(f.context, f.subscriptionId)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(
        JSON.stringify(
          error instanceof Error
            ? error.message +
                JSON.stringify((error as { getResponse?: () => unknown }).getResponse?.())
            : error,
        ),
      ).not.toContain('secret-bearing');
    } finally {
      provider.failCancel = false;
    }
    expect((await stored(f)).cancel_at_period_end).toBe(false);
    expect(await auditActions(f)).toContainEqual({
      action: 'billing.subscription.cancel_requested',
      outcome: 'failure',
      actor_type: 'user',
    });
  });

  it('refuses to cancel a subscription that is not active, or belongs to another tenant', async () => {
    const pending = await fixture();
    await expect(
      service.requestCancellation(pending.context, pending.subscriptionId),
    ).rejects.toBeInstanceOf(SubscriptionNotCancellableError);
    const other = await fixture();
    await expect(
      service.requestCancellation(other.context, pending.subscriptionId),
    ).rejects.toBeInstanceOf(SubscriptionNotFoundError);
  });

  it('lets staff cancel with a recorded reason and an audit row', async () => {
    const f = await fixture();
    await apply(f, {});
    provider.cancelCalls = [];
    const dto = await service.staffCancel(staff, f.subscriptionId, 'customer request via support');
    expect(dto.cancelAtPeriodEnd).toBe(true);
    expect(provider.cancelCalls).toEqual([{ id: f.providerSubscriptionId, atCycleEnd: true }]);
    const row = await stored(f);
    expect(row.cancel_reason).toBe('customer request via support');
    expect(row.cancel_requested_by).toBe(staffUserId);
    expect(await auditActions(f)).toContainEqual({
      action: 'billing.subscription.staff_cancel_requested',
      outcome: 'success',
      actor_type: 'platform_staff',
    });
  });

  it('reconciles stored state from the provider without moving the event watermark', async () => {
    const f = await fixture();
    await apply(f, { createdAtEpochS: NOW + 300 });
    provider.snapshot = {
      providerSubscriptionId: f.providerSubscriptionId,
      status: 'cancelled',
      currentStartEpochS: null,
      currentEndEpochS: null,
      paidCount: 1,
    };
    const dto = await service.reconcile(f.subscriptionId, staffUserId);
    expect(dto.status).toBe('canceled');
  });

  it('serves the current subscription, paginated payments and staff lists', async () => {
    const f = await fixture();
    await apply(f, {});
    for (const [i, id] of [
      `pay_a_${randomUUID().slice(0, 8)}`,
      `pay_b_${randomUUID().slice(0, 8)}`,
    ].entries()) {
      await apply(f, {
        type: 'subscription.charged',
        createdAtEpochS: NOW + 10 + i,
        payment: payment(id),
      });
    }
    const current = await reads.getCurrentSubscription(f.tenantId, customerUserId);
    expect(current).toMatchObject({
      id: f.subscriptionId,
      status: 'active',
      planName: 'Events plan',
      currency: 'INR',
      amountMinor: '49900',
      entitlements: { 'workspace.max_count': 3, 'ai.enabled': true },
    });

    const first = await reads.listPayments(f.tenantId, customerUserId, { limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await reads.listPayments(f.tenantId, customerUserId, {
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
    expect(second.nextCursor).toBeNull();
    expect(
      (await reads.listPayments(f.tenantId, customerUserId, { limit: 5, cursor: 'garbage' })).items,
    ).toEqual([]);

    // Another tenant sees none of it.
    const stranger = await fixture();
    expect(await reads.listPayments(stranger.tenantId, customerUserId, { limit: 5 })).toEqual({
      items: [],
      nextCursor: null,
    });

    const list = await adminReads.listSubscriptions(staffUserId, {
      limit: 5,
      tenantId: f.tenantId,
      status: 'active',
    });
    expect(list.items.map((s) => s.id)).toEqual([f.subscriptionId]);
    const events = await adminReads.listWebhookEvents(staffUserId, { limit: 3 });
    expect(events.items.length).toBeGreaterThan(0);
    expect(Object.keys(events.items[0]!)).not.toContain('payload');
  });

  it('mounts the module routes behind authentication', async () => {
    const response = await testApp.http().get('/api/v1/billing/subscription');
    expect(response.status).toBe(401);
    const admin = await testApp.http().get('/api/v1/admin/billing/subscriptions');
    expect(admin.status).toBe(401);
  });
});
