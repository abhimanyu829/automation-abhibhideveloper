import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { Logger } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { ROOT_LOGGER } from '../../src/common/logging/logging.module';
import { mapExceptionToError } from '../../src/common/filters/exception-mapper';
import {
  AuthorizationDeniedError,
  CatalogueUnavailableError,
  MembershipRequiredError,
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError,
} from '../../src/authorization/authorization.errors';
import {
  AuthorizationService,
  DENIAL_AUDIT_ACTION,
} from '../../src/authorization/authorization.service';
import { createTenantContext } from '../../src/authorization/contexts';
import {
  PERMISSIONS,
  PERMISSION_SCOPE,
  ROLE_IDS,
  ROLE_PERMISSIONS,
  WORKSPACE_SCOPE_PERMISSIONS,
  type Permission,
} from '../../src/authorization/permissions';
import { DatabaseService } from '../../src/database/database.service';
import { SCOPE_SETTING_KEYS, withTransaction } from '../../src/database/transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Authorization against the real database, as the real runtime role (`saas_app`) — not as the
 * migrator and not as a superuser. Covers RBAC-151…170, RLS-178/179/180/186/190 and AUD-198.
 *
 * The fixture is built the way the tenant-scope suite builds it (insert tenant → adopt it as
 * the transaction's tenant → insert memberships and workspaces), so anything the policies
 * prevent here is prevented in production too.
 *
 * Two facts about teardown, recorded because they shape this file:
 *
 *  * `0004` grants no DELETE policy on `tenants`, `tenant_memberships` or `workspaces`, and
 *    `FORCE ROW LEVEL SECURITY` binds the owning role as well. The runtime role therefore
 *    cannot remove the tenant graph it created, and neither can the migrator; only a
 *    superuser can, and a security test must not connect as one. The `users` rows this file
 *    creates *are* removed (they are a global table), which cascades their memberships. The
 *    tenant and workspace rows remain until `pnpm infra:reset`, exactly as they do for
 *    `tenant-scope.test.ts`.
 *  * Every fixture carries a per-run suffix, so leftovers from an earlier run cannot be
 *    mistaken for this one, and RLS means a leftover tenant is invisible to these callers.
 */

interface TenantGraph {
  readonly tenantId: string;
  readonly workspaceOne: string;
  readonly workspaceTwo: string;
}

interface MembershipSeed {
  readonly userId: string;
  readonly roleId: string;
}

interface WorkspaceMembershipSeed {
  readonly userId: string;
  readonly workspaceId: string;
  readonly roleId: string;
}

const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

const userFixtures = new Map<string, string>();
const tenantFixtures: TenantGraph[] = [];

let testApp: TestApplication;
let database: DatabaseService;
let authorization: AuthorizationService;
let platformStaffUserId: string;
let migrationUrl: string | undefined;

/** A fixture user id, or a failed test if the fixture was not built. */
function userId(label: string): string {
  const id = userFixtures.get(label);
  if (id === undefined) {
    throw new Error(`the ${label} user fixture was not created`);
  }
  return id;
}

/** A fixture tenant graph, or a failed test if it was not built. */
function tenantGraph(which: 'a' | 'b' | 'c'): TenantGraph {
  const index = which === 'a' ? 0 : which === 'b' ? 1 : 2;
  const graph = tenantFixtures[index];
  if (graph === undefined) {
    throw new Error(`the tenant ${which} fixture was not created`);
  }
  return graph;
}

function sortedPermissions(permissions: Iterable<Permission>): Permission[] {
  return [...permissions].sort();
}

async function createUserFixture(label: string): Promise<string> {
  const id = randomUUID();
  // `users` is a global table with no tenant policy, so this needs no scope.
  await database.query(
    `insert into users (id, email_normalized, email_display, status)
     values ($1, $2, $2, 'active')`,
    [id, `p4-authz-${label.toLowerCase()}-${RUN_ID}@example.test`],
  );
  userFixtures.set(label, id);
  return id;
}

async function createTenantFixture(input: {
  readonly actorId: string;
  readonly label: string;
  readonly status?: 'active' | 'suspended';
  readonly workspaces: readonly {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
  }[];
  readonly memberships: readonly MembershipSeed[];
  readonly workspaceMemberships: readonly WorkspaceMembershipSeed[];
}): Promise<TenantGraph> {
  const tenantId = randomUUID();
  const client = await database.connect();
  try {
    await withTransaction(client, { userId: input.actorId, tenantId: null }, async (tx) => {
      await tx.query(`insert into tenants (id, name, slug, status) values ($1, $2, $3, $4)`, [
        tenantId,
        `P4 authz ${input.label}`,
        `p4-authz-${input.label}-${RUN_ID}`,
        input.status ?? 'active',
      ]);
      // Adopt the tenant exactly as onboarding does: the registry is written transaction-locally,
      // which is what lets the membership and workspace policies accept these rows.
      await tx.query(`select set_config($1, $2, true)`, [SCOPE_SETTING_KEYS.tenantId, tenantId]);
      for (const workspace of input.workspaces) {
        await tx.query(
          `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, $3, $4)`,
          [workspace.id, tenantId, workspace.name, workspace.slug],
        );
      }
      for (const membership of input.memberships) {
        await tx.query(
          `insert into tenant_memberships (tenant_id, user_id, role_id) values ($1, $2, $3)`,
          [tenantId, membership.userId, membership.roleId],
        );
      }
      for (const membership of input.workspaceMemberships) {
        await tx.query(
          `insert into workspace_memberships (tenant_id, workspace_id, user_id, role_id)
           values ($1, $2, $3, $4)`,
          [tenantId, membership.workspaceId, membership.userId, membership.roleId],
        );
      }
    });
  } finally {
    client.release();
  }

  const workspaceOne = input.workspaces[0];
  const workspaceTwo = input.workspaces[1];
  if (workspaceOne === undefined || workspaceTwo === undefined) {
    throw new Error('a tenant fixture needs two workspaces');
  }
  const graph: TenantGraph = {
    tenantId,
    workspaceOne: workspaceOne.id,
    workspaceTwo: workspaceTwo.id,
  };
  tenantFixtures.push(graph);
  return graph;
}

/**
 * Writes a `platform_staff_memberships` row as the migration role.
 *
 * This is not a convenience: `0004` revokes INSERT/UPDATE/DELETE on that table from the
 * application role precisely so an API process cannot promote itself (ADR-015 §2), which the
 * negative test below proves. Staff provisioning is out-of-band by design, so the fixture has
 * to be out-of-band too. A missing migration URL is a hard failure, never a silent skip.
 */
async function seedPlatformStaff(targetUserId: string, roleId: string): Promise<void> {
  if (migrationUrl === undefined) {
    throw new Error(
      'MIGRATION_DATABASE_URL is required to seed a platform staff fixture (0004 revokes that write from the application role)',
    );
  }
  const admin = new Pool({ connectionString: migrationUrl, max: 2 });
  try {
    await admin.query(`insert into platform_staff_memberships (user_id, role_id) values ($1, $2)`, [
      targetUserId,
      roleId,
    ]);
  } finally {
    await admin.end();
  }
}

async function removePlatformStaff(targetUserId: string): Promise<void> {
  if (migrationUrl === undefined) {
    return;
  }
  const admin = new Pool({ connectionString: migrationUrl, max: 2 });
  try {
    await admin.query(`delete from platform_staff_memberships where user_id = $1`, [targetUserId]);
  } finally {
    await admin.end();
  }
}

/** Runs an authorization call and returns the exception it raised. */
async function refusal(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the authorization layer to refuse');
}

/**
 * Asserts a refusal is the documented one, and asserts it reaches a client as an envelope:
 * status, code, and the reason in `details` — the only field the API error boundary forwards.
 */
function assertRefusal(
  error: Error,
  expected: {
    readonly kind: 'membership' | 'workspaceNotFound' | 'workspaceDenied' | 'denied';
    readonly reason: string;
  },
): void {
  const mapped = mapExceptionToError(error);
  const details = mapped.details ?? [];
  expect(details).toEqual([{ path: details[0]?.path ?? '', message: expected.reason }]);

  switch (expected.kind) {
    case 'membership':
      expect(error).toBeInstanceOf(MembershipRequiredError);
      expect(mapped).toMatchObject({ status: 403, code: 'MEMBERSHIP_REQUIRED' });
      expect(details[0]?.path).toBe('tenant');
      break;
    case 'workspaceNotFound':
      expect(error).toBeInstanceOf(WorkspaceNotFoundError);
      expect(mapped).toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(details[0]?.path).toBe('workspace');
      break;
    case 'workspaceDenied':
      expect(error).toBeInstanceOf(WorkspaceAccessDeniedError);
      expect(mapped).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(details[0]?.path).toBe('workspace');
      break;
    case 'denied':
      expect(error).toBeInstanceOf(AuthorizationDeniedError);
      expect(mapped).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(details[0]?.path).toBe('permission');
      break;
  }
}

/** Asserts one permission is allowed for a context and nothing is thrown. */
async function expectAllowed(
  context: Parameters<AuthorizationService['assertPermission']>[0],
  permission: string,
): Promise<void> {
  await expect(authorization.assertPermission(context, permission)).resolves.toBeUndefined();
}

/** Asserts one permission is denied with an exact reason, and returns it. */
async function expectDenied(
  context: Parameters<AuthorizationService['assertPermission']>[0],
  permission: string,
  reason: string,
): Promise<void> {
  const error = await refusal(() => authorization.assertPermission(context, permission));
  assertRefusal(error, { kind: 'denied', reason });
}

describe('authorization (P4-RBAC, P4-RLS, P4-AUD-198)', () => {
  beforeAll(async () => {
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    // `app.module.ts` is wired by the lead and this change must not edit it, so
    // AuthorizationModule is not in the container yet. The service is constructed with the
    // running application's own logger, audit service and pool — the same instances it will be
    // given once the module is imported — so this exercises the production code path, not a
    // stand-in. (An unresolved token here would make Nest exit the process, which is how this
    // surfaced: `app.get()` on an unwired provider is not survivable.)
    authorization = new AuthorizationService(
      testApp.app.get<Logger>(ROOT_LOGGER),
      testApp.app.get(AuditService),
      database,
    );
    migrationUrl = process.env['MIGRATION_DATABASE_URL'];

    for (const label of [
      'owner',
      'admin',
      'member',
      'wsAdmin',
      'viewer',
      'dualTenant',
      'dualWorkspace',
      'revoked',
      'changed',
      'stranger',
      'ownerB',
      'suspendedMember',
      'staff',
    ]) {
      await createUserFixture(label);
    }
    platformStaffUserId = userId('staff');
    await seedPlatformStaff(platformStaffUserId, 'platform_support_readonly');

    const workspaceA1 = randomUUID();
    const workspaceA2 = randomUUID();
    const workspaceB1 = randomUUID();
    const workspaceB2 = randomUUID();
    const workspaceC1 = randomUUID();
    const workspaceC2 = randomUUID();

    await createTenantFixture({
      actorId: userId('owner'),
      label: 'a',
      workspaces: [
        { id: workspaceA1, name: 'One', slug: 'one' },
        { id: workspaceA2, name: 'Two', slug: 'two' },
      ],
      memberships: [
        // `dualTenant` is an administrator here and the owner of tenant B: RBAC-164.
        { userId: userId('dualTenant'), roleId: 'tenant_admin' },
        { userId: userId('owner'), roleId: 'tenant_owner' },
        { userId: userId('admin'), roleId: 'tenant_admin' },
        { userId: userId('member'), roleId: 'tenant_member' },
        { userId: userId('wsAdmin'), roleId: 'tenant_member' },
        { userId: userId('viewer'), roleId: 'tenant_member' },
        { userId: userId('dualWorkspace'), roleId: 'tenant_member' },
        { userId: userId('revoked'), roleId: 'tenant_member' },
        { userId: userId('changed'), roleId: 'tenant_admin' },
      ],
      workspaceMemberships: [
        { userId: userId('wsAdmin'), workspaceId: workspaceA1, roleId: 'workspace_admin' },
        { userId: userId('viewer'), workspaceId: workspaceA1, roleId: 'workspace_viewer' },
        { userId: userId('dualWorkspace'), workspaceId: workspaceA1, roleId: 'workspace_admin' },
        { userId: userId('dualWorkspace'), workspaceId: workspaceA2, roleId: 'workspace_viewer' },
        { userId: userId('revoked'), workspaceId: workspaceA1, roleId: 'workspace_admin' },
      ],
    });

    await createTenantFixture({
      actorId: userId('ownerB'),
      label: 'b',
      workspaces: [
        { id: workspaceB1, name: 'One', slug: 'one' },
        { id: workspaceB2, name: 'Two', slug: 'two' },
      ],
      memberships: [
        { userId: userId('ownerB'), roleId: 'tenant_owner' },
        { userId: userId('dualTenant'), roleId: 'tenant_owner' },
      ],
      workspaceMemberships: [],
    });

    // A tenant that has been suspended with its membership still active: the membership check
    // passes and the tenant check is what refuses. RBAC-152's sibling case.
    await createTenantFixture({
      actorId: userId('suspendedMember'),
      label: 'c',
      status: 'suspended',
      workspaces: [
        { id: workspaceC1, name: 'One', slug: 'one' },
        { id: workspaceC2, name: 'Two', slug: 'two' },
      ],
      memberships: [{ userId: userId('suspendedMember'), roleId: 'tenant_owner' }],
      workspaceMemberships: [],
    });

    // A live session for the user whose membership is revoked later: RBAC-166 is about an
    // existing session, so one has to exist.
    await database.query(
      `insert into auth_sessions (id, user_id, token_hash, csrf_secret_hash, idle_expires_at, absolute_expires_at)
       values ($1, $2, $3, $4, now() + interval '1 hour', now() + interval '1 day')`,
      [randomUUID(), userId('revoked'), `p4-authz-token-${RUN_ID}`, `p4-authz-csrf-${RUN_ID}`],
    );
  });

  afterAll(async () => {
    // The staff row is written by the migration role, so it is removed by it too; then the
    // global user rows go, cascading their memberships.
    await removePlatformStaff(platformStaffUserId);
    for (const id of userFixtures.values()) {
      await database.query(`delete from users where id = $1`, [id]);
    }
    await testApp.close();
  });

  // ── Tenant context resolution ──────────────────────────────────────────────────

  it('P4-RLS-178 a forged tenant id with no membership is refused', async () => {
    const error = await refusal(() =>
      authorization.resolveTenantContext(userId('stranger'), randomUUID()),
    );
    assertRefusal(error, { kind: 'membership', reason: 'no_membership' });
  });

  it('P4-RLS-179 a real tenant id the caller does not belong to is refused identically', async () => {
    const a = tenantGraph('a');
    const error = await refusal(() =>
      authorization.resolveTenantContext(userId('stranger'), a.tenantId),
    );
    // The same reason as a forged id: the caller cannot tell an existing tenant from a made-up
    // one, so this cannot become a directory of tenant ids.
    assertRefusal(error, { kind: 'membership', reason: 'no_membership' });

    // And with no selector at all, the caller still gets no tenant rather than a default one.
    const noSelector = await refusal(() => authorization.resolveTenantContext(userId('stranger')));
    assertRefusal(noSelector, { kind: 'membership', reason: 'no_membership' });
  });

  it('P4-RLS-179 a malformed tenant id is refused before any query runs', async () => {
    const error = await refusal(() =>
      authorization.resolveTenantContext(userId('owner'), 'not-a-tenant-id'),
    );
    assertRefusal(error, { kind: 'membership', reason: 'invalid_tenant_id' });
  });

  it('P4-RLS-179 a caller with two active memberships must name the tenant it acts in', async () => {
    const error = await refusal(() => authorization.resolveTenantContext(userId('dualTenant')));
    assertRefusal(error, { kind: 'membership', reason: 'ambiguous_tenant_selection' });

    // Naming one of them resolves it, and resolves it to the right role.
    const a = tenantGraph('a');
    const inA = await authorization.resolveTenantContext(userId('dualTenant'), a.tenantId);
    expect(inA.tenantRole).toBe('tenant_admin');
    expect(inA.tenantId).toBe(a.tenantId);
  });

  // ── Role evaluation inside one tenant ────────────────────────────────────────

  it('P4-RBAC-151 a tenant owner is allowed what the owner role grants, and only that', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('owner'), a.tenantId);

    expect(context.kind).toBe('tenant');
    expect(context.tenantId).toBe(a.tenantId);
    expect(sortedPermissions(context.permissions)).toEqual(
      sortedPermissions(ROLE_PERMISSIONS.tenant_owner),
    );
    // Owner-only capabilities are the point of the role.
    await expectAllowed(context, 'tenant.close');
    await expectAllowed(context, 'tenant.ownership.transfer');
    await expectAllowed(context, 'tenant.workspaces.admin_all');
    await expectAllowed(context, 'tenant.audit.read');
    // Nothing from the platform namespace is in an owner's set (AUD-198).
    expect([...context.permissions].filter((p) => PERMISSION_SCOPE[p] === 'platform')).toEqual([]);
  });

  it('P4-RBAC-152 a tenant administrator runs the tenant but cannot close it', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('admin'), a.tenantId);

    await expectAllowed(context, 'tenant.update');
    await expectAllowed(context, 'tenant.members.update_role');
    await expectAllowed(context, 'tenant.members.remove');
    await expectDenied(context, 'tenant.close', 'missing_permission');
  });

  it('P4-RBAC-153 a tenant administrator cannot transfer ownership', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('admin'), a.tenantId);
    await expectDenied(context, 'tenant.ownership.transfer', 'missing_permission');
  });

  it('P4-RBAC-154 a tenant member cannot change another member role', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('member'), a.tenantId);

    // Reading the member list is granted; changing a role is not.
    await expectAllowed(context, 'tenant.members.read');
    await expectDenied(context, 'tenant.members.update_role', 'missing_permission');
    await expectDenied(context, 'tenant.members.remove', 'missing_permission');
  });

  // ── Workspace resolution ─────────────────────────────────────────────────────

  it('P4-RBAC-155 a workspace administrator is allowed inside its workspace', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('wsAdmin'), a.tenantId);
    const workspace = await authorization.resolveWorkspaceContext(tenant, a.workspaceOne);

    expect(workspace.kind).toBe('workspace');
    expect(workspace.workspaceId).toBe(a.workspaceOne);
    expect(workspace.workspaceRole).toBe('workspace_admin');
    expect(workspace.tenantId).toBe(a.tenantId);
    await expectAllowed(workspace, 'workspace.update');
    await expectAllowed(workspace, 'workspace.members.update_role');
    // A workspace role confers no tenant authority, and `tenantAdmin` here is `tenant_member`.
    await expectDenied(workspace, 'tenant.members.update_role', 'missing_permission');
  });

  it('P4-RBAC-156 a workspace administrator is denied in another workspace of the same tenant', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('wsAdmin'), a.tenantId);
    const error = await refusal(() =>
      authorization.resolveWorkspaceContext(tenant, a.workspaceTwo),
    );
    assertRefusal(error, { kind: 'workspaceDenied', reason: 'workspace_membership_required' });
  });

  it('P4-RBAC-157 a tenant administrator administers every workspace without a membership', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('admin'), a.tenantId);
    const workspace = await authorization.resolveWorkspaceContext(tenant, a.workspaceTwo);

    // No workspace_memberships row exists for this user anywhere in tenant A.
    expect(workspace.workspaceRole).toBeNull();
    for (const permission of WORKSPACE_SCOPE_PERMISSIONS) {
      await expectAllowed(workspace, permission);
    }
  });

  it('P4-RBAC-158 a workspace viewer is denied writes', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('viewer'), a.tenantId);
    const workspace = await authorization.resolveWorkspaceContext(tenant, a.workspaceOne);

    expect(workspace.workspaceRole).toBe('workspace_viewer');
    await expectAllowed(workspace, 'workspace.read');
    await expectDenied(workspace, 'workspace.update', 'missing_permission');
    await expectDenied(workspace, 'workspace.members.invite', 'missing_permission');
    await expectDenied(workspace, 'workspace.delete_request', 'missing_permission');
  });

  it('P4-RBAC-159 a workspace context answers tenant questions from the tenant membership', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('viewer'), a.tenantId);
    const workspace = await authorization.resolveWorkspaceContext(tenant, a.workspaceOne);

    // tenant_member grants tenant.read, so the workspace context may read the tenant it is in.
    await expectAllowed(workspace, 'tenant.read');
    // The workspace role grants nothing at tenant level.
    await expectDenied(workspace, 'tenant.close', 'missing_permission');
  });

  it('P4-RLS-180/P5-065 a workspace in another tenant is refused while tenant A is active', async () => {
    const a = tenantGraph('a');
    const b = tenantGraph('b');
    const tenant = await authorization.resolveTenantContext(userId('owner'), a.tenantId);

    const error = await refusal(() =>
      authorization.resolveWorkspaceContext(tenant, b.workspaceOne),
    );
    // The same answer a workspace id that does not exist gives, so a caller cannot probe for
    // workspace ids between tenants.
    assertRefusal(error, { kind: 'workspaceNotFound', reason: 'workspace_not_found' });

    const unknown = await refusal(() =>
      authorization.resolveWorkspaceContext(tenant, randomUUID()),
    );
    assertRefusal(unknown, { kind: 'workspaceNotFound', reason: 'workspace_not_found' });
  });

  it('P4-RLS-186 a mismatched (tenant_id, workspace_id) pair can never yield a membership row', async () => {
    const a = tenantGraph('a');
    const b = tenantGraph('b');
    const client = await database.connect();
    try {
      const observed = await withTransaction(
        client,
        { userId: userId('owner'), tenantId: a.tenantId },
        async (tx) => ({
          // Tenant A's workspace, tenant B's id: the pair does not exist...
          mismatched: await tx.query<{ n: number }>(
            `select count(*)::int as n from workspace_memberships
             where workspace_id = $1 and tenant_id = $2`,
            [a.workspaceOne, b.tenantId],
          ),
          // ...and nothing in tenant B is visible from tenant A at all.
          foreignWorkspace: await tx.query<{ n: number }>(
            `select count(*)::int as n from workspace_memberships where workspace_id = $1`,
            [b.workspaceOne],
          ),
        }),
      );
      expect(observed.mismatched.rows).toEqual([{ n: 0 }]);
      expect(observed.foreignWorkspace.rows).toEqual([{ n: 0 }]);

      // Writing such a row is refused by the policy, which is what keeps the pair
      // unrepresentable rather than merely discouraged.
      const writeRefusal = await refusal(() =>
        withTransaction(client, { userId: userId('owner'), tenantId: a.tenantId }, async (tx) => {
          await tx.query(
            `insert into workspace_memberships (tenant_id, workspace_id, user_id, role_id)
             values ($1, $2, $3, 'workspace_admin')`,
            [b.tenantId, a.workspaceOne, userId('member')],
          );
        }),
      );
      expect(writeRefusal).toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
  });

  it('P4-RLS-190 direct SQL cannot enumerate other tenants through self-visibility', async () => {
    const a = tenantGraph('a');
    const b = tenantGraph('b');
    const client = await database.connect();
    try {
      const seen = await withTransaction(
        client,
        { userId: userId('owner'), tenantId: null },
        async (tx) => ({
          memberships: await tx.query<{ tenant_id: string }>(
            'select tenant_id from tenant_memberships',
          ),
          tenants: await tx.query<{ id: string }>('select id from tenants'),
        }),
      );

      // A user's own membership is visible without a tenant context — that is what makes tenant
      // selection possible — but it is not a directory of the platform's tenants.
      expect(seen.memberships.rows.map((row) => row.tenant_id)).toEqual([a.tenantId]);
      expect(seen.tenants.rows.map((row) => row.id)).toEqual([a.tenantId]);
      expect(seen.memberships.rows.map((row) => row.tenant_id)).not.toContain(b.tenantId);
    } finally {
      client.release();
    }
  });

  // ── Two tenants, two roles, one user ────────────────────────────────────────

  it('P4-RBAC-164 one user with different roles in two tenants evaluates independently', async () => {
    const a = tenantGraph('a');
    const b = tenantGraph('b');
    const contextA = await authorization.resolveTenantContext(userId('dualTenant'), a.tenantId);
    const contextB = await authorization.resolveTenantContext(userId('dualTenant'), b.tenantId);

    expect(contextA.tenantRole).toBe('tenant_admin');
    expect(contextB.tenantRole).toBe('tenant_owner');
    expect(contextA.tenantId).not.toBe(contextB.tenantId);

    // The right granted by tenant B's role is not available in tenant A…
    await expectDenied(contextA, 'tenant.ownership.transfer', 'missing_permission');
    await expectAllowed(contextB, 'tenant.ownership.transfer');
    // …and the two permission sets are genuinely different objects.
    expect(sortedPermissions(contextA.permissions)).not.toEqual(
      sortedPermissions(contextB.permissions),
    );
  });

  it('P4-RBAC-165/P5-069 one user with different workspace roles in one tenant evaluates independently', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('dualWorkspace'), a.tenantId);
    const administered = await authorization.resolveWorkspaceContext(tenant, a.workspaceOne);
    const observed = await authorization.resolveWorkspaceContext(tenant, a.workspaceTwo);

    expect(administered.workspaceRole).toBe('workspace_admin');
    expect(observed.workspaceRole).toBe('workspace_viewer');

    await expectAllowed(administered, 'workspace.members.update_role');
    await expectDenied(observed, 'workspace.members.update_role', 'missing_permission');
    await expectAllowed(observed, 'workspace.read');
  });

  // ── Platform staff separation ───────────────────────────────────────────────

  it('P4-RBAC-160 platform staff authority is resolved from its own table', async () => {
    const platform = await authorization.resolvePlatformStaff(platformStaffUserId);

    expect(platform.kind).toBe('platform');
    expect(platform.platformRole).toBe('platform_support_readonly');
    expect(sortedPermissions(platform.permissions)).toEqual(
      sortedPermissions(ROLE_PERMISSIONS.platform_support_readonly),
    );
    await expectAllowed(platform, 'platform.tenants.read');
    await expectAllowed(platform, 'platform.operations.read');
    // Least privilege inside the namespace: support cannot read the staff list or configure.
    await expectDenied(platform, 'platform.staff.read', 'missing_permission');
    await expectDenied(platform, 'platform.config.manage', 'missing_permission');
    // A staff member holds no tenant authority, in any tenant.
    await expectDenied(platform, 'tenant.read', 'scope_mismatch');
    await expectDenied(platform, 'workspace.read', 'scope_mismatch');
  });

  it('P4-RBAC-161 a staff member is not a tenant member, and vice versa', async () => {
    // The staff account holds no membership anywhere.
    const error = await refusal(() => authorization.resolveTenantContext(platformStaffUserId));
    assertRefusal(error, { kind: 'membership', reason: 'no_membership' });

    // An owner is not staff.
    const ownerError = await refusal(() => authorization.resolvePlatformStaff(userId('owner')));
    assertRefusal(ownerError, { kind: 'denied', reason: 'not_platform_staff' });
  });

  it('P4-AUD-198 a tenant owner cannot reach platform administration', async () => {
    const a = tenantGraph('a');
    const owner = await authorization.resolveTenantContext(userId('owner'), a.tenantId);

    // The owner holds every tenant permission, so this is the strongest possible counter-example.
    expect(owner.permissions.size).toBe(ROLE_PERMISSIONS.tenant_owner.length);
    for (const permission of PERMISSIONS.filter((p) => PERMISSION_SCOPE[p] === 'platform')) {
      await expectDenied(owner, permission, 'scope_mismatch');
    }
  });

  it('P4-RBAC-163 the application role cannot grant itself platform staff status', async () => {
    // 0004 revoked INSERT/UPDATE/DELETE on platform_staff_memberships from the runtime role, so
    // this is refused by the database, not by the service layer.
    const error = await refusal(() =>
      database.query(
        `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
        [userId('owner')],
      ),
    );
    expect(error).toMatchObject({ code: '42501' });

    // The same is true of the catalogue itself: privilege drift is not one INSERT away.
    const roleError = await refusal(() =>
      database.query(
        `insert into role_permissions (role_id, permission_key) values ('tenant_member', 'tenant.close')`,
      ),
    );
    expect(roleError).toMatchObject({ code: '42501' });

    // And the owner really did not gain staff authority.
    const platformError = await refusal(() => authorization.resolvePlatformStaff(userId('owner')));
    assertRefusal(platformError, { kind: 'denied', reason: 'not_platform_staff' });
  });

  // ── Revocation and staleness ────────────────────────────────────────────────

  it('P4-RBAC-166/P5-216 a revoked tenant membership is denied on an existing session', async () => {
    const a = tenantGraph('a');
    const revokedUserId = userId('revoked');

    // The session exists and is live both before and after the revocation: nothing re-authenticates.
    const liveSessions = async (): Promise<number> => {
      const rows = await database.query<{ n: number }>(
        `select count(*)::int as n from auth_sessions where user_id = $1 and revoked_at is null`,
        [revokedUserId],
      );
      return rows.rows[0]?.n ?? -1;
    };
    expect(await liveSessions()).toBe(1);

    // Before: the membership is active and the workspace role is honoured.
    const before = await authorization.resolveTenantContext(revokedUserId, a.tenantId);
    await expectAllowed(before, 'tenant.read');

    const client = await database.connect();
    try {
      await withTransaction(client, { userId: revokedUserId, tenantId: a.tenantId }, async (tx) => {
        await tx.query(
          `update tenant_memberships set status = 'suspended', updated_at = now()
           where tenant_id = $1 and user_id = $2`,
          [a.tenantId, revokedUserId],
        );
      });
    } finally {
      client.release();
    }

    expect(await liveSessions()).toBe(1);
    const error = await refusal(() =>
      authorization.resolveTenantContext(revokedUserId, a.tenantId),
    );
    assertRefusal(error, { kind: 'membership', reason: 'membership_suspended' });

    // Without a selector the caller now has no active membership at all.
    const noSelector = await refusal(() => authorization.resolveTenantContext(revokedUserId));
    assertRefusal(noSelector, { kind: 'membership', reason: 'membership_suspended' });
  });

  it('P4-RBAC-167/P5-067 two simultaneous reads during a role change never see a revoked grant', async () => {
    const a = tenantGraph('a');
    const changedUserId = userId('changed');
    const permission = 'tenant.members.update_role';

    // The user starts as tenant_admin, which holds the permission.
    const before = await authorization.resolveTenantContext(changedUserId, a.tenantId);
    await expectAllowed(before, permission);

    // Open a role change on one connection and leave it uncommitted.
    const writer = await database.connect();
    try {
      await writer.query('begin');
      await writer.query(`select set_config($1, $2, true), set_config($3, $4, true)`, [
        SCOPE_SETTING_KEYS.userId,
        changedUserId,
        SCOPE_SETTING_KEYS.tenantId,
        a.tenantId,
      ]);
      await writer.query(
        `update tenant_memberships set role_id = 'tenant_member', updated_at = now()
         where tenant_id = $1 and user_id = $2`,
        [a.tenantId, changedUserId],
      );

      // Two reads taken while the change is *not yet committed* see the committed role. This is
      // the documented MVCC behaviour, not staleness: the change had not happened yet.
      const during = await Promise.all(
        [0, 1].map(async () => authorization.resolveTenantContext(changedUserId, a.tenantId)),
      );
      for (const context of during) {
        expect(context.tenantRole).toBe('tenant_admin');
        await expectAllowed(context, permission);
      }

      await writer.query('commit');
    } finally {
      writer.release();
    }

    // After the commit, two simultaneous reads both reflect the new role: there is no cache to
    // go stale and no window in which a revoked grant is still reported.
    const after = await Promise.all(
      [0, 1].map(async () => authorization.resolveTenantContext(changedUserId, a.tenantId)),
    );
    for (const context of after) {
      expect(context.tenantRole).toBe('tenant_member');
      await expectDenied(context, permission, 'missing_permission');
    }
  });

  // ── Denials are recorded ────────────────────────────────────────────────────

  it('P4-RBAC-168 an unknown permission is denied and recorded', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('owner'), a.tenantId);

    await expectDenied(context, 'tenant.destroy_everything', 'unknown_permission');

    // Read back inside the tenant's scope: the audit policy hides these rows from anyone else,
    // which is itself part of the contract.
    const client = await database.connect();
    try {
      const rows = await withTransaction(
        client,
        { userId: userId('owner'), tenantId: a.tenantId },
        async (tx) =>
          (
            await tx.query<{ action: string; outcome: string; metadata: unknown }>(
              `select action, outcome, metadata from audit_events
               where action = $1 and target_id = $2
               order by occurred_at desc limit 1`,
              [DENIAL_AUDIT_ACTION, 'tenant.destroy_everything'],
            )
          ).rows,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.outcome).toBe('denied');
      expect(rows[0]?.metadata).toMatchObject({
        permission: 'tenant.destroy_everything',
        permissionScope: 'unknown',
        reason: 'unknown_permission',
      });
    } finally {
      client.release();
    }
  });

  it('P4-RBAC-170 a denial is recorded with the action and reason, and no personal data', async () => {
    const a = tenantGraph('a');
    const context = await authorization.resolveTenantContext(userId('member'), a.tenantId);
    await expectDenied(context, 'tenant.members.update_role', 'missing_permission');

    const client = await database.connect();
    try {
      const rows = await withTransaction(
        client,
        { userId: userId('member'), tenantId: a.tenantId },
        async (tx) =>
          (
            await tx.query<{
              action: string;
              outcome: string;
              target_type: string;
              target_id: string;
              actor_id: string;
              metadata: Record<string, unknown>;
            }>(
              `select action, outcome, target_type, target_id, actor_id, metadata
               from audit_events
               where action = $1 and actor_id = $2
               order by occurred_at desc limit 1`,
              [DENIAL_AUDIT_ACTION, userId('member')],
            )
          ).rows,
      );

      expect(rows).toHaveLength(1);
      const event = rows[0];
      expect(event).toMatchObject({
        action: DENIAL_AUDIT_ACTION,
        outcome: 'denied',
        target_type: 'permission',
        target_id: 'tenant.members.update_role',
        metadata: {
          permission: 'tenant.members.update_role',
          permissionScope: 'tenant',
          reason: 'missing_permission',
        },
      });

      // No personal data: not the address, not the display name, nothing free-form.
      const serialised = JSON.stringify(event);
      expect(serialised).not.toContain('@example.test');
      expect(serialised.toLowerCase()).not.toContain('email');
      expect(Object.keys(event?.metadata ?? {}).sort()).toEqual([
        'permission',
        'permissionScope',
        'reason',
      ]);
    } finally {
      client.release();
    }
  });

  it('P4-RBAC-169 a permission set that the catalogue cannot reconcile fails closed', async () => {
    const a = tenantGraph('a');
    // A fabricated context: a tenant member claiming an owner-only permission. Nothing in the
    // service can produce this, which is exactly why asking with it must be refused.
    const fabricated = createTenantContext({
      userId: userId('member'),
      tenantId: a.tenantId,
      tenantRole: 'tenant_member',
      permissions: ['tenant.close'],
    });

    expect(fabricated.permissions.has('tenant.close')).toBe(true);
    await expectDenied(fabricated, 'tenant.close', 'catalogue_unavailable');
    await expectDenied(fabricated, 'tenant.read', 'catalogue_unavailable');
  });

  // ── Catalogue drift ─────────────────────────────────────────────────────────

  it('P4-RBAC-162 the TypeScript catalogue and the seeded rows agree in both directions', async () => {
    const client = await database.connect();
    try {
      const seeded = await withTransaction(
        client,
        { userId: userId('owner'), tenantId: null },
        async (tx) => ({
          permissions: await tx.query<{ key: string; scope: string }>(
            'select key, scope from permissions',
          ),
          roles: await tx.query<{ id: string; scope: string }>('select id, scope from roles'),
          grants: await tx.query<{ role_id: string; permission_key: string }>(
            'select role_id, permission_key from role_permissions',
          ),
        }),
      );

      // Permissions, including the scope each is evaluated in.
      expect(
        sortedPermissions(seeded.permissions.rows.map((row) => row.key as Permission)),
      ).toEqual(sortedPermissions(PERMISSIONS));
      for (const row of seeded.permissions.rows) {
        expect({ key: row.key, scope: row.scope }).toEqual({
          key: row.key,
          scope: PERMISSION_SCOPE[row.key as Permission],
        });
      }

      // Roles, and the namespace each lives in.
      expect([...seeded.roles.rows.map((row) => row.id)].sort()).toEqual([...ROLE_IDS].sort());
      // 0003 seeds 28; 0010 adds the three `platform.templates.*` keys and 0011 the four
      // `platform.ai.*` keys; 0013 the seven `*.billing.*` keys.
      expect(seeded.permissions.rows.length).toBe(42);

      // Grants, as a whole: one missing or extra row fails this comparison.
      const seededGrants = new Map<string, Permission[]>();
      for (const row of seeded.grants.rows) {
        const existing = seededGrants.get(row.role_id) ?? [];
        existing.push(row.permission_key as Permission);
        seededGrants.set(row.role_id, existing);
      }
      for (const role of ROLE_IDS) {
        expect(sortedPermissions(seededGrants.get(role) ?? [])).toEqual(
          sortedPermissions(ROLE_PERMISSIONS[role]),
        );
      }
    } finally {
      client.release();
    }
  });

  // ── A workspace archived or suspended by an administrator ────────────────────

  it('P4-RBAC-159/P5-063 an archived workspace stays readable and a suspended one is refused', async () => {
    const a = tenantGraph('a');
    const tenant = await authorization.resolveTenantContext(userId('owner'), a.tenantId);
    const client = await database.connect();
    try {
      await withTransaction(
        client,
        { userId: userId('owner'), tenantId: a.tenantId },
        async (tx) => {
          await tx.query(
            `update workspaces set status = 'archived', archived_at = now() where id = $1`,
            [a.workspaceTwo],
          );
        },
      );
      const archived = await authorization.resolveWorkspaceContext(tenant, a.workspaceTwo);
      expect(archived.workspaceStatus).toBe('archived');

      await withTransaction(
        client,
        { userId: userId('owner'), tenantId: a.tenantId },
        async (tx) => {
          // The check constraint pairs `status` with `archived_at`, so both move together.
          await tx.query(
            `update workspaces set status = 'suspended', archived_at = null where id = $1`,
            [a.workspaceTwo],
          );
        },
      );
      const error = await refusal(() =>
        authorization.resolveWorkspaceContext(tenant, a.workspaceTwo),
      );
      expect(error).toBeInstanceOf(WorkspaceAccessDeniedError);
      expect(error).toMatchObject({ reason: 'workspace_suspended' });

      // Leave the workspace usable for the rest of the file.
      await withTransaction(
        client,
        { userId: userId('owner'), tenantId: a.tenantId },
        async (tx) => {
          await tx.query(`update workspaces set status = 'active' where id = $1`, [a.workspaceTwo]);
        },
      );
    } finally {
      client.release();
    }
  });

  it('P4-RBAC-152 a suspended tenant is refused even though the membership is active', async () => {
    const c = tenantGraph('c');
    // The reason proves the ordering: a membership row WAS found and selected, and it is the
    // tenant's own status that refuses. An inactive tenant is never a usable context.
    const error = await refusal(() =>
      authorization.resolveTenantContext(userId('suspendedMember'), c.tenantId),
    );
    expect(error).toBeInstanceOf(AuthorizationDeniedError);
    expect(error).toMatchObject({ reason: 'tenant_not_active' });
    expect(mapExceptionToError(error)).toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Without a selector it is the same story: one active membership, and the tenant refuses.
    const noSelector = await refusal(() =>
      authorization.resolveTenantContext(userId('suspendedMember')),
    );
    expect(noSelector).toMatchObject({ reason: 'tenant_not_active' });
  });

  it('P4-RBAC-169 the catalogue refusal is a dependency failure, not a permission denial', () => {
    // RBAC-169's contract is a 503: the answer could not be established, so nothing is allowed
    // and nothing is attributed to the caller. RBAC-168's denial is a 403. They must not be
    // conflated, because one is an incident and the other is a policy decision.
    const catalogueFailure = mapExceptionToError(new CatalogueUnavailableError('unknown_role'));
    expect(catalogueFailure).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service temporarily unavailable',
    });
    // The reason stays server-side: a 5xx body carries no `details` at all, so an operator
    // reading logs gets the cause and a client learns nothing about the catalogue's internals.
    expect(catalogueFailure.details).toBeUndefined();

    // The same refusal as a 403 would have carried its reason; this is the difference.
    const denial = mapExceptionToError(new AuthorizationDeniedError('missing_permission'));
    expect(denial).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      details: [{ path: 'permission', message: 'missing_permission' }],
    });
  });
});
