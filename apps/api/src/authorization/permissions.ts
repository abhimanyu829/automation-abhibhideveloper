/**
 * The access catalogue, in TypeScript.
 *
 * Migration `0003_access_catalogue.sql` is the *runtime* source of truth: a permission is
 * whatever that file seeded into `permissions` / `role_permissions`. This module is a
 * typed mirror of it, and it exists for three reasons the database cannot serve:
 *
 *  1. Route metadata (`@RequirePermission('workspace.members.read')`) must be checked by
 *     the compiler. A typo in a decorator is a build failure, not a silently useless check.
 *  2. The evaluation logic has to reason about a permission's *scope* without a query. The
 *     separation that matters most is `platform.*` versus everything else (ADR-015): a
 *     tenant role must never be able to satisfy a platform permission, and that has to be
 *     a property of the type system and the code, not of a database join.
 *  3. Drift must be detectable. `test/integration/authorization.test.ts` compares this
 *     catalogue against the seeded rows in both directions, so an edit to one without the
 *     other fails a test rather than becoming a production authorization gap.
 *
 * Nothing here reads a token, a request, or the database: this file is pure data plus
 * narrowing helpers, so it can be unit tested and imported anywhere.
 */

/** Where a permission is evaluated. Mirrors `permissions.scope` (migration 0002). */
export const PERMISSION_SCOPES = ['tenant', 'workspace', 'account', 'platform'] as const;

export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

/** Where a role lives. Mirrors `roles.scope`; there is no `account` role scope. */
export const ROLE_SCOPES = ['tenant', 'workspace', 'platform'] as const;

export type RoleScope = (typeof ROLE_SCOPES)[number];

/**
 * Every permission, grouped by the scope it is evaluated in.
 *
 * The order and the spelling follow `0003_access_catalogue.sql` exactly, because the
 * integration test compares the two sets literally. `satisfies` makes the grouping
 * exhaustive: dropping a scope, or renaming one, is a compile error here rather than a
 * permission that silently stops existing.
 */
const CATALOGUE = {
  tenant: [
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
    // Subscriptions and payments: a tenant administrator views and changes its own billing.
    'tenant.billing.read',
    'tenant.billing.manage',
  ],
  workspace: [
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
  ],
  account: ['account.security.manage', 'account.sessions.read', 'account.sessions.revoke'],
  platform: [
    'platform.staff.read',
    'platform.staff.manage',
    'platform.tenants.read',
    'platform.operations.read',
    'platform.config.manage',
    // Phase 6 — the template marketplace. Draft management and publishing are separate grants so
    // that the authority to change customer-visible catalogue content is not implied by the
    // authority to prepare it (brief §3.1). Migration 0010 seeds the same three keys.
    'platform.templates.read',
    'platform.templates.draft.manage',
    'platform.templates.publish',
    // Phase 7 â€” the AI control plane. Provider credentials, the model catalogue, and per-workspace
    // policy are platform decisions: a tenant administrator cannot widen its own model access or budget.
    // Migration 0011 seeds these four keys and the same role grants.
    'platform.ai.providers.manage',
    'platform.ai.models.manage',
    'platform.ai.policies.manage',
    'platform.ai.usage.read',
    // Subscriptions and payments: the plan catalogue and cross-tenant subscription administration.
    'platform.billing.plans.read',
    'platform.billing.plans.manage',
    'platform.billing.plans.publish',
    'platform.billing.subscriptions.read',
    'platform.billing.subscriptions.manage',
  ],
} as const satisfies Readonly<Record<PermissionScope, readonly string[]>>;

/** Every permission key the platform recognises. A union, so an unknown key cannot type-check. */
export type Permission = (typeof CATALOGUE)[keyof typeof CATALOGUE][number];

/**
 * The `platform.*` namespace, deliberately kept as its own type.
 *
 * Anywhere a function can accept a platform permission it takes `PlatformPermission`, and
 * anywhere it must not, it takes `TenantPermission` / `WorkspacePermission`. The two
 * namespaces therefore cannot be passed to each other by accident (ADR-015 §1, AUD-198).
 */
export type PlatformPermission = Extract<Permission, `platform.${string}`>;
export type TenantPermission = Extract<Permission, `tenant.${string}`>;
export type WorkspacePermission = Extract<Permission, `workspace.${string}`>;
export type AccountPermission = Extract<Permission, `account.${string}`>;

