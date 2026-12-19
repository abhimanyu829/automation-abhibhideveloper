import { HttpException, type ExecutionContext, type Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { mapExceptionToError, type MappedError } from '../../src/common/filters/exception-mapper';
import {
  AuthorizationDeniedError,
  MembershipRequiredError,
  StepUpRequiredError,
  UnauthenticatedError,
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError,
} from '../../src/authorization/authorization.errors';
import type {
  AuthorizationEvaluator,
  DenialActor,
} from '../../src/authorization/authorization.service';
import {
  createPlatformContext,
  createTenantContext,
  createWorkspaceContext,
  evaluatePermission,
  isPlatformContext,
  isTenantContext,
  isWorkspaceContext,
  type PlatformContext,
  type TenantContext,
  type WorkspaceContext,
} from '../../src/authorization/contexts';
import {
  PlatformStaff,
  RequirePermission,
  TenantScoped,
  readRequiredPermissions,
} from '../../src/authorization/decorators';
import { PermissionGuard } from '../../src/authorization/guards/permission.guard';
import { TenantGuard } from '../../src/authorization/guards/tenant.guard';
import {
  PERMISSIONS,
  PERMISSION_SCOPES,
  PERMISSION_SCOPE,
  PLATFORM_ROLES,
  ROLE_IDS,
  ROLE_PERMISSIONS,
  TENANT_ADMINISTERS_ALL_WORKSPACES,
  TENANT_ROLES,
  WORKSPACE_ROLES,
  WORKSPACE_SCOPE_PERMISSIONS,
  isPermission,
  permissionsForRole,
  roleScopeOf,
  type Permission,
} from '../../src/authorization/permissions';

/**
 * The authorization *rules*, exercised without a database.
 *
 * These are the assertions that must never be wrong: what the catalogue contains, which
 * namespace may answer which permission, and what a denial says. The database-backed half —
 * memberships, tenancy, row-level security — is proved in
 * `test/integration/authorization.test.ts`, which carries the same gate identifiers.
 *
 * A rule that only a live database can contradict (a role's seeded grants) is covered here
 * structurally and there literally: this file pins the catalogue, the integration file
 * compares it against `permissions` / `role_permissions` row by row.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT_ID = '44444444-4444-4444-8444-444444444444';
const WORKSPACE_ID = '55555555-5555-4555-8555-555555555555';
const STAFF_ID = '66666666-6666-4666-8666-666666666666';

/**
 * The catalogue as migrations 0003 and 0006 seed it.
 *
 * Written out here as literal data on purpose: this test is the thing that fails when the
 * code and the migration disagree about what a role means, so it must not derive its
 * expectation from the code under test.
 */
const SEEDED_ROLE_GRANTS: Readonly<Record<string, readonly string[]>> = {
  tenant_owner: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'tenant.audit.read',
    'tenant.billing.manage',
    'tenant.billing.read',
    'tenant.close',
    'tenant.members.invite',
    'tenant.members.read',
    'tenant.members.remove',
    'tenant.members.update_role',
    'tenant.ownership.transfer',
    'tenant.read',
    'tenant.update',
    'tenant.workspaces.admin_all',
    'workspace.create',
    'workspace.delete_request',
  ],
  tenant_admin: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'tenant.audit.read',
    'tenant.billing.manage',
    'tenant.billing.read',
    'tenant.members.invite',
    'tenant.members.read',
    'tenant.members.remove',
    'tenant.members.update_role',
    'tenant.read',
    'tenant.update',
    'tenant.workspaces.admin_all',
    'workspace.create',
    'workspace.delete_request',
  ],
  tenant_member: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'tenant.members.read',
    'tenant.read',
  ],
  workspace_admin: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'workspace.archive',
    'workspace.delete_request',
    'workspace.members.invite',
    'workspace.members.read',
    'workspace.members.remove',
    'workspace.members.update_role',
    'workspace.read',
    'workspace.restore',
    'workspace.update',
  ],
  workspace_editor: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'workspace.members.read',
    'workspace.read',
    'workspace.update',
  ],
  workspace_operator: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'workspace.read',
  ],
  workspace_viewer: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'workspace.read',
  ],
  platform_super_admin: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'platform.config.manage',
    'platform.operations.read',
    'platform.staff.manage',
    'platform.staff.read',
    'platform.tenants.read',
    'platform.templates.draft.manage',
    'platform.templates.publish',
    'platform.templates.read',
    'platform.ai.providers.manage',
    'platform.ai.models.manage',
    'platform.ai.policies.manage',
    'platform.ai.usage.read',
    'platform.billing.plans.read',
    'platform.billing.plans.manage',
    'platform.billing.plans.publish',
    'platform.billing.subscriptions.read',
    'platform.billing.subscriptions.manage',
  ],
  platform_support_readonly: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'platform.operations.read',
    'platform.tenants.read',
    'platform.templates.read',
    'platform.ai.usage.read',
    'platform.billing.plans.read',
    'platform.billing.subscriptions.read',
  ],
  platform_operations: [
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
    'platform.operations.read',
    'platform.templates.read',
    'platform.ai.usage.read',
    'platform.billing.subscriptions.read',
  ],
};

