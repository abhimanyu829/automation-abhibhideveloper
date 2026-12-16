import type { PermissionDenialReason } from './authorization.errors';
import {
  PERMISSION_SCOPE,
  ROLE_PERMISSIONS,
  TENANT_ADMINISTERS_ALL_WORKSPACES,
  WORKSPACE_SCOPE_PERMISSIONS,
  isPermission,
  isPlatformRoleId,
  isTenantRoleId,
  isWorkspaceRoleId,
  type Permission,
  type PlatformRoleId,
  type TenantRoleId,
  type WorkspaceRoleId,
} from './permissions';

/**
 * The value objects authorization decisions are made against, and the pure function that
 * decides them.
 *
 * Keeping the decision in a pure function (`evaluatePermission`) rather than inside the
 * database-backed service is deliberate: the rules — scope separation, deny-by-default,
 * `tenant.workspaces.admin_all` expansion — are the part that must never be wrong, so they
 * are testable without a database, a request, or a clock.
 */

/** `workspaces.status` (0002). */
export const WORKSPACE_STATUSES = ['active', 'archived', 'suspended'] as const;

export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

/**
 * Authority resolved from `tenant_memberships` for one request.
 *
 * `permissions` is the tenant role's grants as the database reports them. It is a
 * `ReadonlySet` and the object is frozen, so a controller cannot widen its own authority by
 * mutating what the guard handed it.
 */
export interface TenantContext {
  readonly kind: 'tenant';
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantRole: TenantRoleId;
  readonly permissions: ReadonlySet<Permission>;
}

/**
 * Authority resolved from `workspaces` + `workspace_memberships` inside a verified tenant.
 *
 * `permissions` is the authority *in this workspace*: the workspace role's grants, plus
 * every workspace-scope permission when the caller also holds
 * `tenant.workspaces.admin_all`. `tenantPermissions` carries the tenant role's grants so a
 * tenant-scope check made in a workspace context answers from the tenant membership rather
 * than from the workspace role — a workspace role can never confer a tenant permission.
 */
export interface WorkspaceContext {
  readonly kind: 'workspace';
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly tenantRole: TenantRoleId;
  /** Null when the caller reaches this workspace through tenant-level administration only. */
  readonly workspaceRole: WorkspaceRoleId | null;
  readonly workspaceStatus: WorkspaceStatus;
  readonly tenantPermissions: ReadonlySet<Permission>;
  readonly permissions: ReadonlySet<Permission>;
}

/**
 * Authority resolved from `platform_staff_memberships`.
 *
 * A completely separate value from `TenantContext`: the two are never merged, and no
 * permission check may read one namespace's permission from the other's set (ADR-015,
 * AUD-198).
 */
export interface PlatformContext {
  readonly kind: 'platform';
  readonly userId: string;
  readonly platformRole: PlatformRoleId;
  readonly permissions: ReadonlySet<Permission>;
}

export type AuthorizationContext = TenantContext | WorkspaceContext | PlatformContext;

/** Outcome of a permission evaluation. A denial always says why. */
export type PermissionVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: PermissionDenialReason };

const ALLOWED: PermissionVerdict = Object.freeze({ ok: true });

function denied(reason: PermissionDenialReason): PermissionVerdict {
  return { ok: false, reason };
}

/**
 * Builds a permission set that cannot be mutated after construction.
 *
 * `Object.freeze` alone is not enough: a `Set` keeps its mutation methods on the prototype,
 * so a frozen set still accepts `add()`. The three mutators are replaced on the instance,
 * which makes "read-only" a runtime property rather than a type annotation that ends at the
 * first `as` cast.
 */
export function immutablePermissionSet(values: Iterable<Permission>): ReadonlySet<Permission> {
  const set = new Set<Permission>(values);
  const refuse = (): never => {
    throw new TypeError('an authorization permission set is immutable');
  };
  Object.defineProperties(set, {
    add: { value: refuse, enumerable: false, writable: false, configurable: false },
    delete: { value: refuse, enumerable: false, writable: false, configurable: false },
    clear: { value: refuse, enumerable: false, writable: false, configurable: false },
  });
  return Object.freeze(set);
}

/** The tenant role's grants, whichever kind of context is in hand. */
function tenantGrantsOf(context: AuthorizationContext): ReadonlySet<Permission> {
  return context.kind === 'workspace' ? context.tenantPermissions : context.permissions;
}

