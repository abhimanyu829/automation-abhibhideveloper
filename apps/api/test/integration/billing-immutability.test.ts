import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, it } from 'vitest';

/**
 * Phase 8 task 2.x: billing catalogue immutability.
 *
 * **Property 1: Published rows are immutable**
 * **Validates: Requirements 1.4, 1.8**
 *
 * Runs against the real database as the runtime role inside one transaction that is rolled back.
 * The only committed fixture is a throw-away staff user created with the migrator role.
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

let runtime: pg.Client;
let migrator: pg.Client;
let staffUserId = '';
const plainUserId = crypto.randomUUID();

let planId = '';
let versionId = '';
let priceId = '';
const CAPABILITY = 'workspace.max_count';

async function actAs(userId: string): Promise<void> {
  await runtime.query(
    `select set_config('app.user_id', $1, true), set_config('app.tenant_id', '', true)`,
    [userId],
  );
}

async function snapshot(): Promise<string> {
  await actAs(staffUserId);
  const version = await runtime.query('select * from billing_plan_versions where id = $1', [
    versionId,
  ]);
  const prices = await runtime.query(
    'select * from billing_plan_prices where plan_version_id = $1 order by id',
    [versionId],
  );
  const entitlements = await runtime.query(
    'select * from billing_plan_entitlements where plan_version_id = $1 order by capability',
    [versionId],
  );
  return JSON.stringify([version.rows, prices.rows, entitlements.rows]);
}

interface Attempt {
  actor: 'staff' | 'tenant';
  sql: string;
  params: unknown[];
}

const textArb = fc
  .string({ minLength: 1, maxLength: 20 })
  .filter((s) => !s.includes('\u0000') && s.trim() !== '');
const actorArb = fc.constantFrom<'staff' | 'tenant'>('staff', 'tenant');

const attemptArb: fc.Arbitrary<Attempt> = fc.oneof(
  fc.record({ actor: actorArb, name: textArb, description: textArb }).map((g): Attempt => ({
    actor: g.actor,
    sql: 'update billing_plan_versions set name = $2, description = $3 where id = $1',
    params: [g.name, g.description],
  })),
  fc
    .record({ actor: actorArb, status: fc.constantFrom('draft', 'published', 'superseded') })
    .map((g): Attempt => ({
      actor: g.actor,
      sql: 'update billing_plan_versions set status = $2 where id = $1',
      params: [g.status],
    })),
  fc.record({ actor: actorArb }).map((g): Attempt => ({
    actor: g.actor,
    sql: 'delete from billing_plan_versions where id = $1',
    params: [],
  })),
  fc
    .record({
      actor: actorArb,
      amount: fc.integer({ min: 1, max: 1_000_000_000 }),
      currency: fc.constantFrom('INR', 'USD'),
      interval: fc.constantFrom('monthly', 'annual'),
    })
    .map((g): Attempt => ({
      actor: g.actor,
      sql: 'update billing_plan_prices set amount_minor = $2, currency = $3, interval = $4 where plan_version_id = $1',
      params: [g.amount, g.currency, g.interval],
    })),
  fc.record({ actor: actorArb }).map((g): Attempt => ({
    actor: g.actor,
    sql: 'delete from billing_plan_prices where plan_version_id = $1',
    params: [],
  })),
  fc.record({ actor: actorArb, value: fc.integer({ min: 0, max: 999_999 }) }).map((g): Attempt => ({
    actor: g.actor,
    sql: 'update billing_plan_entitlements set value_json = $2::jsonb where plan_version_id = $1',
    params: [JSON.stringify(g.value)],
  })),
  fc.record({ actor: actorArb }).map((g): Attempt => ({
    actor: g.actor,
    sql: 'delete from billing_plan_entitlements where plan_version_id = $1',
    params: [],
  })),
);

describe('billing catalogue immutability', () => {
  beforeAll(async () => {
    runtime = new pg.Client({ connectionString: setting('DATABASE_URL') });
    migrator = new pg.Client({ connectionString: setting('MIGRATION_DATABASE_URL') });
    await runtime.connect();
    await migrator.connect();
    const created = await migrator.query<{ id: string }>(
      `insert into users (email_normalized, email_display, status)
       values ($1, $1, 'active') returning id`,
      [`billing-immutability-staff-${Date.now()}@example.test`],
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

  it('Property 1: Published rows are immutable', async () => {
    await runtime.query('begin');
    try {
      await actAs(staffUserId);
      planId = crypto.randomUUID();
      await runtime.query(
        `insert into billing_plans (id, slug, status) values ($1, $2, 'active')`,
        [planId, `immut-${planId.slice(0, 8)}`],
      );
      versionId = crypto.randomUUID();
      await runtime.query(
        `insert into billing_plan_versions (id, plan_id, version, name) values ($1, $2, 1, 'v1')`,
        [versionId, planId],
      );
      priceId = crypto.randomUUID();
      await runtime.query(
        `insert into billing_plan_prices (id, plan_version_id, interval, currency, amount_minor)
         values ($1, $2, 'monthly', 'INR', 49900)`,
        [priceId, versionId],
      );
      await runtime.query(
        `insert into billing_plan_entitlements (plan_version_id, capability, value_json)
         values ($1, $2, '3'::jsonb)`,
        [versionId, CAPABILITY],
      );
      await runtime.query(
        `update billing_plan_versions set status = 'published', published_at = now() where id = $1`,
        [versionId],
      );
      const before = await snapshot();

      await fc.assert(
        fc.asyncProperty(fc.array(attemptArb, { minLength: 1, maxLength: 6 }), async (attempts) => {
          for (const attempt of attempts) {
            await actAs(attempt.actor === 'staff' ? staffUserId : plainUserId);
            await runtime.query('savepoint attempt');
            try {
              const result = await runtime.query(attempt.sql, [versionId, ...attempt.params]);
              if ((result.rowCount ?? 0) !== 0) {
                throw new Error(`statement affected ${result.rowCount} rows: ${attempt.sql}`);
              }
              await runtime.query('release savepoint attempt');
            } catch (error) {
              // A refusal (permission, policy, constraint) is acceptable; an unexpected success is not.
              await runtime.query('rollback to savepoint attempt');
              if (error instanceof Error && error.message.startsWith('statement affected'))
                throw error;
            }
          }
          return (await snapshot()) === before;
        }),
        { numRuns: 40 },
      );
    } finally {
      await runtime.query('rollback');
    }
  });
});
