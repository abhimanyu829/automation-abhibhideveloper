import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction, SCOPE_SETTING_KEYS } from '../../src/database/transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * What the privileged database roles do to the policies (RLS-183, RLS-184).
 *
 * The catalogue asks two questions that are usually left as prose: what happens when the *table
 * owner* runs the queries, and what a superuser or `BYPASSRLS` role sees. Both are answerable,
 * and the answers are what justify the deployment rule — so they are measured here instead of
 * being asserted in a document.
 *
 * No privileged credential is written down anywhere. The migrator and the bootstrap superuser
 * connection strings are read from the local, gitignored `.env` (or the environment in CI), which
 * §13.1 of the brief allows explicitly. Nothing is printed: this file reports role names and row
 * counts, never a connection string.
 *
 * Fixtures are created through the application's own runtime connection, exactly as the product
 * creates tenants, so the rows the privileged roles are asked about are real ones.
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
const setting = (name: string): string | undefined => process.env[name] ?? local.get(name);

/** The bootstrap administrative role; the migrator deliberately has no CREATEDB/CREATEROLE. */
function superuserUrl(database: string): string {
  const base = setting('MIGRATION_DATABASE_URL');
  const user = setting('POSTGRES_USER') ?? 'postgres';
  const password = setting('POSTGRES_SUPERUSER_PASSWORD');
  if (base === undefined || password === undefined) {
    throw new Error(
      'MIGRATION_DATABASE_URL and POSTGRES_SUPERUSER_PASSWORD are required: provide them in the ' +
        'environment (CI) or in the local .env',
    );
  }
  const parsed = new URL(base);
  parsed.username = encodeURIComponent(user);
  parsed.password = encodeURIComponent(password);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function databaseName(url: string | undefined): string {
  if (url === undefined) throw new Error('DATABASE_URL is not configured');
  return new URL(url).pathname.replace(/^\//u, '');
}

function roleOf(url: string | undefined): string {
  if (url === undefined) throw new Error('the connection string is not configured');
  return decodeURIComponent(new URL(url).username);
}

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const fixtures: { tenantId: string; userId: string; name: string }[] = [];

describe('privileged roles and row-level security (RLS-183, RLS-184)', () => {
  let testApp: TestApplication;
  let app: INestApplication;
  let runtimeUrl: string;
  let ownerUrl: string;
  let database: string;

  beforeAll(async () => {
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    app = testApp.app;
    runtimeUrl = setting('DATABASE_URL') ?? '';
    ownerUrl = setting('MIGRATION_DATABASE_URL') ?? '';
    database = databaseName(runtimeUrl);
    if (ownerUrl === '' || runtimeUrl === '') {
      throw new Error('DATABASE_URL and MIGRATION_DATABASE_URL are required for this suite');
    }

    // Two tenant graphs, created the way the product creates them.
    const service = app.get(DatabaseService);
    const suffix = String(Date.now()).slice(-9);
    for (const label of ['a', 'b']) {
      const client = await service.connect();
      try {
        const user = await client.query<{ id: string }>(
          `insert into users (email_normalized, email_display, status)
           values ($1, $1, 'active') returning id`,
          [`p4-roles-${label}-${suffix}@example.test`],
        );
        const userId = user.rows[0]?.id;
        if (userId === undefined) throw new Error('no user row');
        await withTransaction(client, { userId, tenantId: null }, async (tx) => {
          const tenantId = crypto.randomUUID();
          await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
            tenantId,
            `Role check tenant ${label}`,
            `p4-roles-${label}-${suffix}`,
          ]);
          await tx.query(`select set_config($1, $2, true)`, [
            SCOPE_SETTING_KEYS.tenantId,
            tenantId,
          ]);
          await tx.query(
            `insert into tenant_memberships (tenant_id, user_id, role_id)
             values ($1, $2, 'tenant_owner')`,
            [tenantId, userId],
          );
          await tx.query(
            `insert into workspaces (tenant_id, name, slug) values ($1, 'Main', 'main')`,
            [tenantId],
          );
          fixtures.push({ tenantId, userId, name: `Role check tenant ${label}` });
        });
      } finally {
        client.release();
      }
    }
    expect(fixtures).toHaveLength(2);
  }, 120_000);

  afterAll(async () => {
    // The tenants are removed with the runtime role in a scoped transaction, newest last.
    if (app !== undefined) {
      const service = app.get(DatabaseService);
      for (const fixture of fixtures) {
        const client = await service.connect();
        try {
          await withTransaction(
            client,
            { userId: fixture.userId, tenantId: fixture.tenantId },
            async (tx) => {
              await tx.query('delete from workspaces where tenant_id = $1', [fixture.tenantId]);
              await tx.query('delete from tenant_memberships where tenant_id = $1', [
                fixture.tenantId,
              ]);
              await tx.query('delete from tenants where id = $1', [fixture.tenantId]);
            },
          );
        } finally {
          client.release();
        }
      }
    }
    await testApp?.close();
  }, 120_000);

  it('RLS-183 the table owner is still filtered by the policies', async () => {
    const ownerRole = roleOf(ownerUrl);
    const runtimeRole = roleOf(runtimeUrl);
    expect(ownerRole, 'the migrator and the runtime role must not be the same role').not.toBe(
      runtimeRole,
    );

    const owners = await withClient(ownerUrl, async (client) => {
      const result = await client.query<{ tableowner: string }>(
        "select distinct tableowner from pg_tables where schemaname = 'public'",
      );
      return result.rows.map((row) => row.tableowner);
    });
    // The tenant tables belong to the migration role, and the runtime role owns nothing.
    expect(owners, `public tables are owned by: ${owners.join(', ')}`).toContain(ownerRole);
    expect(owners).not.toContain(runtimeRole);

    // Without a tenant context the owner sees nothing: `FORCE ROW LEVEL SECURITY` applies to
    // owners too, so the application can never rely on an owner bypass.
    const withoutContext = await withClient(ownerUrl, async (client) => {
      const result = await client.query<{ count: number }>(
        'select count(*)::int as count from tenants',
      );
      return result.rows[0]?.count ?? -1;
    });
    expect(withoutContext, 'the table owner read tenants without a tenant context').toBe(0);

    // With a context, the owner sees exactly that tenant and not the sibling.
    const scoped = await withClient(ownerUrl, async (client) => {
      await client.query('begin');
      await client.query(`select set_config($1, $2, true)`, [
        SCOPE_SETTING_KEYS.tenantId,
        fixtures[0]?.tenantId ?? '',
      ]);
      const visible = await client.query<{ id: string; name: string }>(
        'select id, name from tenants',
      );
      await client.query('rollback');
      return visible.rows;
    });
    expect(scoped.map((row) => row.id)).toEqual([fixtures[0]?.tenantId]);
    expect(scoped[0]?.name).toBe('Role check tenant a');

    // The runtime connection the application uses is not the owner, which is what makes the
    // owner question academic for production traffic.
    expect(roleOf(runtimeUrl)).not.toBe(owners[0]);
  });

  it('RLS-184 a superuser bypasses the policies, which is why it is prohibited at runtime', async () => {
    const runtimeRole = roleOf(runtimeUrl);

    const superuser = superuserUrl(database);

    // The superuser sees tenant rows with no context at all, and sees rows of both tenants —
    // the bypass that the runtime policy exists to prevent.
    const bypass = await withClient(superuser, async (client) => {
      const rows = await client.query<{ id: string; name: string }>('select id, name from tenants');
      const attributes = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'select rolsuper, rolbypassrls from pg_roles where rolname = $1',
        [runtimeRole],
      );
      return { rows: rows.rows, attributes: attributes.rows[0] };
    });

    const ids = bypass.rows.map((row) => row.id);
    for (const fixture of fixtures) {
      expect(ids, 'a superuser could not see tenant rows without a context').toContain(
        fixture.tenantId,
      );
    }

    // The same query as the runtime role, with no context: nothing. The contrast is the
    // demonstration.
    const runtimeWithoutContext = await withClient(runtimeUrl, async (client) => {
      const result = await client.query<{ count: number }>(
        'select count(*)::int as count from tenants',
      );
      return result.rows[0]?.count ?? -1;
    });
    expect(runtimeWithoutContext).toBe(0);
    expect(bypass.rows.length).toBeGreaterThan(runtimeWithoutContext);

    // And the deployment policy that keeps the bypass out of the application: the runtime role
    // is neither superuser nor BYPASSRLS, and the documented connection strings name the
    // unprivileged roles.
    expect(bypass.attributes).toEqual({ rolsuper: false, rolbypassrls: false });

    const example = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
    const runtimeLine = example.split('\n').find((line) => line.startsWith('DATABASE_URL='));
    const ownerLine = example
      .split('\n')
      .find((line) => line.startsWith('MIGRATION_DATABASE_URL='));
    expect(runtimeLine, '.env.example does not document DATABASE_URL').toBeDefined();
    expect(runtimeLine).toContain(runtimeRole);
    expect(ownerLine).toBeDefined();

    const runbook = readFileSync(
      join(REPO_ROOT, 'docs/phase-4/phase-4-migration-runbook.md'),
      'utf8',
    );
    expect(runbook).toMatch(/BYPASSRLS|superuser/iu);
    expect(runbook).toContain(runtimeRole);
  });
});