/**
 * The seeded permissions, in the order the migrations insert them.
 *
 * 0003 inserts 28; 0010 adds the three `platform.templates.*` keys and 0011 adds the four
 * `platform.ai.*` keys, so the fixture grows with each migration. This list is the independent copy the
 * catalogue is checked against — editing it is only legitimate because 0010 and 0011 really did insert
 * these keys.
 */
const SEEDED_PERMISSIONS: readonly string[] = [
  'tenant.read',
  'tenant.update',
  'tenant.close',
  'tenant.members.read',
  'tenant.members.invite',
  'tenant.members.update_role',
  'tenant.members.remove',
  'tenant.ownership.transfer',
  'tenant.workspaces.admin_all',
  'tenant.audit.read',
  'workspace.create',
  'workspace.read',
  'workspace.update',
  'workspace.archive',
  'workspace.restore',
  'workspace.delete_request',
  'workspace.members.read',
  'workspace.members.invite',
  'workspace.members.update_role',
  'workspace.members.remove',
  'account.security.manage',
  'account.sessions.read',
  'account.sessions.revoke',
  'platform.staff.read',
  'platform.staff.manage',
  'platform.tenants.read',
  'platform.operations.read',
  'platform.config.manage',
  'platform.templates.read',
  'platform.templates.draft.manage',
  'platform.templates.publish',
  'platform.ai.providers.manage',
  'platform.ai.models.manage',
  'platform.ai.policies.manage',
  'platform.ai.usage.read',
  'tenant.billing.read',
  'tenant.billing.manage',
  'platform.billing.plans.read',
  'platform.billing.plans.manage',
  'platform.billing.plans.publish',
  'platform.billing.subscriptions.read',
  'platform.billing.subscriptions.manage',
];

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function tenantOwnerContext(userId = USER_ID): TenantContext {
  return createTenantContext({
    userId,
    tenantId: TENANT_ID,
    tenantRole: 'tenant_owner',
    permissions: ROLE_PERMISSIONS.tenant_owner,
  });
}

function tenantMemberContext(userId = USER_ID): TenantContext {
  return createTenantContext({
    userId,
    tenantId: TENANT_ID,
    tenantRole: 'tenant_member',
    permissions: ROLE_PERMISSIONS.tenant_member,
  });
}

function viewerWorkspaceContext(): WorkspaceContext {
  return createWorkspaceContext({
    userId: USER_ID,
    tenantId: TENANT_ID,
    workspaceId: WORKSPACE_ID,
    tenantRole: 'tenant_member',
    tenantPermissions: ROLE_PERMISSIONS.tenant_member,
    workspaceRole: 'workspace_viewer',
    workspaceStatus: 'active',
  });
}

function supportStaffContext(): PlatformContext {
  return createPlatformContext({
    userId: STAFF_ID,
    platformRole: 'platform_support_readonly',
    permissions: ROLE_PERMISSIONS.platform_support_readonly,
  });
}