/**
 * Verifies that a context only claims permissions its own role could have been granted.
 *
 * This is the concrete meaning of RBAC-169, "fail closed if the catalogue cannot be read".
 * A permission set that did not come from the catalogue loader — a claim minted from a
 * token, a cache entry that outlived a role change, a hand-built stub — does not reconcile
 * with the role it is attached to, and every check against it must deny rather than allow.
 */
function isContextFaithful(context: AuthorizationContext): boolean {
  if (context.kind === 'tenant') {
    if (!isTenantRoleId(context.tenantRole)) {
      return false;
    }
    const granted = new Set<Permission>(ROLE_PERMISSIONS[context.tenantRole]);
    for (const permission of context.permissions) {
      if (!granted.has(permission)) {
        return false;
      }
    }
    return true;
  }

  if (context.kind === 'platform') {
    if (!isPlatformRoleId(context.platformRole)) {
      return false;
    }
    const granted = new Set<Permission>(ROLE_PERMISSIONS[context.platformRole]);
    for (const permission of context.permissions) {
      if (!granted.has(permission)) {
        return false;
      }
    }
    return true;
  }

  if (!isTenantRoleId(context.tenantRole)) {
    return false;
  }
  const tenantGranted = new Set<Permission>(ROLE_PERMISSIONS[context.tenantRole]);
  for (const permission of context.tenantPermissions) {
    if (!tenantGranted.has(permission)) {
      return false;
    }
  }

  if (context.workspaceRole !== null && !isWorkspaceRoleId(context.workspaceRole)) {
    return false;
  }
  // The workspace set is the workspace role's grants, plus — only when the tenant role
  // holds `tenant.workspaces.admin_all` — every workspace-scope permission.
  const workspaceGranted = new Set<Permission>(
    context.workspaceRole === null ? [] : ROLE_PERMISSIONS[context.workspaceRole],
  );
  if (tenantGranted.has(TENANT_ADMINISTERS_ALL_WORKSPACES)) {
    for (const permission of WORKSPACE_SCOPE_PERMISSIONS) {
      workspaceGranted.add(permission);
    }
  }
  for (const permission of context.permissions) {
    if (!workspaceGranted.has(permission)) {
      return false;
    }
  }
  return true;
}

/**
 * Decides whether `context` satisfies `permission`.
 *
 * The rules, in the order they are applied:
 *
 *  1. An unknown key is denied (RBAC-168). Deny by default means "no" for questions the
 *     catalogue cannot answer, not "allow".
 *  2. A context that does not reconcile with the catalogue is denied (RBAC-169).
 *  3. `platform.*` is answered only by a platform context, and only a platform context can
 *     satisfy it. A tenant owner holding every tenant permission still gets `scope_mismatch`
 *     (AUD-198), and vice versa.
 *  4. `tenant.*` is answered by the tenant role's grants. A platform context cannot answer it.
 *  5. `workspace.*` is answered by the workspace authority, or by the tenant role's grants —
 *     which is how `workspace.create` works for a tenant owner who holds no workspace role,
 *     and how `tenant.workspaces.admin_all` reaches every workspace.
 *  6. `account.*` is answered by whichever context is present: it is about the caller's own
 *     account, so every role that grants it satisfies it.
 */
export function evaluatePermission(
  context: AuthorizationContext,
  permission: string,
): PermissionVerdict {
  if (!isPermission(permission)) {
    return denied('unknown_permission');
  }
  if (!isContextFaithful(context)) {
    return denied('catalogue_unavailable');
  }

  switch (PERMISSION_SCOPE[permission]) {
    case 'platform':
      if (context.kind !== 'platform') {
        return denied('scope_mismatch');
      }
      return context.permissions.has(permission) ? ALLOWED : denied('missing_permission');

    case 'tenant':
      if (context.kind === 'platform') {
        return denied('scope_mismatch');
      }
      return tenantGrantsOf(context).has(permission) ? ALLOWED : denied('missing_permission');

    case 'workspace':
      // A platform staff member has no workspace authority at all, even inside a tenant they
      // are separately a member of: the contexts are never merged.
      if (context.kind === 'platform') {
        return denied('scope_mismatch');
      }
      if (tenantGrantsOf(context).has(permission)) {
        return ALLOWED;
      }
      if (context.kind === 'workspace' && context.permissions.has(permission)) {
        return ALLOWED;
      }
      return context.kind === 'workspace'
        ? denied('missing_permission')
        : denied('workspace_context_required');

    case 'account':
      if (context.kind === 'workspace') {
        return context.permissions.has(permission) || context.tenantPermissions.has(permission)
          ? ALLOWED
          : denied('missing_permission');
      }
      return context.permissions.has(permission) ? ALLOWED : denied('missing_permission');

    default:
      // Unreachable while `PermissionScope` and this switch agree. A scope added without a
      // rule here must deny, never fall through to an allow.
      return denied('unknown_permission');
  }
}

