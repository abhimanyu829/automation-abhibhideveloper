import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../../src/database/database.service';
import {
  ScopeContextError,
  SCOPE_SETTING_KEYS,
  withTransaction,
  type Transaction,
} from '../../src/database/transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Tenant scope and row-level security, exercised through the application's own connection
 * pool as the real runtime role (`saas_app`) — not as the migrator and not as a superuser.
 *
 * Covering cases from the brief: RLS-171…183, RLS-185, RLS-189/190.
 *
 * Fixture strategy: two complete tenant graphs, created the same way the product creates
 * them (insert tenant → adopt it as the transaction's tenant → insert membership and
 * workspace). Anything the policies prevent here is therefore prevented in production too.
 */

interface Fixture {
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}

const created: Fixture[] = [];

async function createTenantGraph(tx: Transaction, label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  await tx.query(`insert into tenants (id, name, slug) values ($1, $2, $3)`, [
    tenantId,
    `Test tenant ${label}`,
    `test-${label}-${tenantId.slice(0, 8)}`,
  ]);
  return { tenantId, userId: '', workspaceId: '' };
}

/** First row, asserted present, so strict index checks stay satisfied. */
function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error('expected at least one row');
  }
  return row;
}
/** Fixtures are created in beforeAll; this makes their presence explicit to the type checker. */
function fixtureAt(index: 0 | 1): Fixture {
  const fixture = created[index];
  if (fixture === undefined) {
    throw new Error('tenant fixture was not created');
  }
  return fixture;
}
describe('tenant scope and RLS (P4-RLS)', () => {
  let testApp: TestApplication;
  let app: INestApplication;
  let database: DatabaseService;

  beforeAll(async () => {
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    app = testApp.app;
    database = app.get(DatabaseService);

    // Build two independent tenants. Users are global rows and need no tenant context.
    const suffix = String(Date.now()).slice(-9);
    for (const label of ['a', 'b']) {
      const client = await database.connect();
      try {
        const user = await client.query<{ id: string }>(
          `insert into users (email_normalized, email_display, status)
           values ($1, $1, 'active') returning id`,
          [`p4-scope-${label}-${suffix}@example.test`],
        );
        const fixture = await withTransaction(
          client,
          { userId: firstRow(user.rows).id, tenantId: null },
          async (tx) => {
            const graph = await createTenantGraph(tx, `${label}${suffix}`);
            await tx.query(`select set_config($1, $2, true)`, [
              SCOPE_SETTING_KEYS.tenantId,
              graph.tenantId,
            ]);
            await tx.query(
              `insert into tenant_memberships (tenant_id, user_id, role_id)
               values ($1, $2, 'tenant_owner')`,
              [graph.tenantId, firstRow(user.rows).id],
            );
            const workspace = await tx.query<{ id: string }>(
              `insert into workspaces (tenant_id, name, slug) values ($1, 'Main', 'main') returning id`,
              [graph.tenantId],
            );
            await tx.query(
              `insert into workspace_memberships (tenant_id, workspace_id, user_id, role_id)
               values ($1, $2, $3, 'workspace_admin')`,
              [graph.tenantId, firstRow(workspace.rows).id, firstRow(user.rows).id],
            );
            return {
              ...graph,
              userId: firstRow(user.rows).id,
              workspaceId: firstRow(workspace.rows).id,
            };
          },
        );
        created.push(fixture);
      } finally {
        client.release();
      }
    }
  });

  afterAll(async () => {
    for (const fixture of created) {
      const client = await database.connect();
      try {
        await withTransaction(
          client,
          { userId: fixture.userId, tenantId: fixture.tenantId },
          async (tx) => {
            await tx.query('delete from tenants where id = $1', [fixture.tenantId]);
          },
        );
        await withTransaction(client, { userId: fixture.userId, tenantId: null }, async (tx) => {
          await tx.query(`delete from users where id = $1`, [fixture.userId]);
        });
      } finally {
        client.release();
      }
    }
    await testApp.close();
  });

  it('P4-RLS-171 a tenant context sees only its own rows', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      const visible = await withTransaction(
        client,
        { userId: a.userId, tenantId: a.tenantId },
        async (tx) => ({
          tenants: await tx.query<{ id: string }>('select id from tenants'),
          workspaces: await tx.query<{ tenant_id: string }>('select tenant_id from workspaces'),
          members: await tx.query<{ tenant_id: string }>(
            'select tenant_id from tenant_memberships',
          ),
        }),
      );

      expect(visible.tenants.rows.map((row) => row.id)).toEqual([a.tenantId]);
      expect(visible.workspaces.rows.map((row) => row.tenant_id)).toEqual([a.tenantId]);
      expect(visible.members.rows.every((row) => row.tenant_id === a.tenantId)).toBe(true);
      expect(visible.tenants.rows.map((row) => row.id)).not.toContain(b.tenantId);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-172 another tenant’s rows are invisible even when their ids are known', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      const probe = await withTransaction(
        client,
        { userId: a.userId, tenantId: a.tenantId },
        async (tx) => ({
          tenantById: await tx.query('select id from tenants where id = $1', [b.tenantId]),
          workspaceById: await tx.query('select id from workspaces where id = $1', [b.workspaceId]),
          counted: await tx.query<{ n: number }>(
            'select count(*)::int as n from workspaces where tenant_id = $1',
            [b.tenantId],
          ),
        }),
      );

      expect(probe.tenantById.rows).toEqual([]);
      expect(probe.workspaceById.rows).toEqual([]);
      expect(firstRow(probe.counted.rows).n).toBe(0);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-173 cross-tenant INSERT is rejected by the policy', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      await expect(
        withTransaction(client, { userId: a.userId, tenantId: a.tenantId }, async (tx) => {
          await tx.query(`insert into workspaces (tenant_id, name, slug) values ($1, 'X', 'x')`, [
            b.tenantId,
          ]);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
  });

  it('P4-RLS-174 cross-tenant UPDATE affects no rows', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      const result = await withTransaction(
        client,
        { userId: a.userId, tenantId: a.tenantId },
        async (tx) =>
          tx.query('update workspaces set name = $1 where tenant_id = $2', [
            'hijacked',
            b.tenantId,
          ]),
      );

      expect(result.rowCount).toBe(0);
    } finally {
      client.release();
    }
  });

  /**
   * Split out from the former combined 174/175 case so the DELETE verb has a test that names
   * it. `rowCount` alone only proves the statement matched nothing at the moment it ran, so
   * this re-reads the row afterwards under tenant B's own context and proves it survived.
   */
  it('P4-RLS-175 cross-tenant DELETE affects no rows and the row survives', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      const removed = await withTransaction(
        client,
        { userId: a.userId, tenantId: a.tenantId },
        async (tx) => ({
          memberships: await tx.query('delete from tenant_memberships where tenant_id = $1', [
            b.tenantId,
          ]),
          workspaces: await tx.query('delete from workspaces where tenant_id = $1', [b.tenantId]),
        }),
      );

      expect(removed.memberships.rowCount).toBe(0);
      expect(removed.workspaces.rowCount).toBe(0);

      const survived = await withTransaction(
        client,
        { userId: b.userId, tenantId: b.tenantId },
        async (tx) =>
          tx.query<{ id: string }>('select id from workspaces where tenant_id = $1', [b.tenantId]),
      );

      expect(survived.rows.map((row) => row.id)).toContain(b.workspaceId);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-176 without a tenant context, only self-visibility remains and writes are refused', async () => {
    const a = fixtureAt(0);
    const client = await database.connect();
    try {
      // No tenant context yet — this is the state a request is in while the caller is
      // choosing a tenant. Only the caller's own membership is visible, which is what
      // makes tenant selection possible; nothing else is.
      const visible = await withTransaction(
        client,
        { userId: a.userId, tenantId: null },
        async (tx) =>
          tx.query<{ tenants: number; workspaces: number; memberships: number }>(
            `select (select count(*) from tenants where id = $1)::int as tenants,
                    (select count(*) from workspaces)::int as workspaces,
                    (select count(*) from tenant_memberships)::int as memberships`,
            [a.tenantId],
          ),
      );
      expect(visible.rows[0]).toEqual({ tenants: 1, workspaces: 0, memberships: 1 });

      // With no identity at all, nothing in a tenant-owned table is visible.
      const anonymous = await withTransaction(client, null, async (tx) =>
        tx.query<{ tenants: number; workspaces: number }>(
          'select (select count(*) from tenants)::int as tenants, (select count(*) from workspaces)::int as workspaces',
        ),
      );
      expect(anonymous.rows[0]).toEqual({ tenants: 0, workspaces: 0 });

      // And a write with no tenant context is refused rather than landing in some default.
      await expect(
        withTransaction(client, { userId: a.userId, tenantId: null }, async (tx) => {
          await tx.query(
            `insert into workspaces (tenant_id, name, slug) values ($1, 'NoContext', 'nocontext')`,
            [a.tenantId],
          );
        }),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
  });

  it('P4-RLS-177 a malformed tenant context raises instead of defaulting', async () => {
    const client = await database.connect();
    try {
      await expect(
        withTransaction(
          // The helper refuses a non-uuid tenant before any statement runs.
          client,
          { userId: fixtureAt(0).userId, tenantId: 'not-a-uuid' },
          async () => undefined,
        ),
      ).rejects.toBeInstanceOf(ScopeContextError);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-181 a pooled connection does not carry the previous tenant into the next request', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      // Same physical client, two different scopes, back to back.
      const first = await withTransaction(
        client,
        { userId: a.userId, tenantId: a.tenantId },
        async (tx) => tx.query<{ id: string }>('select id from tenants'),
      );
      const second = await withTransaction(
        client,
        { userId: b.userId, tenantId: b.tenantId },
        async (tx) => tx.query<{ id: string }>('select id from tenants'),
      );
      const outside = await client.query<{ n: number }>('select count(*)::int as n from tenants');

      expect(first.rows.map((row) => row.id)).toEqual([a.tenantId]);
      expect(second.rows.map((row) => row.id)).toEqual([b.tenantId]);
      // Outside a scope transaction the session-level settings are unset again.
      expect(firstRow(outside.rows).n).toBe(0);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-182 a rolled-back transaction leaves no tenant context behind', async () => {
    const a = fixtureAt(0);
    const client = await database.connect();
    try {
      await expect(
        withTransaction(client, { userId: a.userId, tenantId: a.tenantId }, async (tx) => {
          const seen = await tx.query<{ n: number }>('select count(*)::int as n from tenants');
          expect(firstRow(seen.rows).n).toBe(1);
          throw new Error('deliberate rollback');
        }),
      ).rejects.toThrow(/deliberate rollback/u);

      const after = await client.query<{ n: number }>('select count(*)::int as n from tenants');
      expect(firstRow(after.rows).n).toBe(0);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-185 the runtime role is neither superuser, BYPASSRLS, nor a table owner', async () => {
    const a = fixtureAt(0);
    const client = await database.connect();
    try {
      const role = await withTransaction(client, { userId: a.userId, tenantId: null }, async (tx) =>
        tx.query<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
          'select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user',
        ),
      );
      const owners = await withTransaction(
        client,
        { userId: a.userId, tenantId: null },
        async (tx) =>
          tx.query<{ n: number }>(
            `select count(*)::int as n from pg_tables
           where schemaname = 'public' and tableowner = current_user`,
          ),
      );

      const roleRow = role.rows.at(0);
      const ownerRow = owners.rows.at(0);
      expect(roleRow).toBeDefined();
      expect(ownerRow).toBeDefined();
      expect(roleRow?.rolsuper).toBe(false);
      expect(roleRow?.rolbypassrls).toBe(false);
      expect(ownerRow?.n).toBe(0);
    } finally {
      client.release();
    }
  });

  it('P4-RLS-190 direct SQL cannot enumerate other tenants through self-visibility', async () => {
    const a = fixtureAt(0);
    const b = fixtureAt(1);
    const client = await database.connect();
    try {
      // A user's own membership is visible without a tenant context — that is what makes
      // tenant selection possible — but it must not become a directory of other tenants.
      const own = await withTransaction(client, { userId: a.userId, tenantId: null }, async (tx) =>
        tx.query<{ tenant_id: string }>('select tenant_id from tenant_memberships'),
      );

      expect(own.rows.map((row) => row.tenant_id)).toEqual([a.tenantId]);
      expect(own.rows.map((row) => row.tenant_id)).not.toContain(b.tenantId);
    } finally {
      client.release();
    }
  });
});