describe('permission catalogue (P4-RBAC)', () => {
  it('P4-RBAC-162 (unit) the catalogue mirrors the seeded permissions exactly', () => {
    expect(sorted(PERMISSIONS)).toEqual(sorted(SEEDED_PERMISSIONS));
    // 35 distinct keys: a duplicate would halve the meaning of one of them.
    expect(new Set(PERMISSIONS).size).toBe(SEEDED_PERMISSIONS.length);
    for (const permission of PERMISSIONS) {
      expect(permission).toMatch(/^[a-z][a-z0-9_.]*$/u);
      expect(PERMISSION_SCOPE[permission]).toBeDefined();
    }
    // Every scope is populated, and together they are the whole catalogue: no permission can
    // hide in a scope nobody evaluates.
    const fromScopes = PERMISSION_SCOPES.flatMap((scope) =>
      PERMISSIONS.filter((permission) => PERMISSION_SCOPE[permission] === scope),
    );
    expect(sorted(fromScopes)).toEqual(sorted(PERMISSIONS));
  });

  it('P4-RBAC-162 (unit) the role map mirrors the seeded grants exactly', () => {
    expect(sorted(ROLE_IDS)).toEqual(sorted(Object.keys(SEEDED_ROLE_GRANTS)));
    for (const role of ROLE_IDS) {
      const expected = SEEDED_ROLE_GRANTS[role];
      expect(expected, `test data is missing ${role}`).toBeDefined();
      expect(sorted(permissionsForRole(role))).toEqual(sorted(expected ?? []));
    }
  });

  it('P4-RBAC-160 (unit) no role holds a permission from another namespace', () => {
    for (const role of TENANT_ROLES) {
      const grants = permissionsForRole(role);
      expect(grants.filter((permission) => PERMISSION_SCOPE[permission] === 'platform')).toEqual(
        [],
      );
    }
    for (const role of WORKSPACE_ROLES) {
      const grants = permissionsForRole(role);
      expect(grants.filter((permission) => PERMISSION_SCOPE[permission] === 'platform')).toEqual(
        [],
      );
      expect(grants.filter((permission) => PERMISSION_SCOPE[permission] === 'tenant')).toEqual([]);
    }
    for (const role of PLATFORM_ROLES) {
      const grants = permissionsForRole(role);
      expect(
        grants.filter(
          (permission) =>
            PERMISSION_SCOPE[permission] === 'tenant' ||
            PERMISSION_SCOPE[permission] === 'workspace',
        ),
      ).toEqual([]);
    }
  });

  it('P4-RBAC-162 (unit) every role has a namespace, and every namespace has roles', () => {
    for (const role of TENANT_ROLES) {
      expect(roleScopeOf(role)).toBe('tenant');
    }
    for (const role of WORKSPACE_ROLES) {
      expect(roleScopeOf(role)).toBe('workspace');
    }
    for (const role of PLATFORM_ROLES) {
      expect(roleScopeOf(role)).toBe('platform');
    }
    // The admin_all expansion set is exactly the workspace-scope catalogue.
    expect(sorted(WORKSPACE_SCOPE_PERMISSIONS)).toEqual(
      sorted(PERMISSIONS.filter((permission) => PERMISSION_SCOPE[permission] === 'workspace')),
    );
    expect(isPermission(TENANT_ADMINISTERS_ALL_WORKSPACES)).toBe(true);
  });
});