/**
 * Builds a tenant context.
 *
 * Input is expected to be already verified by `AuthorizationService`; the invariants that
 * matter are re-checked anyway, because a context built here is trusted by
 * `assertPermission` until the faithfulness check runs.
 */
export function createTenantContext(input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantRole: string;
  readonly permissions: Iterable<Permission>;
}): TenantContext {
  if (!isTenantRoleId(input.tenantRole)) {
    throw new TypeError('a tenant context requires a tenant role');
  }
  return Object.freeze({
    kind: 'tenant',
    userId: input.userId,
    tenantId: input.tenantId,
    tenantRole: input.tenantRole,
    permissions: immutablePermissionSet(input.permissions),
  });
}

/**
 * Builds a workspace context, expanding `tenant.workspaces.admin_all` into every
 * workspace-scope permission.
 *
 * The expansion happens here rather than at each call site so the rule has exactly one
 * implementation, and so the resulting set stays reconcilable by `isContextFaithful`.
 */
export function createWorkspaceContext(input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly tenantRole: string;
  readonly tenantPermissions: Iterable<Permission>;
  readonly workspaceRole: string | null;
  readonly workspaceStatus: string;
}): WorkspaceContext {
  if (!isTenantRoleId(input.tenantRole)) {
    throw new TypeError('a workspace context requires the tenant role it was resolved under');
  }
  if (input.workspaceRole !== null && !isWorkspaceRoleId(input.workspaceRole)) {
    throw new TypeError('a workspace context role must be a workspace role');
  }
  if (!isWorkspaceStatus(input.workspaceStatus)) {
    throw new TypeError('a workspace context requires a known workspace status');
  }

  const tenantPermissions = immutablePermissionSet(input.tenantPermissions);
  const effective: Permission[] = [
    ...(input.workspaceRole === null ? [] : ROLE_PERMISSIONS[input.workspaceRole]),
  ];
  if (tenantPermissions.has(TENANT_ADMINISTERS_ALL_WORKSPACES)) {
    effective.push(...WORKSPACE_SCOPE_PERMISSIONS);
  }

  return Object.freeze({
    kind: 'workspace',
    userId: input.userId,
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    tenantRole: input.tenantRole,
    workspaceRole: input.workspaceRole,
    workspaceStatus: input.workspaceStatus,
    tenantPermissions,
    permissions: immutablePermissionSet(effective),
  });
}

/** Builds a platform context. Never derived from a tenant role or a tenant membership. */
export function createPlatformContext(input: {
  readonly userId: string;
  readonly platformRole: string;
  readonly permissions: Iterable<Permission>;
}): PlatformContext {
  if (!isPlatformRoleId(input.platformRole)) {
    throw new TypeError('a platform context requires a platform role');
  }
  return Object.freeze({
    kind: 'platform',
    userId: input.userId,
    platformRole: input.platformRole,
    permissions: immutablePermissionSet(input.permissions),
  });
}

export function isWorkspaceStatus(value: string): value is WorkspaceStatus {
  return (WORKSPACE_STATUSES as readonly string[]).includes(value);
}

/** Narrows an object attached by a guard to a context. Used to read back `request.tenantContext`. */
export function isTenantContext(value: unknown): value is TenantContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'tenant' &&
    typeof (value as { userId?: unknown }).userId === 'string' &&
    typeof (value as { tenantId?: unknown }).tenantId === 'string' &&
    (value as { permissions?: unknown }).permissions instanceof Set
  );
}

export function isWorkspaceContext(value: unknown): value is WorkspaceContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'workspace' &&
    typeof (value as { userId?: unknown }).userId === 'string' &&
    typeof (value as { tenantId?: unknown }).tenantId === 'string' &&
    typeof (value as { workspaceId?: unknown }).workspaceId === 'string' &&
    (value as { permissions?: unknown }).permissions instanceof Set
  );
}

export function isPlatformContext(value: unknown): value is PlatformContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'platform' &&
    typeof (value as { userId?: unknown }).userId === 'string' &&
    (value as { permissions?: unknown }).permissions instanceof Set
  );
}
