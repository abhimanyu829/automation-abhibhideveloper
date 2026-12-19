/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiEntitlementPort } from '../../src/ai/ai-entitlement.port';
import { SubscriptionAiEntitlementPort } from '../../src/ai/subscription-ai-entitlement.port';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { type ConfigService } from '../../src/config/config.module';
import { DatabaseService } from '../../src/database/database.service';
import { EntitlementDeniedError } from '../../src/entitlements/entitlement.errors';
import { EntitlementResolver, effectiveRpm } from '../../src/entitlements/entitlement.resolver';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Entitlement resolution against the real database (migrations 0013-0015).
 *
 * The resolver is built from the application's own `DatabaseService`, so every read runs as the
 * runtime role under FORCE ROW LEVEL SECURITY. Only the configuration is a literal, which lets one
 * suite exercise both `BILLING_ENFORCEMENT` values without starting two applications.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');
const DAY = 86_400_000;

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
    // reported below
  }
  return undefined;
}

const configOf = (enforcement: 'on' | 'off'): ConfigService =>
  ({ config: { billing: { enforcement, pastDueGraceDays: 3 } } }) as unknown as ConfigService;

let testApp: TestApplication;
let database: DatabaseService;
let catalog: PlanCatalogService;
let staff: PlatformContext;
let on: EntitlementResolver;
let off: EntitlementResolver;
const planIds: string[] = [];
const suffix = String(Date.now()).slice(-9);
let counter = 0;

async function publishedPlan(
  entitlements: Record<string, unknown>,
): Promise<{ versionId: string; priceId: string }> {
  counter += 1;
  const plan = await catalog.createDraft(staff, {
    slug: `p8-ent-${suffix}-${counter}`,
    name: `Entitlement plan ${counter}`,
    prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
    entitlements,
  });
  planIds.push(plan.id);
  const version = plan.versions[0]!;
  await catalog.publish(staff, plan.id, version.id);
  return { versionId: version.id, priceId: version.prices[0]!.id };
}

async function newTenant(): Promise<string> {
  const id = randomUUID();
  await runScoped(database, { userId: staff.userId, tenantId: null }, async (tx) => {
    await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
      id,
      `Entitlements ${id.slice(0, 8)}`,
      `ent-${suffix}-${id.slice(0, 8)}`,
    ]);
  });
  return id;
}

async function addSubscription(
  tenantId: string,
  plan: { versionId: string; priceId: string },
  fields: {
    status: 'pending' | 'active' | 'past_due' | 'canceled' | 'expired';
    periodEnd?: Date | null;
    cancelAtPeriodEnd?: boolean;
    pastDueSince?: Date | null;
  },
): Promise<string> {
  const attemptId = randomUUID();
  const subscriptionId = randomUUID();
  await runScoped(database, { userId: '', tenantId }, async (tx) => {
    await tx.query(`select set_config('app.billing_event_id', 'test-fixture', true)`);
    await tx.query(
      `insert into billing_checkout_attempts (id, tenant_id, idempotency_key, price_id, state)
       values ($1, $2, $3, $4, 'created')`,
      [attemptId, tenantId, `key-${attemptId}`, plan.priceId],
    );
    await tx.query(
      `insert into billing_subscriptions
         (id, tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id,
          status, cancel_at_period_end, current_period_start, current_period_end, past_due_since)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        subscriptionId,
        tenantId,
        plan.priceId,
        plan.versionId,
        attemptId,
        `sub_${subscriptionId}`,
        fields.status,
        fields.cancelAtPeriodEnd ?? false,
        new Date(Date.now() - 30 * DAY),
        fields.periodEnd ?? null,
        fields.pastDueSince ?? null,
      ],
    );
  });
  return subscriptionId;
}

async function addWorkspaces(tenantId: string, active: number, archived = 0): Promise<void> {
  await runScoped(database, { userId: '', tenantId }, async (tx) => {
    for (let i = 0; i < active + archived; i += 1) {
      const isArchived = i >= active;
      await tx.query(
        `insert into workspaces (id, tenant_id, name, slug, status, archived_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          tenantId,
          `ws ${i}`,
          `ws-${i}-${randomUUID().slice(0, 8)}`,
          isArchived ? 'archived' : 'active',
          isArchived ? new Date() : null,
        ],
      );
    }
  });
}

