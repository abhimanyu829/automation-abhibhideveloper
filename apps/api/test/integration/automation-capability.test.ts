import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApplication, type TestApplication } from '../helpers/test-app';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction, type RequestScope } from '../../src/database/transaction';

/**
 * The database half of the automation capability gate (Phase 5 Stage 1, migration 0007).
 *
 * The gate in `src/tenancy/automation-capability.ts` decides whether provisioning may be
 * attempted. This file proves the *durable* half: even if a future code path forgot the gate,
 * `automation_environment_bindings` cannot record a workspace as ready, cannot carry an
 * Activepieces project reference, and cannot say it is blocked without saying why.
 *
 * That distinction matters for the brief's requirement that a workspace with no verified binding
 * "cannot be represented as workflow-ready" (APB-236/237/238). A service check is a refusal the
 * application can name and audit; the constraint is the guarantee that survives a bug.
 */

interface Fixture {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerId: string;
}

let application: TestApplication;
let database: DatabaseService;
let fixture: Fixture;

/** Runs a statement inside a transaction whose context names the fixture tenant. */
async function inTenantScope<T>(
  scope: RequestScope,
  run: (tx: {
    query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
  }) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    return await withTransaction(client, scope, async (tx) =>
      run(tx as { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> }),
    );
  } finally {
    client.release();
  }
}

function ownerScope(): RequestScope {
  return { userId: fixture.ownerId, tenantId: fixture.tenantId };
}

/** Creates one throwaway tenant + workspace so nothing here touches shared fixtures. */
async function createFixture(): Promise<Fixture> {
  const suffix = randomUUID().slice(0, 8);
  const ownerId = randomUUID();
  const tenantId = randomUUID();
  const workspaceId = randomUUID();

  await database.queryRows(
    `insert into users (id, email_normalized, email_display, status, email_verified_at)
     values ($1, $2, $2, 'active', now())`,
    [ownerId, `capability-${suffix}@example.test`],
  );
  // `tenants` is FORCE-RLS protected, so even creating one requires a transaction whose
  // transaction-local context names it. The context is a selector here, not authority: the rows
  // are new rows in that tenant.
  const client = await database.connect();
  try {
    await withTransaction(client, { userId: ownerId, tenantId }, async (tx) => {
      await tx.query(`insert into tenants (id, name, slug, status) values ($1, $2, $3, 'active')`, [
        tenantId,
        `Capability ${suffix}`,
        `capability-${suffix}`,
      ]);
      await tx.query(
        `insert into tenant_memberships (tenant_id, user_id, role_id, status)
         values ($1, $2, 'tenant_owner', 'active')`,
        [tenantId, ownerId],
      );
      await tx.query(
        `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, 'General', 'general')`,
        [workspaceId, tenantId],
      );
    });
  } finally {
    client.release();
  }

  return { tenantId, workspaceId, ownerId };
}

async function insertBinding(
  state: string,
  blockedReason: string | null,
  externalRef: string | null = null,
): Promise<void> {
  await inTenantScope(ownerScope(), async (tx) => {
    await tx.query(
      `insert into automation_environment_bindings
         (id, tenant_id, workspace_id, provider, state, blocked_reason, external_project_ref)
       values ($1, $2, $3, 'activepieces', $4, $5, $6)`,
      [randomUUID(), fixture.tenantId, fixture.workspaceId, state, blockedReason, externalRef],
    );
  });
}

/** Runs an insert that must be refused, and returns the error for the caller to inspect. */
async function expectRefused(
  state: string,
  blockedReason: string | null,
  externalRef: string | null = null,
): Promise<Error> {
  let thrown: unknown;
  try {
    await insertBinding(state, blockedReason, externalRef);
  } catch (error) {
    thrown = error;
  }
  expect(
    thrown,
    `expected a refusal for state=${state} reason=${String(blockedReason)}`,
  ).toBeInstanceOf(Error);
  return thrown as Error;
}