/** Roles that live in `tenant_memberships.role_id`. */
export const TENANT_ROLES = ['tenant_owner', 'tenant_admin', 'tenant_member'] as const;

/** Roles that live in `workspace_memberships.role_id`. */
export const WORKSPACE_ROLES = [
  'workspace_admin',
  'workspace_editor',
  'workspace_operator',
  'workspace_viewer',
] as const;

/** Roles that live in `platform_staff_memberships.role_id`. Never stored on a tenant row. */
export const PLATFORM_ROLES = [
  'platform_super_admin',
  'platform_support_readonly',
  'platform_operations',
] as const;

export type TenantRoleId = (typeof TENANT_ROLES)[number];
export type WorkspaceRoleId = (typeof WORKSPACE_ROLES)[number];
export type PlatformRoleId = (typeof PLATFORM_ROLES)[number];

/** Any role in any namespace. Used only where a role is being *identified*, not evaluated. */
export type RoleId = TenantRoleId | WorkspaceRoleId | PlatformRoleId;

export const ROLE_IDS: readonly RoleId[] = Object.freeze([
  ...TENANT_ROLES,
  ...WORKSPACE_ROLES,
  ...PLATFORM_ROLES,
]);

/**
 * The single tenant-level permission that lets a role act on every workspace in the
 * tenant. It is separate from the `workspace.*` permissions on purpose: "tenant
 * administrator" is then a documented rule the catalogue states, not an implicit
 * consequence of a role name (0003, brief §5.3).
 */
export const TENANT_ADMINISTERS_ALL_WORKSPACES: TenantPermission = 'tenant.workspaces.admin_all';

/**
 * A tenant role may never hold a `platform.*` permission.
 *
 * It *may* hold `workspace.create`: 0003 grants that to owner and administrator, because
 * creating a workspace inside a tenant is a tenant-level act even though the permission
 * carries the `workspace.` prefix. The type therefore excludes the platform namespace
 * rather than enumerating the two others — which is precisely the separation ADR-015
 * requires, and the union keeps a tenant role from ever holding, say, `platform.tenants.read`.
 */
export type TenantRoleGrant = Exclude<Permission, PlatformPermission>;

/** A workspace role may be granted workspace-scope and account-scope permissions. */
export type WorkspaceRoleGrant = WorkspacePermission | AccountPermission;

/** A platform role may be granted platform-scope and account-scope permissions. */
export type PlatformRoleGrant = PlatformPermission | AccountPermission;