describe('permission evaluation (P4-RBAC)', () => {
  it('P4-RBAC-151 (unit) a tenant owner is allowed everything the owner role grants', () => {
    const context = tenantOwnerContext();
    for (const permission of ROLE_PERMISSIONS.tenant_owner) {
      expect(evaluatePermission(context, permission)).toEqual({ ok: true });
    }
    // And exactly that: the set is the role's grants, not a superset with a platform gift.
    expect(sorted(context.permissions)).toEqual(sorted(SEEDED_ROLE_GRANTS.tenant_owner ?? []));
    expect([...context.permissions].filter((p) => PERMISSION_SCOPE[p] === 'platform')).toEqual([]);
  });

  it('P4-RBAC-168 (unit) an unknown permission is denied rather than ignored', () => {
    expect(evaluatePermission(tenantOwnerContext(), 'tenant.destroy_everything')).toEqual({
      ok: false,
      reason: 'unknown_permission',
    });
    expect(evaluatePermission(tenantOwnerContext(), '')).toEqual({
      ok: false,
      reason: 'unknown_permission',
    });
    expect(isPermission('tenant.destroy_everything')).toBe(false);
  });

  it('P4-RBAC-160 (unit) a platform permission is never satisfied by a tenant context', () => {
    const owner = tenantOwnerContext();
    for (const permission of PERMISSIONS.filter(
      (candidate) => PERMISSION_SCOPE[candidate] === 'platform',
    )) {
      expect(evaluatePermission(owner, permission)).toEqual({
        ok: false,
        reason: 'scope_mismatch',
      });
    }
  });

  it('P4-RBAC-160 (unit) a tenant permission is never satisfied by a platform context', () => {
    const staff = supportStaffContext();
    const tenantPermissions = PERMISSIONS.filter(
      (candidate) => PERMISSION_SCOPE[candidate] === 'tenant',
    );
    expect(tenantPermissions.length).toBeGreaterThan(0);
    for (const permission of tenantPermissions) {
      expect(evaluatePermission(staff, permission)).toEqual({
        ok: false,
        reason: 'scope_mismatch',
      });
    }
    // Nor a workspace permission: staff authority is not workspace authority either.
    expect(evaluatePermission(staff, 'workspace.read')).toEqual({
      ok: false,
      reason: 'scope_mismatch',
    });
    // What it does hold, it holds.
    expect(evaluatePermission(staff, 'platform.tenants.read')).toEqual({ ok: true });
    expect(evaluatePermission(staff, 'platform.staff.manage')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
  });

  it('P4-RBAC-154 (unit) a tenant member is denied the write its role does not grant', () => {
    const member = tenantMemberContext();
    expect(evaluatePermission(member, 'tenant.members.read')).toEqual({ ok: true });
    expect(evaluatePermission(member, 'tenant.members.update_role')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
    expect(evaluatePermission(member, 'tenant.close')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
  });

  it('P4-RBAC-158 (unit) a workspace viewer is denied every write in its workspace', () => {
    const viewer = viewerWorkspaceContext();
    expect(evaluatePermission(viewer, 'workspace.read')).toEqual({ ok: true });
    for (const permission of [
      'workspace.update',
      'workspace.archive',
      'workspace.members.invite',
      'workspace.members.update_role',
    ] as const) {
      expect(evaluatePermission(viewer, permission)).toEqual({
        ok: false,
        reason: 'missing_permission',
      });
    }
  });

  it('P4-RBAC-157 (unit) tenant.workspaces.admin_all expands to every workspace permission', () => {
    const admin = createTenantContext({
      userId: USER_ID,
      tenantId: TENANT_ID,
      tenantRole: 'tenant_admin',
      permissions: ROLE_PERMISSIONS.tenant_admin,
    });
    const administeredWorkspace = createWorkspaceContext({
      userId: USER_ID,
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      tenantRole: 'tenant_admin',
      tenantPermissions: admin.permissions,
      // No workspace membership at all: the authority comes from the tenant role alone.
      workspaceRole: null,
      workspaceStatus: 'active',
    });

    expect(administeredWorkspace.workspaceRole).toBeNull();
    for (const permission of WORKSPACE_SCOPE_PERMISSIONS) {
      expect(evaluatePermission(administeredWorkspace, permission)).toEqual({ ok: true });
    }
    // A workspace role still only confers what it grants: expansion is not transitive.
    const memberWorkspace = createWorkspaceContext({
      userId: USER_ID,
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      tenantRole: 'tenant_member',
      tenantPermissions: ROLE_PERMISSIONS.tenant_member,
      workspaceRole: 'workspace_viewer',
      workspaceStatus: 'active',
    });
    expect(evaluatePermission(memberWorkspace, 'workspace.update')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
  });

  it('P4-RBAC-159 (unit) a workspace context answers tenant questions from the tenant role', () => {
    const viewer = viewerWorkspaceContext();
    // tenant_member grants tenant.read, so the workspace context may read the tenant it is in…
    expect(evaluatePermission(viewer, 'tenant.read')).toEqual({ ok: true });
    // …but the workspace role cannot lend it anything the tenant role lacks.
    expect(evaluatePermission(viewer, 'tenant.members.update_role')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
  });

  it('P4-RBAC-159 (unit) a workspace permission needs a workspace context', () => {
    const ownerWithoutWorkspace = tenantOwnerContext();
    // The owner holds `workspace.create` from its tenant role, so that one is answerable…
    expect(evaluatePermission(ownerWithoutWorkspace, 'workspace.create')).toEqual({ ok: true });
    // …while a permission only a workspace role can carry is not.
    expect(evaluatePermission(tenantMemberContext(), 'workspace.members.read')).toEqual({
      ok: false,
      reason: 'workspace_context_required',
    });
  });

  it('P4-RBAC-169 (unit) a permission set that the catalogue cannot reconcile fails closed', () => {
    // Exactly the shape a token claim, a stale cache, or a hand-built stub would take:
    // a role that cannot possibly have been granted this permission.
    const fabricated = createTenantContext({
      userId: USER_ID,
      tenantId: TENANT_ID,
      tenantRole: 'tenant_member',
      permissions: ['tenant.close'],
    });
    expect(evaluatePermission(fabricated, 'tenant.close')).toEqual({
      ok: false,
      reason: 'catalogue_unavailable',
    });
    // Even a permission it *does* legitimately hold is denied, because the set as a whole is
    // untrustworthy: reconciling half of it tells us nothing about the other half.
    expect(evaluatePermission(fabricated, 'tenant.read')).toEqual({
      ok: false,
      reason: 'catalogue_unavailable',
    });

    const fabricatedPlatform = createPlatformContext({
      userId: STAFF_ID,
      platformRole: 'platform_operations',
      permissions: ['platform.staff.manage'],
    });
    expect(evaluatePermission(fabricatedPlatform, 'platform.staff.manage')).toEqual({
      ok: false,
      reason: 'catalogue_unavailable',
    });
  });

  it('P4-RBAC-158 (unit) permission sets and contexts are immutable at runtime', () => {
    const context = tenantOwnerContext();
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.permissions)).toBe(true);

    const mutable = context.permissions as Set<Permission>;
    expect(() => mutable.add('tenant.close')).toThrow(/immutable/u);
    expect(() => mutable.delete('tenant.read')).toThrow(/immutable/u);
    expect(() => mutable.clear()).toThrow(/immutable/u);
    // The attempted mutation changed nothing.
    expect(context.permissions.has('tenant.read')).toBe(true);
    expect(context.permissions.size).toBe((SEEDED_ROLE_GRANTS.tenant_owner ?? []).length);

    const workspace = viewerWorkspaceContext();
    expect(Object.isFrozen(workspace.tenantPermissions)).toBe(true);
    expect(() => (workspace.permissions as Set<Permission>).add('workspace.update')).toThrow(
      /immutable/u,
    );

    // Two contexts built from the same role do not share a set, so mutating one (if it were
    // ever possible) could not widen the other.
    expect(tenantOwnerContext().permissions).not.toBe(tenantOwnerContext().permissions);
  });

  it('P4-RBAC-169 (unit) a context whose role is not in its namespace is refused at construction', () => {
    expect(() =>
      createTenantContext({
        userId: USER_ID,
        tenantId: TENANT_ID,
        // A workspace role in a tenant membership: the schema's foreign key allows the row,
        // the service must not.
        tenantRole: 'workspace_admin',
        permissions: [],
      }),
    ).toThrow(/tenant role/u);
    expect(() =>
      createPlatformContext({
        userId: USER_ID,
        platformRole: 'tenant_owner',
        permissions: [],
      }),
    ).toThrow(/platform role/u);
  });

  it('P4-RBAC-159 (unit) context type guards accept only well-formed contexts', () => {
    const tenant = tenantOwnerContext();
    expect(isTenantContext(tenant)).toBe(true);
    expect(isTenantContext({ ...tenant, permissions: [] })).toBe(false);
    expect(isWorkspaceContext(viewerWorkspaceContext())).toBe(true);
    expect(isPlatformContext(supportStaffContext())).toBe(true);
    expect(isPlatformContext(tenant)).toBe(false);
    expect(isTenantContext(null)).toBe(false);
  });
});

// ── Guards ────────────────────────────────────────────────────────────────────────

/**
 * Throwaway controllers whose whole purpose is to carry metadata.
 *
 * Declared with real decorator syntax rather than by calling `RequirePermission()(…)` so the
 * guards read metadata exactly as they would in production, including the handler-wins-over-
 * class rule that `getAllAndOverride` implements.
 */
class TenantWriteController {
  @RequirePermission('tenant.members.update_role')
  changeRole(): void {
    // Unreachable: the guards are invoked directly, as csrf.test.ts does.
  }
}

@TenantScoped()
class WorkspaceReadController {
  @RequirePermission('workspace.members.read')
  list(): void {
    // Unreachable, as above.
  }
}

@PlatformStaff()
class StaffController {
  // A permission the fixture staff role (platform_support_readonly) actually holds, so the
  // positive case proves the platform context was resolved and evaluated rather than trusted.
  @RequirePermission('platform.tenants.read')
  manage(): void {
    // Unreachable, as above.
  }
}

class UnknownPermissionController {
  // `as Permission` is the point: route metadata is read back as `unknown`, so the guard must
  // deny a key the catalogue does not contain instead of trusting the decorator.
  @RequirePermission('workspace.destroy_everything' as Permission)
  run(): void {
    // Unreachable, as above.
  }
}

class ScopedClassController {
  @RequirePermission('tenant.read')
  inherited(): void {
    // Unreachable, as above.
  }
}

class OverridingClassController {
  @RequirePermission('tenant.read')
  inherited(): void {
    // Unreachable, as above.
  }

  @RequirePermission('tenant.members.update_role')
  overridden(): void {
    // Unreachable, as above.
  }
}

class UnscopedController {
  ping(): void {
    // Unreachable, as above.
  }
}

interface RequestStub {
  readonly method?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly params?: Record<string, string>;
  auth?: unknown;
  tenantContext?: TenantContext;
  workspaceContext?: WorkspaceContext;
  platformContext?: PlatformContext;
}

function contextFor(
  request: RequestStub,
  controller: Type<unknown>,
  handler: () => void,
): ExecutionContext {
  const stub = {
    getClass: () => controller,
    getHandler: () => handler,
    getArgs: () => [],
    getArgByIndex: () => undefined,
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
      getNext: () => ({}),
    }),
    switchToRpc: () => {
      throw new Error('the authorization guards only run in an HTTP context');
    },
    switchToWs: () => {
      throw new Error('the authorization guards only run in an HTTP context');
    },
  };
  return stub as unknown as ExecutionContext;
}

function evaluatorWith(contexts: {
  readonly tenant?: TenantContext;
  readonly workspace?: WorkspaceContext;
  readonly platform?: PlatformContext;
}): AuthorizationEvaluator {
  return {
    resolveTenantContext: async () => {
      if (contexts.tenant !== undefined) {
        return contexts.tenant;
      }
      throw new MembershipRequiredError('no_membership');
    },
    resolveWorkspaceContext: async () => {
      if (contexts.workspace !== undefined) {
        return contexts.workspace;
      }
      throw new WorkspaceNotFoundError('workspace_not_found');
    },
    resolvePlatformStaff: async () => {
      if (contexts.platform !== undefined) {
        return contexts.platform;
      }
      throw new AuthorizationDeniedError('not_platform_staff');
    },
    assertPermission: async (context, permission) => {
      const verdict = evaluatePermission(context, permission);
      if (!verdict.ok) {
        throw new AuthorizationDeniedError(verdict.reason);
      }
    },
    denyUnknownPermission: async (_actor: DenialActor, _permission: string): Promise<never> => {
      throw new AuthorizationDeniedError('unknown_permission');
    },
    scopeOf: (permission) => (isPermission(permission) ? PERMISSION_SCOPE[permission] : null),
  };
}

/** Runs a guard invocation and returns the exception it raised. */
async function refusal(run: () => Promise<boolean>): Promise<HttpException> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the guard to refuse the request');
}