describe('automation capability states (migration 0007)', () => {
  beforeAll(async () => {
    application = await startTestApplication({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    database = application.app.get(DatabaseService);
    fixture = await createFixture();
  }, 180_000);

  afterAll(async () => {
    // Fixtures are per-test-run and the foreign keys cascade, so removing the tenant is enough.
    if (fixture !== undefined) {
      await database.queryRows(`delete from tenants where id = $1`, [fixture.tenantId]);
      await database.queryRows(`delete from users where id = $1`, [fixture.ownerId]);
    }
    await application?.close();
  });

  it('accepts a blocked binding that names its reason, and keeps it not ready', async () => {
    await insertBinding('provisioning_blocked', 'licence_required');
    const rows = await inTenantScope(ownerScope(), async (tx) => {
      const result = await tx.query(
        `select state, blocked_reason, external_project_ref
           from automation_environment_bindings where workspace_id = $1`,
        [fixture.workspaceId],
      );
      return result.rows as { state: string; blocked_reason: string; external_project_ref: null }[];
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('provisioning_blocked');
    expect(rows[0]?.blocked_reason).toBe('licence_required');
    // The invariant the phase cares about: still no project reference, so nothing is ready.
    expect(rows[0]?.external_project_ref).toBeNull();
  });

  it('refuses a blocked binding that does not say why', async () => {
    const error = await expectRefused('provisioning_blocked', null);
    expect(error.message).toContain('automation_bindings_blocked_reason_paired');
  });

  it('refuses a reason outside the shared vocabulary', async () => {
    const error = await expectRefused('provisioning_blocked', 'vendor_said_no');
    expect(error.message).toContain('automation_bindings_blocked_reason_valid');
  });

  it('refuses a reason on a binding that is not blocked', async () => {
    const error = await expectRefused('unassigned', 'licence_required');
    expect(error.message).toContain('automation_bindings_blocked_reason_paired');
  });

  it('still refuses an after-the-fact project reference', async () => {
    // The one thing Phase 5 must never be able to do while unlicensed: record a project.
    for (const state of ['unassigned', 'not_provisioned', 'provisioning_blocked']) {
      const error = await expectRefused(
        state,
        state === 'provisioning_blocked' ? 'plan_limit' : null,
        'proj_invented',
      );
      expect(error.message, `state ${state}`).toContain(
        'automation_bindings_no_ref_until_provisioned',
      );
    }
  });

  it('refuses a state this build does not know', async () => {
    const error = await expectRefused('provisioned', null);
    expect(error.message).toContain('automation_bindings_state_valid');
  });

  it('hides bindings from a runtime session with no tenant context', async () => {
    // FORCE ROW LEVEL SECURITY means the application role sees nothing without a context, even
    // for rows it just wrote. This is the same property RLS-176 asserts for other tables.
    const rows = await database.queryRows<{ count: string }>(
      `select count(*)::text as count from automation_environment_bindings where workspace_id = $1`,
      [fixture.workspaceId],
    );
    expect(rows[0]?.count).toBe('0');
  });

  it('refuses a binding whose workspace belongs to another tenant', async () => {
    const otherTenant = randomUUID();
    const otherWorkspace = randomUUID();
    const otherClient = await database.connect();
    try {
      await withTransaction(
        otherClient,
        { userId: fixture.ownerId, tenantId: otherTenant },
        async (tx) => {
          await tx.query(
            `insert into tenants (id, name, slug, status) values ($1, 'Capability other', $2, 'active')`,
            [otherTenant, `capability-other-${otherTenant.slice(0, 8)}`],
          );
          await tx.query(
            `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, 'General', 'general')`,
            [otherWorkspace, otherTenant],
          );
        },
      );
    } finally {
      otherClient.release();
    }

    let thrown: unknown;
    try {
      await database.queryRows(
        `insert into automation_environment_bindings (id, tenant_id, workspace_id, provider, state)
         values ($1, $2, $3, 'activepieces', 'unassigned')`,
        [randomUUID(), fixture.tenantId, otherWorkspace],
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Two independent defences stand between a client and a cross-tenant binding, and the RLS
    // policy refuses first because the other tenant's workspace is not visible from this context.
    // Either refusal is a pass; what must not happen is a row.
    expect((thrown as Error).message).toMatch(
      /row-level security|automation_bindings_workspace_in_tenant/u,
    );

    // The composite foreign key is the guarantee that survives a service bug or a scoped bypass,
    // so its existence is asserted structurally rather than inferred from the refusal above.
    const keys = await database.queryRows<{ definition: string }>(
      `select pg_get_constraintdef(oid) as definition from pg_constraint where conname = $1`,
      ['automation_bindings_workspace_in_tenant'],
    );
    expect(keys).toHaveLength(1);
    expect(keys[0]?.definition).toContain('FOREIGN KEY (workspace_id, tenant_id)');

    const created = await inTenantScope(ownerScope(), async (tx) => {
      const result = await tx.query(
        `select count(*)::int as count from automation_environment_bindings where workspace_id = $1`,
        [otherWorkspace],
      );
      return result.rows as { count: number }[];
    });
    expect(created[0]?.count).toBe(0);

    await database.queryRows(`delete from workspaces where tenant_id = $1`, [otherTenant]);
    await database.queryRows(`delete from tenants where id = $1`, [otherTenant]);
  });
});