const TENANT_ROLE_PERMISSIONS = {
  // Owner: everything inside the tenant, including closing and transferring it.
  tenant_owner: [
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
    'tenant.billing.read',
    'tenant.billing.manage',
    'workspace.create',
    'workspace.delete_request',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  // Administrator: runs the tenant, but cannot close it or transfer ownership.
  tenant_admin: [
    'tenant.read',
    'tenant.update',
    'tenant.members.read',
    'tenant.members.invite',
    'tenant.members.update_role',
    'tenant.members.remove',
    'tenant.workspaces.admin_all',
    'tenant.audit.read',
    'tenant.billing.read',
    'tenant.billing.manage',
    'workspace.create',
    'workspace.delete_request',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  // Member: present in the tenant, sees nothing without a workspace role.
  tenant_member: [
    'tenant.read',
    'tenant.members.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
} as const satisfies Readonly<Record<TenantRoleId, readonly TenantRoleGrant[]>>;

const WORKSPACE_ROLE_PERMISSIONS = {
  workspace_admin: [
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
  ],
  workspace_editor: [
    'workspace.read',
    'workspace.update',
    'workspace.members.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  // Read-only today: execution operations arrive with their own phase.
  workspace_operator: [
    'workspace.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  workspace_viewer: [
    'workspace.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
} as const satisfies Readonly<Record<WorkspaceRoleId, readonly WorkspaceRoleGrant[]>>;

const PLATFORM_ROLE_PERMISSIONS = {
  // Deliberately narrow: platform configuration, staff administration, and (from Phase 6) the
  // template catalogue. Still no customer content access and no impersonation.
  platform_super_admin: [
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
    'platform.billing.plans.read',
    'platform.billing.plans.manage',
    'platform.billing.plans.publish',
    'platform.billing.subscriptions.read',
    'platform.billing.subscriptions.manage',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  platform_support_readonly: [
    'platform.tenants.read',
    'platform.operations.read',
    // Read-only support staff may see the catalogue (including drafts) to answer a question, but
    // hold neither draft nor publish authority, so reading support questions cannot change what a
    // customer sees.
    'platform.templates.read',
    // Support may read AI usage to answer a billing question, and nothing more: it cannot change a
    // provider, a price, a policy, or a key.
    'platform.ai.usage.read',
    // Support may read plans and subscriptions to answer a billing question; it cannot change either.
    'platform.billing.plans.read',
    'platform.billing.subscriptions.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
  platform_operations: [
    'platform.operations.read',
    'platform.templates.read',
    'platform.ai.usage.read',
    'platform.billing.subscriptions.read',
    'account.security.manage',
    'account.sessions.read',
    'account.sessions.revoke',
  ],
} as const satisfies Readonly<Record<PlatformRoleId, readonly PlatformRoleGrant[]>>;

/**
 * Role → permissions, exactly as `role_permissions` is seeded.
 *
 * The three namespaces are assembled separately above so the compiler refuses a tenant
 * permission in a platform role, and merged here so evaluation performs one lookup.
 */
export const ROLE_PERMISSIONS: Readonly<Record<RoleId, readonly Permission[]>> = Object.freeze({
  ...TENANT_ROLE_PERMISSIONS,
  ...WORKSPACE_ROLE_PERMISSIONS,
  ...PLATFORM_ROLE_PERMISSIONS,
});

/** Every permission, in catalogue order. Used by the drift test and the docs matrix. */
export const PERMISSIONS: readonly Permission[] = Object.freeze(
  PERMISSION_SCOPES.flatMap((scope): readonly Permission[] => CATALOGUE[scope]),
);

/** Every workspace-scope permission: what `tenant.workspaces.admin_all` expands to. */
export const WORKSPACE_SCOPE_PERMISSIONS: readonly WorkspacePermission[] = Object.freeze(
  CATALOGUE.workspace,
);

/** Permission → the scope it is evaluated in. Derived from `CATALOGUE`, so it cannot drift. */
export const PERMISSION_SCOPE: Readonly<Record<Permission, PermissionScope>> = Object.freeze(
  Object.fromEntries(
    PERMISSION_SCOPES.flatMap((scope) => CATALOGUE[scope].map((key) => [key, scope] as const)),
  ) as Record<Permission, PermissionScope>,
);

const PERMISSION_KEYS: ReadonlySet<string> = new Set<string>(PERMISSIONS);
const TENANT_ROLE_KEYS: ReadonlySet<string> = new Set<string>(TENANT_ROLES);
const WORKSPACE_ROLE_KEYS: ReadonlySet<string> = new Set<string>(WORKSPACE_ROLES);
const PLATFORM_ROLE_KEYS: ReadonlySet<string> = new Set<string>(PLATFORM_ROLES);

/**
 * Narrows an untrusted string to a permission.
 *
 * The input is a string on purpose: decorator metadata, an enum from another service, and
 * a cache payload all arrive as strings, and "is this key real?" must be answerable at
 * runtime — that answer is what makes `unknown_permission` (RBAC-168) possible at all.
 */
export function isPermission(value: string): value is Permission {
  return PERMISSION_KEYS.has(value);
}

export function isTenantRoleId(value: string): value is TenantRoleId {
  return TENANT_ROLE_KEYS.has(value);
}

export function isWorkspaceRoleId(value: string): value is WorkspaceRoleId {
  return WORKSPACE_ROLE_KEYS.has(value);
}

export function isPlatformRoleId(value: string): value is PlatformRoleId {
  return PLATFORM_ROLE_KEYS.has(value);
}

export function isRoleId(value: string): value is RoleId {
  return isTenantRoleId(value) || isWorkspaceRoleId(value) || isPlatformRoleId(value);
}

/** The scope of a role, which decides which table it may legitimately appear in. */
export function roleScopeOf(role: RoleId): RoleScope {
  if (isTenantRoleId(role)) {
    return 'tenant';
  }
  if (isWorkspaceRoleId(role)) {
    return 'workspace';
  }
  return 'platform';
}

/** The catalogue grants for a role. Total over `RoleId`, so no lookup can miss. */
export function permissionsForRole(role: RoleId): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

/** True when the permission belongs to the platform staff namespace. */
export function isPlatformPermission(permission: Permission): permission is PlatformPermission {
  return PERMISSION_SCOPE[permission] === 'platform';
}
