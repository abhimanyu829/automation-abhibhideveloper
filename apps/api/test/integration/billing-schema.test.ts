import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Phase 8 task 2.2: billing tenant tables, webhook ledger, SECURITY DEFINER functions, trigger.
 *
 * Every assertion runs inside one runtime-role transaction that is rolled back, so the shared database
 * keeps no billing rows. The only committed fixture is a throw-away staff user created with the
 * migrator role (the runtime role cannot write platform_staff_memberships), removed in afterAll.
 */
const REPO_ROOT = resolve(process.cwd(), '../..');

function readEnvironment(): Map<string, string> {
  const values = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(join(REPO_ROOT, '.env'), 'utf8');
  } catch {
    return values;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) continue;
    values.set(
      trimmed.slice(0, separator).trim(),
      trimmed
        .slice(separator + 1)
        .trim()
        .replace(/^["']|["']$/gu, ''),
    );
  }
  return values;
}
const local = readEnvironment();
const setting = (name: string): string => {
  const value = process.env[name] ?? local.get(name);
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
};

const SHA = 'a'.repeat(64);
let runtime: pg.Client;
let migrator: pg.Client;
let staffUserId = '';
const plainUserId = crypto.randomUUID();

async function actAs(userId: string, tenantId: string | null): Promise<void> {
  await runtime.query(
    `select set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
    [userId, tenantId ?? ''],
  );
}

async function expectFailure(sql: string, params: unknown[] = []): Promise<Error> {
  await runtime.query('savepoint expect_failure');
  try {
    await runtime.query(sql, params);
  } catch (error) {
    await runtime.query('rollback to savepoint expect_failure');
    return error as Error;
  }
  await runtime.query('release savepoint expect_failure');
  throw new Error(`expected statement to fail: ${sql}`);
}

async function createTenant(label: string): Promise<string> {
  const id = crypto.randomUUID();
  await runtime.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
    id,
    `Billing schema ${label}`,
    `billing-schema-${label}-${id.slice(0, 8)}`,
  ]);
  return id;
}

async function createPrice(): Promise<{ planId: string; versionId: string; priceId: string }> {
  await actAs(staffUserId, null);
  const planId = crypto.randomUUID();
  await runtime.query(`insert into billing_plans (id, slug) values ($1, $2)`, [
    planId,
    `schema-${planId.slice(0, 8)}`,
  ]);
  const versionId = crypto.randomUUID();
  await runtime.query(
    `insert into billing_plan_versions (id, plan_id, version, name) values ($1, $2, 1, 'v1')`,
    [versionId, planId],
  );
  const priceId = crypto.randomUUID();
  await runtime.query(
    `insert into billing_plan_prices (id, plan_version_id, interval, currency, amount_minor)
     values ($1, $2, 'monthly', 'INR', 49900)`,
    [priceId, versionId],
  );
  return { planId, versionId, priceId };
}

async function createSubscription(
  tenantId: string,
  priceId: string,
  versionId: string,
  providerId: string,
): Promise<string> {
  const attemptId = crypto.randomUUID();
  await runtime.query(
    `insert into billing_checkout_attempts (id, tenant_id, idempotency_key, price_id, state)
     values ($1, $2, $3, $4, 'created')`,
    [attemptId, tenantId, `key-${attemptId}`, priceId],
  );
  const subscriptionId = crypto.randomUUID();
  await runtime.query(
    `insert into billing_subscriptions
       (id, tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id)
     values ($1, $2, $3, $4, $5, $6)`,
    [subscriptionId, tenantId, priceId, versionId, attemptId, providerId],
  );
  return subscriptionId;
}

describe('billing subscriptions and webhook schema (0014)', () => {
  beforeAll(async () => {
    runtime = new pg.Client({ connectionString: setting('DATABASE_URL') });
    migrator = new pg.Client({ connectionString: setting('MIGRATION_DATABASE_URL') });
    await runtime.connect();
    await migrator.connect();
    const created = await migrator.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status)
       values ($1, $1, 'active') returning id`,
      [`billing-schema-staff-${Date.now()}@example.test`],
    );
    staffUserId = created.rows[0]?.id ?? '';
    await migrator.query(
      `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
      [staffUserId],
    );
  });

  afterAll(async () => {
    if (staffUserId !== '') {
      await migrator.query('delete from users where id = $1', [staffUserId]);
    }
    await runtime?.end();
    await migrator?.end();
  });

  it('enforces the webhook ledger, functions, trigger and tenant isolation', async () => {
    await runtime.query('begin');
    try {
      // ── Webhook ledger: no direct write path for the runtime role ──────────────
      await actAs(staffUserId, null);
      await expectFailure(
        `insert into billing_webhook_events (provider, provider_event_id, event_type, body_sha256)
         values ('razorpay', 'evt_direct_1', 'subscription.activated', $1)`,
        [SHA],
      );

      // ── billing_record_webhook_event: insert once, then report the existing row ─
      const first = await runtime.query<{ id: string; state: string; is_new: boolean }>(
        `select * from billing_record_webhook_event('razorpay', 'evt_fn_1', 'subscription.charged', $1, now())`,
        [SHA],
      );
      expect(first.rows[0]).toMatchObject({ state: 'received', is_new: true });
      const second = await runtime.query<{ id: string; state: string; is_new: boolean }>(
        `select * from billing_record_webhook_event('razorpay', 'evt_fn_1', 'subscription.charged', $1, now())`,
        [SHA],
      );
      expect(second.rows[0]).toMatchObject({
        id: first.rows[0]?.id,
        state: 'received',
        is_new: false,
      });

      // The ledger is readable by staff only.
      const staffRead = await runtime.query(
        'select 1 from billing_webhook_events where provider_event_id = $1',
        ['evt_fn_1'],
      );
      expect(staffRead.rowCount).toBe(1);

      // ── billing_finish_webhook_event: forward-only ─────────────────────────────
      const eventId = first.rows[0]?.id as string;
      const failed = await runtime.query<{ ok: boolean }>(
        `select billing_finish_webhook_event($1, 'failed', 'boom') as ok`,
        [eventId],
      );
      expect(failed.rows[0]?.ok).toBe(true);
      const processed = await runtime.query<{ ok: boolean }>(
        `select billing_finish_webhook_event($1, 'processed', null) as ok`,
        [eventId],
      );
      expect(processed.rows[0]?.ok).toBe(true);
      const backwards = await runtime.query<{ ok: boolean }>(
        `select billing_finish_webhook_event($1, 'failed', 'again') as ok`,
        [eventId],
      );
      expect(backwards.rows[0]?.ok).toBe(false);
      const finalState = await runtime.query<{ state: string }>(
        'select state from billing_webhook_events where id = $1',
        [eventId],
      );
      expect(finalState.rows[0]?.state).toBe('processed');

      // ── Tenants, catalogue, subscription ───────────────────────────────────────
      const tenantA = await createTenant('a');
      const tenantB = await createTenant('b');
      const { planId, versionId, priceId } = await createPrice();

      await actAs(plainUserId, tenantA);
      const subscriptionId = await createSubscription(tenantA, priceId, versionId, 'sub_schema_1');
      // A published row is required for the tenant-visible price, but the draft is enough for the FK.

      // ── billing_resolve_provider_subscription works from any context ───────────
      await actAs(plainUserId, tenantB);
      const resolved = await runtime.query<{ subscription_id: string; tenant_id: string }>(
        `select * from billing_resolve_provider_subscription('sub_schema_1')`,
      );
      expect(resolved.rows[0]).toMatchObject({
        subscription_id: subscriptionId,
        tenant_id: tenantA,
      });
      const unknown = await runtime.query(
        `select * from billing_resolve_provider_subscription('sub_nope')`,
      );
      expect(unknown.rowCount).toBe(0);

      // ── Cross-tenant select returns nothing ────────────────────────────────────
      for (const table of ['billing_subscriptions', 'billing_checkout_attempts']) {
        const other = await runtime.query(`select 1 from ${table}`);
        expect(other.rowCount, `${table} visible to another tenant`).toBe(0);
      }
      await actAs(plainUserId, tenantA);
      const own = await runtime.query('select 1 from billing_subscriptions');
      expect(own.rowCount).toBe(1);
      // A second live subscription for the same tenant is refused.
      const live = await expectFailure(
        `insert into billing_subscriptions
           (tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id)
         select tenant_id, price_id, plan_version_id,
                (select id from billing_checkout_attempts limit 1), 'sub_schema_dup'
         from billing_subscriptions`,
      );
      expect(live.message).toMatch(/duplicate key|unique/iu);
      // Writing for another tenant is refused by the insert policy.
      await expectFailure(
        `insert into billing_customers (tenant_id, provider) values ($1, 'razorpay')`,
        [tenantB],
      );

      // ── Trigger: 'active' needs a verified event; terminal states are final ────
      const unauthorised = await expectFailure(
        `update billing_subscriptions set status = 'active' where id = $1`,
        [subscriptionId],
      );
      expect(unauthorised.message).toMatch(/verified provider event/u);
      await runtime.query(`select set_config('app.billing_event_id', 'evt_fn_1', true)`);
      await runtime.query(`update billing_subscriptions set status = 'active' where id = $1`, [
        subscriptionId,
      ]);
      await runtime.query(`update billing_subscriptions set status = 'canceled' where id = $1`, [
        subscriptionId,
      ]);
      const leaving = await expectFailure(
        `update billing_subscriptions set status = 'active' where id = $1`,
        [subscriptionId],
      );
      expect(leaving.message).toMatch(/terminal/u);
      await runtime.query(`select set_config('app.billing_event_id', '', true)`);

      // ── billing_supersede_published_versions: staff only ───────────────────────
      await actAs(staffUserId, null);
      await runtime.query(
        `update billing_plan_versions set status = 'published', published_at = now() where id = $1`,
        [versionId],
      );
      const v2 = crypto.randomUUID();
      await runtime.query(
        `insert into billing_plan_versions (id, plan_id, version, name) values ($1, $2, 2, 'v2')`,
        [v2, planId],
      );
      await runtime.query(
        `update billing_plan_versions set status = 'published', published_at = now() where id = $1`,
        [v2],
      );
      await actAs(plainUserId, tenantA);
      const denied = await expectFailure(`select billing_supersede_published_versions($1, $2)`, [
        planId,
        v2,
      ]);
      expect(denied.message).toMatch(/platform staff only/u);
      await actAs(staffUserId, null);
      const superseded = await runtime.query<{ n: number }>(
        `select billing_supersede_published_versions($1, $2) as n`,
        [planId, v2],
      );
      expect(superseded.rows[0]?.n).toBe(1);
      const statuses = await runtime.query<{ version: number; status: string }>(
        'select version, status from billing_plan_versions where plan_id = $1 order by version',
        [planId],
      );
      expect(statuses.rows).toEqual([
        { version: 1, status: 'superseded' },
        { version: 2, status: 'published' },
      ]);
    } finally {
      await runtime.query('rollback');
    }
  });

  it('keeps function execution and webhook writes away from PUBLIC', async () => {
    const result = await migrator.query<{ proname: string; public_exec: boolean }>(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as public_exec
       from pg_proc p
       where p.proname in ('billing_record_webhook_event', 'billing_resolve_provider_subscription',
                           'billing_finish_webhook_event', 'billing_supersede_published_versions')`,
    );
    expect(result.rows).toHaveLength(4);
    for (const row of result.rows) expect(row.public_exec, row.proname).toBe(false);
  });
});
