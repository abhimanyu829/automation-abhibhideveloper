/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import {
  PlanCatalogService,
  PlanDefinitionInvalidError,
  PlanInvalidTransitionError,
  PlanSlugTakenError,
  PlanVersionImmutableError,
} from '../../src/billing/catalog';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * The plan catalogue against the real database (migrations 0013 and 0014).
 *
 * The service is constructed directly from the application's own `DatabaseService` and
 * `AuditService`, so every statement runs as the runtime role under FORCE ROW LEVEL SECURITY. The
 * staff actor is provisioned with the migration role because 0004 revokes that write from the
 * runtime role. No catalogue table has a delete policy, so the suite cannot remove its rows; it
 * archives every plan it creates so none stays purchasable.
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
    // fall through to the explicit failure below
  }
  return undefined;
}

let testApp: TestApplication;
let database: DatabaseService;
let catalog: PlanCatalogService;
let staff: PlatformContext;
let customerUserId: string;
const createdPlanIds: string[] = [];
const suffix = String(Date.now()).slice(-9);
let counter = 0;

const slug = (label: string): string => `p8-${label}-${suffix}-${(counter += 1)}`;
const monthlyInr = { interval: 'monthly', currency: 'INR', amountMinor: '49900' } as const;

async function makeUser(label: string): Promise<string> {
  const client = await database.connect();
  try {
    const result = await client.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status)
       values ($1, $1, 'active') returning id`,
      [`p8-catalog-${label}-${suffix}@example.test`],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error('user fixture was not created');
    return id;
  } finally {
    client.release();
  }
}

async function draft(
  label: string,
  extra: object = {},
): Promise<{ planId: string; versionId: string }> {
  const plan = await catalog.createDraft(staff, {
    slug: slug(label),
    name: `Plan ${label}`,
    prices: [monthlyInr],
    entitlements: { 'workspace.max_count': 3, 'ai.enabled': true },
    ...extra,
  });
  createdPlanIds.push(plan.id);
  const versionId = plan.versions[0]?.id;
  if (versionId === undefined) throw new Error('no version created');
  return { planId: plan.id, versionId };
}

async function auditRows(targetId: string): Promise<Array<{ action: string; outcome: string }>> {
  return runScoped(database, { userId: staff.userId, tenantId: null }, async (tx) => {
    const result = await tx.query<{ action: string; outcome: string }>(
      `select action, outcome from audit_events where target_id = $1 order by occurred_at, id`,
      [targetId],
    );
    return result.rows;
  });
}

describe('plan catalogue (billing)', () => {
  beforeAll(async () => {
    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) {
      throw new Error('MIGRATION_DATABASE_URL is required to provision the staff fixture');
    }
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    catalog = new PlanCatalogService(database, testApp.app.get(AuditService));

    const staffUserId = await makeUser('staff');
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
  }, 120_000);

  afterAll(async () => {
    for (const planId of createdPlanIds) {
      try {
        await catalog.archive(staff, planId);
      } catch {
        // Already archived by the test itself.
      }
    }
    await testApp?.close();
  }, 120_000);

  it('creates a draft plan with a draft version, string money and an audit row', async () => {
    const plan = await catalog.createDraft(staff, {
      slug: slug('create'),
      name: 'Starter',
      description: 'Entry plan',
      prices: [monthlyInr, { interval: 'annual', currency: 'USD', amountMinor: '9900' }],
      entitlements: { 'ai.allowed_models': ['gpt-small'], 'ai.rpm_limit': 60 },
    });
    createdPlanIds.push(plan.id);
    expect(plan.status).toBe('draft');
    expect(plan.versions).toHaveLength(1);
    const version = plan.versions[0]!;
    expect(version.status).toBe('draft');
    expect(version.publishedAt).toBeNull();
    expect(version.prices.map((p) => [p.interval, p.currency, p.amountMinor])).toEqual([
      ['monthly', 'INR', '49900'],
      ['annual', 'USD', '9900'],
    ]);
    expect(typeof version.prices[0]?.amountMinor).toBe('string');
    expect(version.entitlements).toEqual({
      'ai.allowed_models': ['gpt-small'],
      'ai.rpm_limit': 60,
    });
    expect(await auditRows(plan.id)).toContainEqual({
      action: 'billing.plan.created',
      outcome: 'success',
    });
  });

  it('rejects invalid amounts, currencies, capabilities and duplicate slugs', async () => {
    await expect(
      catalog.createDraft(staff, {
        slug: slug('bad'),
        name: 'Bad',
        prices: [{ interval: 'monthly', currency: 'EUR', amountMinor: '1.5' }],
        entitlements: { 'support.level': 'gold' },
      }),
    ).rejects.toBeInstanceOf(PlanDefinitionInvalidError);

    const { planId } = await draft('dup');
    const existing = await catalog.getPlan(staff, planId);
    await expect(
      catalog.createDraft(staff, { slug: existing.slug, name: 'Again' }),
    ).rejects.toBeInstanceOf(PlanSlugTakenError);
  });

  it('edits a draft version and refuses to edit it once published', async () => {
    const { planId, versionId } = await draft('edit');
    const edited = await catalog.updateDraft(staff, planId, versionId, {
      name: 'Renamed',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '59900' }],
      entitlements: { 'ai.enabled': false },
    });
    const version = edited.versions[0]!;
    expect(version.name).toBe('Renamed');
    expect(version.prices[0]?.amountMinor).toBe('59900');
    expect(version.entitlements).toEqual({ 'workspace.max_count': 3, 'ai.enabled': false });

    await catalog.publish(staff, planId, versionId);
    await expect(
      catalog.updateDraft(staff, planId, versionId, { name: 'Sneaky' }),
    ).rejects.toBeInstanceOf(PlanVersionImmutableError);

    const after = await catalog.getPlan(staff, planId);
    expect(after.versions[0]?.name).toBe('Renamed');
    // The denial committed with its audit row even though the call threw.
    expect(await auditRows(versionId)).toContainEqual({
      action: 'billing.plan.draft_updated',
      outcome: 'denied',
    });
  });

  it('publishes a draft, activates the plan and exposes it to customers', async () => {
    const { planId, versionId } = await draft('publish');
    const plan = await catalog.publish(staff, planId, versionId);
    expect(plan.status).toBe('active');
    expect(plan.versions[0]?.status).toBe('published');
    expect(plan.versions[0]?.publishedAt).not.toBeNull();

    const listing = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.listPublished(tx),
    );
    expect(listing.notProvided.join(' ')).toMatch(/workflow execution/iu);
    expect(listing.notProvided.join(' ')).toMatch(/template deployment/iu);
    const entry = listing.plans.find((p) => p.id === planId);
    expect(entry?.version.id).toBe(versionId);

    const priceId = entry!.version.prices[0]!.id;
    const record = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.getPublishedPrice(priceId, tx),
    );
    expect(record).toMatchObject({
      priceId,
      planVersionId: versionId,
      currency: 'INR',
      amountMinor: '49900',
      interval: 'monthly',
    });

    // Publishing again is refused and changes nothing.
    await expect(catalog.publish(staff, planId, versionId)).rejects.toBeInstanceOf(
      PlanVersionImmutableError,
    );
  });

  it('refuses to publish a version with no price', async () => {
    const { planId, versionId } = await draft('noprice', { prices: [] });
    await expect(catalog.publish(staff, planId, versionId)).rejects.toBeInstanceOf(
      PlanDefinitionInvalidError,
    );
  });

  it('editing a published plan creates a new draft; publishing it supersedes the old version', async () => {
    const { planId, versionId: v1 } = await draft('revise');
    await catalog.publish(staff, planId, v1);

    const withDraft = await catalog.newDraftFromPublished(staff, planId);
    const v2 = withDraft.versions.find((v) => v.status === 'draft');
    expect(v2?.version).toBe(2);
    expect(v2?.prices.map((p) => p.amountMinor)).toEqual(['49900']);
    expect(withDraft.versions.find((v) => v.id === v1)?.status).toBe('published');
    await expect(catalog.newDraftFromPublished(staff, planId)).rejects.toBeInstanceOf(
      PlanInvalidTransitionError,
    );

    await catalog.updateDraft(staff, planId, v2!.id, {
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '79900' }],
    });
    const published = await catalog.publish(staff, planId, v2!.id);
    expect(published.versions.find((v) => v.id === v2!.id)?.status).toBe('published');
    const old = published.versions.find((v) => v.id === v1)!;
    expect(old.status).toBe('superseded');
    // The superseded version still carries the price it was sold at.
    expect(old.prices[0]?.amountMinor).toBe('49900');

    const listing = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.listPublished(tx),
    );
    const entry = listing.plans.find((p) => p.id === planId);
    expect(entry?.version.id).toBe(v2!.id);
    expect(entry?.version.prices[0]?.amountMinor).toBe('79900');
  });

  it('preview returns exactly the customer summary for the same version', async () => {
    const { planId, versionId } = await draft('preview');
    await catalog.publish(staff, planId, versionId);
    const preview = await catalog.preview(staff, planId, versionId);
    const listing = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.listPublished(tx),
    );
    expect(preview).toEqual(listing.plans.find((p) => p.id === planId));
  });

  it('archive removes the plan from the purchasable list and price lookup, and is not repeatable', async () => {
    const { planId, versionId } = await draft('archive');
    const published = await catalog.publish(staff, planId, versionId);
    const priceId = published.versions[0]!.prices[0]!.id;

    const archived = await catalog.archive(staff, planId);
    expect(archived.status).toBe('archived');
    // History is kept: the version and its price are still readable by staff.
    expect(archived.versions[0]?.prices[0]?.id).toBe(priceId);

    const listing = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.listPublished(tx),
    );
    expect(listing.plans.some((p) => p.id === planId)).toBe(false);
    const lookup = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.getPublishedPrice(priceId, tx),
    );
    expect(lookup).toBeNull();
    // Staff sessions must not see it as purchasable either: the SQL filter, not the policy, decides.
    const staffLookup = await runScoped(database, { userId: staff.userId, tenantId: null }, (tx) =>
      catalog.getPublishedPrice(priceId, tx),
    );
    expect(staffLookup).toBeNull();

    await expect(catalog.archive(staff, planId)).rejects.toBeInstanceOf(PlanInvalidTransitionError);
    expect(await auditRows(planId)).toEqual(
      expect.arrayContaining([
        { action: 'billing.plan.archived', outcome: 'success' },
        { action: 'billing.plan.archived', outcome: 'denied' },
      ]),
    );
  });

  it('does not show drafts to customers', async () => {
    const { planId, versionId } = await draft('hidden');
    const listing = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.listPublished(tx),
    );
    expect(listing.plans.some((p) => p.id === planId)).toBe(false);
    const plan = await catalog.getPlan(staff, planId);
    const priceId = plan.versions.find((v) => v.id === versionId)!.prices[0]!.id;
    const lookup = await runScoped(database, { userId: customerUserId, tenantId: null }, (tx) =>
      catalog.getPublishedPrice(priceId, tx),
    );
    expect(lookup).toBeNull();
  });
});