/** Resolves the refusal exactly as the API error boundary serialises it. */
function envelopeOf(exception: HttpException): MappedError {
  return mapExceptionToError(exception);
}

const VALID_AUTH = {
  userId: USER_ID,
  sessionId: 'session-1',
  authLevel: 'mfa',
  csrfSecretHash: 'hash',
};

describe('authorization guards (P4-RBAC)', () => {
  const reflector = new Reflector();
  const tenant = tenantOwnerContext();
  const member = tenantMemberContext();
  const viewer = viewerWorkspaceContext();
  const staff = supportStaffContext();

  it('P4-RBAC-151 (unit) the tenant guard resolves and attaches the tenant context', async () => {
    const request: RequestStub = {
      headers: { 'x-tenant-id': TENANT_ID },
      auth: VALID_AUTH,
    };
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant }));
    await expect(
      guard.canActivate(
        contextFor(request, TenantWriteController, TenantWriteController.prototype.changeRole),
      ),
    ).resolves.toBe(true);

    expect(isTenantContext(request.tenantContext)).toBe(true);
    expect(request.workspaceContext).toBeUndefined();
  });

  it('P4-RBAC-160 (unit) an unauthenticated request is refused before anything is resolved', async () => {
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { headers: { 'x-tenant-id': TENANT_ID } },
          TenantWriteController,
          TenantWriteController.prototype.changeRole,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(UnauthenticatedError);
    expect(envelopeOf(exception)).toMatchObject({
      status: 401,
      code: 'UNAUTHENTICATED',
      details: [{ path: 'session', message: 'missing_auth_context' }],
    });
  });

  it('P4-RBAC-160 (unit) a partially populated request.auth is treated as no session', async () => {
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { auth: { userId: USER_ID } },
          TenantWriteController,
          TenantWriteController.prototype.changeRole,
        ),
      ),
    );
    expect(exception).toBeInstanceOf(UnauthenticatedError);
  });

  it('P4-RBAC-160 (unit) an unscoped route is not resolved at all', async () => {
    const request: RequestStub = { headers: {} };
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant }));
    await expect(
      guard.canActivate(contextFor(request, UnscopedController, UnscopedController.prototype.ping)),
    ).resolves.toBe(true);
    expect(request.tenantContext).toBeUndefined();
  });

  it('P4-RBAC-160 (unit) a tenant selector that contradicts the route parameter is refused', async () => {
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          {
            auth: VALID_AUTH,
            headers: { 'x-tenant-id': OTHER_TENANT_ID },
            params: { tenantId: TENANT_ID },
          },
          TenantWriteController,
          TenantWriteController.prototype.changeRole,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(MembershipRequiredError);
    expect(envelopeOf(exception)).toMatchObject({
      status: 403,
      code: 'MEMBERSHIP_REQUIRED',
      details: [{ path: 'tenant', message: 'conflicting_tenant_selector' }],
    });
  });

  it('P4-RBAC-155 (unit) a workspace-scoped requirement resolves the workspace context', async () => {
    const request: RequestStub = {
      auth: VALID_AUTH,
      headers: { 'x-tenant-id': TENANT_ID, 'x-workspace-id': WORKSPACE_ID },
    };
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant, workspace: viewer }));
    await expect(
      guard.canActivate(
        contextFor(request, WorkspaceReadController, WorkspaceReadController.prototype.list),
      ),
    ).resolves.toBe(true);

    expect(isWorkspaceContext(request.workspaceContext)).toBe(true);
    expect(request.workspaceContext?.workspaceId).toBe(WORKSPACE_ID);
    expect(request.tenantContext?.tenantId).toBe(TENANT_ID);
  });

  it('P4-RBAC-155 (unit) a workspace-scoped requirement without a workspace selector is refused', async () => {
    const guard = new TenantGuard(reflector, evaluatorWith({ tenant, workspace: viewer }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { auth: VALID_AUTH, headers: { 'x-tenant-id': TENANT_ID } },
          WorkspaceReadController,
          WorkspaceReadController.prototype.list,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(WorkspaceAccessDeniedError);
    expect(envelopeOf(exception)).toMatchObject({
      code: 'FORBIDDEN',
      details: [{ path: 'workspace', message: 'workspace_selector_required' }],
    });
  });

  it('P4-RBAC-155 (unit) the permission guard denies a permission the role does not hold', async () => {
    const request: RequestStub = { auth: VALID_AUTH, tenantContext: member };
    const guard = new PermissionGuard(reflector, evaluatorWith({ tenant: member }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(request, TenantWriteController, TenantWriteController.prototype.changeRole),
      ),
    );

    expect(exception).toBeInstanceOf(AuthorizationDeniedError);
    expect(envelopeOf(exception)).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      details: [{ path: 'permission', message: 'missing_permission' }],
    });
  });

  it('P4-RBAC-151 (unit) the permission guard allows a permission the role holds', async () => {
    const request: RequestStub = { auth: VALID_AUTH, tenantContext: tenant };
    const guard = new PermissionGuard(reflector, evaluatorWith({ tenant }));
    await expect(
      guard.canActivate(
        contextFor(request, TenantWriteController, TenantWriteController.prototype.changeRole),
      ),
    ).resolves.toBe(true);
  });

  it('P4-RBAC-160 (unit) the permission guard refuses when no context of the required scope exists', async () => {
    // The tenant guard did not run (or ran for a different route): a permission that cannot be
    // evaluated must not pass.
    const guard = new PermissionGuard(reflector, evaluatorWith({}));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { auth: VALID_AUTH },
          TenantWriteController,
          TenantWriteController.prototype.changeRole,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(AuthorizationDeniedError);
    expect(envelopeOf(exception)).toMatchObject({
      details: [{ path: 'permission', message: 'context_required' }],
    });
  });

  it('P4-RBAC-168 (unit) the permission guard denies an unknown required permission', async () => {
    const guard = new PermissionGuard(reflector, evaluatorWith({ tenant }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { auth: VALID_AUTH, tenantContext: tenant },
          UnknownPermissionController,
          UnknownPermissionController.prototype.run,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(AuthorizationDeniedError);
    expect(envelopeOf(exception)).toMatchObject({
      details: [{ path: 'permission', message: 'unknown_permission' }],
    });
  });

  it('P4-RBAC-161 (unit) platform authority requires a stepped-up session', async () => {
    const guard = new PermissionGuard(reflector, evaluatorWith({ platform: staff }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(
          { auth: { ...VALID_AUTH, authLevel: 'primary' }, platformContext: staff },
          StaffController,
          StaffController.prototype.manage,
        ),
      ),
    );

    expect(exception).toBeInstanceOf(StepUpRequiredError);
    expect(envelopeOf(exception)).toMatchObject({
      status: 401,
      code: 'MFA_REQUIRED',
      details: [{ path: 'session', message: 'mfa_required' }],
    });
  });

  it('P4-RBAC-160 (unit) platform authority is resolved and attached for a staff session', async () => {
    const request: RequestStub = { auth: VALID_AUTH };
    const guard = new PermissionGuard(reflector, evaluatorWith({ platform: staff }));
    await expect(
      guard.canActivate(contextFor(request, StaffController, StaffController.prototype.manage)),
    ).resolves.toBe(true);

    const attached = request.platformContext;
    if (!isPlatformContext(attached)) {
      throw new Error('the guard did not attach a platform context');
    }
    // The staff member holds platform.tenants.read but not platform.staff.manage.
    expect(evaluatePermission(attached, 'platform.staff.manage')).toEqual({
      ok: false,
      reason: 'missing_permission',
    });
  });

  it('P4-RBAC-160 (unit) a route that requires staff but asks for no permission is still gated', async () => {
    const request: RequestStub = { auth: { ...VALID_AUTH, authLevel: 'primary' } };
    // No @RequirePermission on this class, only @PlatformStaff().
    class StaffOnlyController {
      run(): void {
        // Unreachable, as above.
      }
    }
    PlatformStaff()(StaffOnlyController);
    const guard = new PermissionGuard(reflector, evaluatorWith({ platform: staff }));
    const exception = await refusal(() =>
      guard.canActivate(
        contextFor(request, StaffOnlyController, StaffOnlyController.prototype.run),
      ),
    );

    expect(exception).toBeInstanceOf(StepUpRequiredError);
    // The context was never resolved: a stepped-up session is checked before authority.
    expect(request.platformContext).toBeUndefined();
  });

  it('P4-RBAC-162 (unit) handler metadata overrides class metadata', () => {
    expect(
      readRequiredPermissions(
        reflector,
        contextFor({}, OverridingClassController, OverridingClassController.prototype.inherited),
      ),
    ).toEqual(['tenant.read']);
    expect(
      readRequiredPermissions(
        reflector,
        contextFor({}, OverridingClassController, OverridingClassController.prototype.overridden),
      ),
    ).toEqual(['tenant.members.update_role']);
    expect(
      readRequiredPermissions(
        reflector,
        contextFor({}, ScopedClassController, ScopedClassController.prototype.inherited),
      ),
    ).toEqual(['tenant.read']);
    expect(
      readRequiredPermissions(
        reflector,
        contextFor({}, UnscopedController, UnscopedController.prototype.ping),
      ),
    ).toEqual([]);
  });
});