describe('entitlement resolver (billing)', () => {
  beforeAll(async () => {
    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) throw new Error('MIGRATION_DATABASE_URL is required');
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    catalog = new PlanCatalogService(database, testApp.app.get(AuditService));
    on = new EntitlementResolver(database, configOf('on'));
    off = new EntitlementResolver(database, configOf('off'));

    const admin = new Pool({ connectionString: migrationUrl, max: 1 });
    let staffUserId: string;
    try {
      const created = await admin.query<{ id: string }>(
        `insert into users (email_normalized, email_display, status)
         values ($1, $1, 'active') returning id`,
        [`p8-ent-staff-${suffix}@example.test`],
      );
      staffUserId = created.rows[0]!.id;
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
    for (const id of planIds) {
      try {
        await catalog.archive(staff, id);
      } catch {
        // already archived
      }
    }
    await testApp?.close();
  }, 120_000);

  it('grants an active subscription its capability and reports the plan limit', async () => {
    const plan = await publishedPlan({ 'workspace.max_count': 2, 'ai.enabled': true });
    const tenant = await newTenant();
    const end = new Date(Date.now() + 10 * DAY);
    await addSubscription(tenant, plan, { status: 'active', periodEnd: end });

    const decision = await on.resolve(tenant, 'workspace.max_count');
    expect(decision).toMatchObject({
      allowed: true,
      code: 'allowed',
      planVersionId: plan.versionId,
      limit: 2,
    });
    expect((await on.resolve(tenant, 'ai.enabled')).allowed).toBe(true);
    await expect(on.assertAllowed(tenant, 'ai.enabled')).resolves.toMatchObject({ allowed: true });
  });

  it('keeps entitlements readable after the plan is archived (subscribed version)', async () => {
    const plan = await publishedPlan({ 'workspace.max_count': 4 });
    const tenant = await newTenant();
    await addSubscription(tenant, plan, {
      status: 'active',
      periodEnd: new Date(Date.now() + 10 * DAY),
    });
    const [planId] = planIds.slice(-1);
    await catalog.archive(staff, planId!);
    expect(await on.resolve(tenant, 'workspace.max_count')).toMatchObject({
      allowed: true,
      limit: 4,
    });
  });

  it('allows past_due inside the grace window and denies after it', async () => {
    const plan = await publishedPlan({ 'ai.enabled': true });
    const tenant = await newTenant();
    const since = new Date(Date.now() - 10 * DAY);
    await addSubscription(tenant, plan, {
      status: 'past_due',
      periodEnd: new Date(Date.now() + DAY),
      pastDueSince: since,
    });
    expect(
      (await on.resolve(tenant, 'ai.enabled', new Date(since.getTime() + 2 * DAY))).allowed,
    ).toBe(true);
    expect(
      await on.resolve(tenant, 'ai.enabled', new Date(since.getTime() + 4 * DAY)),
    ).toMatchObject({
      allowed: false,
      code: 'past_due_grace_expired',
    });
  });

  it('keeps cancel_at_period_end access until the period ends, with no grace after', async () => {
    const plan = await publishedPlan({ 'ai.enabled': true });
    const tenant = await newTenant();
    const end = new Date(Date.now() + 5 * DAY);
    await addSubscription(tenant, plan, {
      status: 'active',
      periodEnd: end,
      cancelAtPeriodEnd: true,
    });
    expect((await on.resolve(tenant, 'ai.enabled', new Date(end.getTime() - 1000))).allowed).toBe(
      true,
    );
    expect(await on.resolve(tenant, 'ai.enabled', new Date(end.getTime() + 1000))).toMatchObject({
      allowed: false,
      code: 'period_ended',
    });
  });

  it('denies an expired subscription and prefers a newer live one over an older terminal one', async () => {
    const plan = await publishedPlan({ 'ai.enabled': true });
    const expiredTenant = await newTenant();
    await addSubscription(expiredTenant, plan, {
      status: 'expired',
      periodEnd: new Date(Date.now() - DAY),
    });
    expect(await on.resolve(expiredTenant, 'ai.enabled')).toMatchObject({
      allowed: false,
      code: 'subscription_inactive',
    });

    const mixed = await newTenant();
    await addSubscription(mixed, plan, {
      status: 'canceled',
      periodEnd: new Date(Date.now() - DAY),
    });
    await addSubscription(mixed, plan, { status: 'active', periodEnd: new Date(Date.now() + DAY) });
    expect((await on.resolve(mixed, 'ai.enabled')).allowed).toBe(true);
  });

  it('denies a capability missing from the plan and ai.enabled=false', async () => {
    const plan = await publishedPlan({ 'ai.enabled': false, 'workspace.max_count': 1 });
    const tenant = await newTenant();
    await addSubscription(tenant, plan, {
      status: 'active',
      periodEnd: new Date(Date.now() + DAY),
    });
    expect(await on.resolve(tenant, 'ai.enabled')).toMatchObject({
      allowed: false,
      code: 'capability_not_in_plan',
    });
    expect(await on.resolve(tenant, 'ai.rpm_limit')).toMatchObject({
      allowed: false,
      code: 'capability_not_in_plan',
    });
    await expect(on.assertAllowed(tenant, 'ai.rpm_limit')).rejects.toMatchObject({
      constructor: EntitlementDeniedError,
      decision: { code: 'capability_not_in_plan' },
    });
  });

  it('handles no subscription and enforcement off', async () => {
    const tenant = await newTenant();
    expect(await on.resolve(tenant, 'ai.enabled')).toMatchObject({
      allowed: false,
      code: 'no_subscription',
      limit: null,
    });
    expect(await off.resolve(tenant, 'ai.enabled')).toMatchObject({
      allowed: true,
      code: 'enforcement_disabled',
    });

    // With a subscription the flag-off decision is still allowed, but reports the limit.
    const plan = await publishedPlan({ 'workspace.max_count': 7 });
    const subscribed = await newTenant();
    await addSubscription(subscribed, plan, {
      status: 'expired',
      periodEnd: new Date(Date.now() - DAY),
    });
    expect(await off.resolve(subscribed, 'workspace.max_count')).toMatchObject({
      allowed: true,
      code: 'enforcement_disabled',
      limit: 7,
    });
  });

  it('fails closed with entitlement_unavailable when the database cannot be read', async () => {
    const broken = new EntitlementResolver(
      { connect: () => Promise.reject(new Error('down')) } as unknown as DatabaseService,
      configOf('on'),
    );
    expect(await broken.resolve(randomUUID(), 'ai.enabled')).toMatchObject({
      allowed: false,
      code: 'entitlement_unavailable',
    });
  });

  it('enforces workspace capacity on non-archived workspaces and is a no-op when off', async () => {
    const plan = await publishedPlan({ 'workspace.max_count': 2 });
    const tenant = await newTenant();
    await addSubscription(tenant, plan, {
      status: 'active',
      periodEnd: new Date(Date.now() + 10 * DAY),
    });
    await addWorkspaces(tenant, 1, 3);
    await expect(on.assertWorkspaceCapacity(tenant)).resolves.toMatchObject({ remaining: 1 });
    await addWorkspaces(tenant, 1);
    await expect(on.assertWorkspaceCapacity(tenant)).rejects.toMatchObject({
      constructor: EntitlementDeniedError,
      decision: { code: 'limit_reached', limit: 2, remaining: 0 },
    });
    await expect(off.assertWorkspaceCapacity(tenant)).resolves.toMatchObject({
      allowed: true,
      code: 'enforcement_disabled',
    });
  });

  it('wires the subscription AI port and applies plan allow-list and rpm', async () => {
    expect(testApp.app.get(AiEntitlementPort)).toBeInstanceOf(SubscriptionAiEntitlementPort);

    const plan = await publishedPlan({
      'ai.enabled': true,
      'ai.allowed_models': ['gpt-small'],
      'ai.rpm_limit': 20,
    });
    const tenant = await newTenant();
    await addSubscription(tenant, plan, {
      status: 'active',
      periodEnd: new Date(Date.now() + DAY),
    });
    const input = { tenantId: tenant, workspaceId: randomUUID(), capability: 'ai.chat' } as const;

    const portOn = new SubscriptionAiEntitlementPort(on, configOf('on'));
    expect(await portOn.check(input)).toEqual({
      allowed: true,
      reason: 'plan_included',
      allowedModels: ['gpt-small'],
      rpmLimit: 20,
    });
    expect(effectiveRpm(60, 20)).toBe(20);
    expect(effectiveRpm(10, 20)).toBe(10);
    expect(effectiveRpm(10, undefined)).toBe(10);

    const noPlanTenant = await newTenant();
    expect(await portOn.check({ ...input, tenantId: noPlanTenant })).toEqual({
      allowed: false,
      reason: 'not_entitled',
    });

    const portOff = new SubscriptionAiEntitlementPort(off, configOf('off'));
    expect(await portOff.check({ ...input, tenantId: noPlanTenant })).toEqual({
      allowed: true,
      reason: 'no_policy',
    });
  });
});
