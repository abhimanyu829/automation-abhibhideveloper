import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { withTransaction, type RequestScope, type Transaction } from '../database/transaction';
import {
  AuthorizationDeniedError,
  AuthorizationUnavailableError,
  CatalogueUnavailableError,
  MembershipRequiredError,
  UnauthenticatedError,
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError,
  type AuthorizationDenialReason,
} from './authorization.errors';
import {
  createPlatformContext,
  createTenantContext,
  createWorkspaceContext,
  evaluatePermission,
  immutablePermissionSet,
  isWorkspaceStatus,
  type AuthorizationContext,
  type PlatformContext,
  type TenantContext,
  type WorkspaceContext,
} from './contexts';
import {
  PERMISSION_SCOPE,
  TENANT_ADMINISTERS_ALL_WORKSPACES,
  isPermission,
  isPlatformRoleId,
  isTenantRoleId,
  isWorkspaceRoleId,
  type Permission,
  type PermissionScope,
  type RoleScope,
} from './permissions';

/**
 * Authorization evaluation for the multi-tenant surface.
 *
 * The invariants this service exists to hold:
 *
 *  1. **Nothing the client sends is authority.** A tenant or workspace id is a *selector*:
 *     it names which of the caller's own memberships to evaluate. Every resolution re-reads
 *     the membership row from the database inside a transaction scoped to the caller, so a
 *     forged id resolves to nothing (`MEMBERSHIP_REQUIRED`) rather than to data.
 *  2. **Permission sets come from the database, per request.** They are never carried in a
 *     session or a token, and they are never cached here. See the note on staleness below.
 *  3. **Fail closed.** An unreadable catalogue, an unknown role, a role stored in the wrong
 *     namespace, or a permission key this build does not know all end in a refusal. There is
 *     no code path where "could not determine" becomes "allow".
 *  4. **Tenant authority and platform authority are resolved by different functions reading
 *     different tables** and are never merged (ADR-015). A tenant owner evaluating a
 *     `platform.*` permission is denied with `scope_mismatch` (AUD-198).
 *
 * ## Staleness
 *
 * `resolveTenantContext`, `resolveWorkspaceContext` and `resolvePlatformStaff` each read the
 * membership table inside their own transaction, so every decision is made against the
 * committed state at the moment of the read. There is no cache and therefore no invalidation
 * problem: a revoked membership or a changed role is denied on the *next* request from an
 * existing session, which is what RBAC-166 requires. The trade is one indexed read per
 * request. A cache would have to be keyed by `(role, scope)` *and* invalidated on every
 * membership/role change to preserve the same property, which is a larger surface than the
 * read it saves.
 *
 * The consequence worth stating plainly: two concurrent reads during a role change may
 * disagree — the one that ran before the change committed sees the old grants. That is MVCC,
 * not staleness: no read ever reports a grant that was already revoked at the time it was
 * taken, and no read reports a revoked grant after the change has committed. The
 * integration suite pins the second half of that sentence (RBAC-167).
 */

/** What the guards depend on. Kept as an interface so a test can substitute a stub. */
export interface AuthorizationEvaluator {
  resolveTenantContext(userId: string, requestedTenantId?: string | null): Promise<TenantContext>;
  resolveWorkspaceContext(context: TenantContext, workspaceId: string): Promise<WorkspaceContext>;
  resolvePlatformStaff(userId: string): Promise<PlatformContext>;
  assertPermission(context: AuthorizationContext, permission: string): Promise<void>;
  denyUnknownPermission(actor: DenialActor, permission: string): Promise<never>;
  /** The scope a permission is evaluated in, or null when the catalogue does not know it. */
  scopeOf(permission: string): PermissionScope | null;
}

/**
 * Who a denial is recorded against.
 *
 * `tenantId` is null unless a membership was actually verified, so a denial caused by a
 * forged tenant id is recorded as a tenant-less event: the row stays visible to its own
 * actor instead of being written into a tenant the actor cannot see.
 */
export interface DenialActor {
  readonly userId: string;
  readonly tenantId: string | null;
}

/** The audit action used for every refused permission check. */
export const DENIAL_AUDIT_ACTION = 'authorization.permission_denied';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * The caller's own memberships, and the status of the tenant each one names.
 *
 * `left join` on purpose: the `tenants` SELECT policy only exposes a tenant whose membership
 * is *active*, so an inner join would silently erase a suspended membership and turn
 * "suspended" into "no such tenant". The service needs the distinction to report it.
 */
const MEMBERSHIP_SQL = `
select m.tenant_id,
       m.role_id,
       m.status as membership_status,
       t.status as tenant_status
from tenant_memberships m
left join tenants t on t.id = m.tenant_id
where m.user_id = $1
  and ($2::uuid is null or m.tenant_id = $2::uuid)
order by m.created_at asc`;

/**
 * A workspace in the caller's tenant, plus this caller's membership row for it, if any.
 *
 * Both the workspace and the membership are constrained to the context's tenant, so the
 * `(workspace_id, tenant_id)` pair that RLS-186 exercises has to match for a row to come
 * back at all. The membership is joined by user, so the answer is about *this* caller.
 */
const WORKSPACE_SQL = `
select w.id,
       w.tenant_id,
       w.status as workspace_status,
       m.role_id as workspace_role,
       m.status as membership_status
from workspaces w
left join workspace_memberships m
  on m.workspace_id = w.id
 and m.tenant_id = w.tenant_id
 and m.user_id = $2
where w.id = $1
  and w.tenant_id = $3`;

/**
 * The role and its grants, in one read.
 *
 * `left join` distinguishes "this role does not exist" (no rows) from "this role grants
 * nothing" (one row with a null key). Both are catalogue facts the caller has to know:
 * an unknown role is a refusal, an empty grant list is a legitimate, fully-closed role.
 */
const CATALOGUE_SQL = `
select r.scope as role_scope, rp.permission_key
from roles r
left join role_permissions rp on rp.role_id = r.id
where r.id = $1
order by rp.permission_key asc`;

/** `platform_staff_memberships` is keyed by user, so at most one row comes back. */
const PLATFORM_STAFF_SQL = `
select role_id, status from platform_staff_memberships where user_id = $1`;

type MembershipRow = {
  readonly tenant_id: string;
  readonly role_id: string;
  readonly membership_status: string;
  readonly tenant_status: string | null;
};

type WorkspaceRow = {
  readonly id: string;
  readonly tenant_id: string;
  readonly workspace_status: string;
  readonly workspace_role: string | null;
  readonly membership_status: string | null;
};

type CatalogueRow = {
  readonly role_scope: string;
  readonly permission_key: string | null;
};

type PlatformStaffRow = {
  readonly role_id: string;
  readonly status: string;
};

/** Re-raises an exception this layer raised itself, so only unexpected failures are converted. */
function rethrowIfTyped(error: unknown): void {
  if (error instanceof HttpException) {
    throw error;
  }
}

@Injectable()
export class AuthorizationService implements AuthorizationEvaluator {
  private readonly logger: Logger;

  constructor(
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(AuditService) private readonly audit: AuditService,
    // Explicit token: the test transform does not emit design:paramtypes, so a class-typed
    // parameter without `@Inject` would arrive undefined (ADR-006).
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {
    this.logger = rootLogger.child({ component: 'authorization' });
  }

  /**
   * Resolves the tenant a request acts in.
   *
   * With a requested tenant, an ACTIVE membership in exactly that tenant is required, and
   * the tenant itself must be active. Without one, the caller must have exactly one active
   * membership: picking one of several would be a default tenant, which C-4 forbids.
   */
  async resolveTenantContext(
    userId: string,
    requestedTenantId?: string | null,
  ): Promise<TenantContext> {
    this.assertActor(userId);
    const requested = requestedTenantId ?? null;
    if (requested !== null && !UUID_PATTERN.test(requested)) {
      // Refused before any statement runs: a malformed id is not a selector, and passing it
      // to the database would turn a client mistake into a driver error.
      throw new MembershipRequiredError('invalid_tenant_id');
    }

    let rows: readonly MembershipRow[];
    try {
      rows = await this.inScope(
        { userId, tenantId: null },
        async (tx) => (await tx.query<MembershipRow>(MEMBERSHIP_SQL, [userId, requested])).rows,
      );
    } catch (error) {
      rethrowIfTyped(error);
      throw new AuthorizationUnavailableError('membership_store_unavailable');
    }

    const membership = this.selectMembership(rows, requested);
    return this.buildTenantContext(userId, membership);
  }

  /**
   * Resolves a workspace inside an already-verified tenant context.
   *
   * A workspace in a different tenant is indistinguishable from one that does not exist:
   * both produce the same 404, because distinguishing them would let a caller probe for
   * workspace ids across tenants.
   */
  async resolveWorkspaceContext(
    context: TenantContext,
    workspaceId: string,
  ): Promise<WorkspaceContext> {
    this.assertActor(context.userId);
    if (!UUID_PATTERN.test(workspaceId)) {
      throw new WorkspaceNotFoundError('invalid_workspace_id');
    }

    let rows: readonly WorkspaceRow[];
    try {
      rows = await this.inScope(
        { userId: context.userId, tenantId: context.tenantId },
        async (tx) =>
          (
            await tx.query<WorkspaceRow>(WORKSPACE_SQL, [
              workspaceId,
              context.userId,
              context.tenantId,
            ])
          ).rows,
      );
    } catch (error) {
      rethrowIfTyped(error);
      throw new AuthorizationUnavailableError('workspace_store_unavailable');
    }

    const row = rows[0];
    if (row === undefined) {
      throw new WorkspaceNotFoundError('workspace_not_found');
    }
    if (!isWorkspaceStatus(row.workspace_status)) {
      // A status this build does not understand cannot be reasoned about, so it refuses.
      this.logger.error({ workspaceId: row.id }, 'workspace has an unknown status');
      throw new CatalogueUnavailableError('catalogue_unavailable');
    }
    if (row.workspace_status === 'suspended') {
      throw new WorkspaceAccessDeniedError('workspace_suspended');
    }

    const membershipStatus = row.membership_status;
    let workspaceRole: string | null = null;
    if (membershipStatus !== null) {
      const role = row.workspace_role;
      if (role === null || !isWorkspaceRoleId(role)) {
        this.logger.error(
          { workspaceId: row.id },
          'workspace membership names a non-workspace role',
        );
        throw new CatalogueUnavailableError('role_scope_mismatch');
      }
      workspaceRole = role;
    }

    // Tenant-level administration is a documented rule from the catalogue, not a bypass: it
    // is checked before the individual membership row so a tenant administrator is not
    // blocked by a suspended per-workspace row they did not ask for.
    const administersEveryWorkspace = context.permissions.has(TENANT_ADMINISTERS_ALL_WORKSPACES);
    if (!administersEveryWorkspace) {
      if (membershipStatus === null) {
        throw new WorkspaceAccessDeniedError('workspace_membership_required');
      }
      if (membershipStatus === 'removed') {
        throw new WorkspaceAccessDeniedError('workspace_membership_removed');
      }
      if (membershipStatus !== 'active') {
        throw new WorkspaceAccessDeniedError('workspace_membership_suspended');
      }
    }

    return createWorkspaceContext({
      userId: context.userId,
      tenantId: context.tenantId,
      workspaceId: row.id,
      tenantRole: context.tenantRole,
      tenantPermissions: context.permissions,
      workspaceRole: membershipStatus === 'active' ? workspaceRole : null,
      workspaceStatus: row.workspace_status,
    });
  }

  /**
   * Resolves platform staff authority.
   *
   * Reads `platform_staff_memberships` and nothing else. A tenant owner, however privileged
   * inside their own tenant, arrives here with no row and is refused (AUD-198). The
   * application role cannot create that row either: migration 0004 revoked the write from it.
   */
  async resolvePlatformStaff(userId: string): Promise<PlatformContext> {
    this.assertActor(userId);

    let rows: readonly PlatformStaffRow[];
    try {
      rows = await this.inScope(
        { userId, tenantId: null },
        async (tx) => (await tx.query<PlatformStaffRow>(PLATFORM_STAFF_SQL, [userId])).rows,
      );
    } catch (error) {
      rethrowIfTyped(error);
      throw new AuthorizationUnavailableError('membership_store_unavailable');
    }

    const row = rows[0];
    if (row === undefined || row.status !== 'active') {
      throw new AuthorizationDeniedError('not_platform_staff');
    }
    if (!isPlatformRoleId(row.role_id)) {
      this.logger.error(
        { platformRoleScope: 'unrecognised' },
        'staff row names a non-platform role',
      );
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }

    const permissions = await this.loadRolePermissions(userId, row.role_id, 'platform');
    return createPlatformContext({
      userId,
      platformRole: row.role_id,
      permissions,
    });
  }

  /**
   * Asserts that `context` satisfies `permission`, recording the denial before it is raised.
   *
   * `permission` is a plain string because this is the layer where "is that key real?" has to
   * be answerable at runtime — the decorator that supplies it is metadata, not a type. An
   * unknown key is denied (RBAC-168) rather than treated as a no-op.
   */
  async assertPermission(context: AuthorizationContext, permission: string): Promise<void> {
    const verdict = evaluatePermission(context, permission);
    if (verdict.ok) {
      return;
    }
    await this.deny(actorOf(context), permission, verdict.reason);
  }

  /**
   * Denies a permission key the published catalogue does not contain.
   *
   * Separate from `assertPermission` so a caller can report RBAC-168 without inventing a
   * context that would make the scope question meaningless.
   */
  async denyUnknownPermission(actor: DenialActor, permission: string): Promise<never> {
    return this.deny(actor, permission, 'unknown_permission');
  }

  /** The permission scope of a key, or null when the key is unknown. Used by the guards. */
  scopeOf(permission: string): PermissionScope | null {
    return isPermission(permission) ? PERMISSION_SCOPE[permission] : null;
  }

  /** Records the denial, then raises it. Never returns. */
  private async deny(
    actor: DenialActor,
    permission: string,
    reason: AuthorizationDenialReason,
  ): Promise<never> {
    await this.recordDenial(actor, permission, reason);
    throw new AuthorizationDeniedError(reason);
  }

  /**
   * Appends the denial to the security record.
   *
   * The event carries the action, the permission key, the scope and the reason — never an
   * email, a name, a request body, or a token. `recordDetached` is the right tool because a
   * refusal has no business transaction around it to join, and losing the row to an outage
   * must not turn the refusal into an allow (it is logged and swallowed there).
   */
  private async recordDenial(
    actor: DenialActor,
    permission: string,
    reason: AuthorizationDenialReason,
  ): Promise<void> {
    const scope = isPermission(permission) ? PERMISSION_SCOPE[permission] : 'unknown';
    await this.audit.recordDetached({
      action: DENIAL_AUDIT_ACTION,
      outcome: 'denied',
      actorId: actor.userId.length > 0 ? actor.userId : null,
      tenantId: actor.tenantId,
      targetType: 'permission',
      targetId: permission.slice(0, 64),
      reason,
      metadata: {
        permission: permission.slice(0, 128),
        permissionScope: scope,
        reason,
      },
    });
  }

  /** Chooses the membership row that may become context, or refuses with the exact reason. */
  private selectMembership(
    rows: readonly MembershipRow[],
    requestedTenantId: string | null,
  ): MembershipRow {
    if (requestedTenantId !== null) {
      const row = rows[0];
      if (row === undefined) {
        throw new MembershipRequiredError('no_membership');
      }
      if (row.membership_status === 'removed') {
        throw new MembershipRequiredError('membership_removed');
      }
      if (row.membership_status !== 'active') {
        throw new MembershipRequiredError('membership_suspended');
      }
      return row;
    }

    if (rows.length === 0) {
      throw new MembershipRequiredError('no_membership');
    }
    const active = rows.filter((row) => row.membership_status === 'active');
    if (active.length === 0) {
      const onlyRemoved = rows.every((row) => row.membership_status === 'removed');
      throw new MembershipRequiredError(
        onlyRemoved ? 'membership_removed' : 'membership_suspended',
      );
    }
    if (active.length > 1) {
      // No default tenant, ever: the client must say which membership it is acting in.
      throw new MembershipRequiredError('ambiguous_tenant_selection');
    }
    const only = active[0];
    if (only === undefined) {
      throw new MembershipRequiredError('no_membership');
    }
    return only;
  }

  /** Completes a membership row into a context, refusing anything it cannot verify. */
  private async buildTenantContext(
    userId: string,
    membership: MembershipRow,
  ): Promise<TenantContext> {
    if (membership.tenant_status === null) {
      // The membership is active but the tenant row is not visible, which contradicts the
      // policy in 0004. Refusing is the only safe reading.
      throw new MembershipRequiredError('tenant_unverifiable');
    }
    if (membership.tenant_status !== 'active') {
      throw new AuthorizationDeniedError('tenant_not_active');
    }
    const role = membership.role_id;
    if (!isTenantRoleId(role)) {
      this.logger.error(
        { membershipStatus: membership.membership_status },
        'tenant membership names a non-tenant role',
      );
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }
    const permissions = await this.loadRolePermissions(userId, role, 'tenant');
    return createTenantContext({
      userId,
      tenantId: membership.tenant_id,
      tenantRole: role,
      permissions,
    });
  }

  /**
   * Loads a role's grants from the database.
   *
   * Two refusals live here, and both are RBAC-169: a role that does not exist, and a role
   * whose stored scope contradicts the namespace it was found in. A permission key the build
   * does not know is refused too — that is catalogue drift, and answering it by ignoring the
   * key would silently widen whatever the role means.
   */
  private async loadRolePermissions(
    userId: string,
    roleId: string,
    expectedScope: RoleScope,
  ): Promise<ReadonlySet<Permission>> {
    let rows: readonly CatalogueRow[];
    try {
      rows = await this.inScope(
        { userId, tenantId: null },
        async (tx) => (await tx.query<CatalogueRow>(CATALOGUE_SQL, [roleId])).rows,
      );
    } catch (error) {
      rethrowIfTyped(error);
      throw new CatalogueUnavailableError('catalogue_unavailable');
    }

    const head = rows[0];
    if (head === undefined) {
      this.logger.error({ roleScope: expectedScope }, 'role is not present in the catalogue');
      throw new CatalogueUnavailableError('unknown_role');
    }
    if (head.role_scope !== expectedScope) {
      this.logger.error(
        { roleScope: expectedScope, storedScope: head.role_scope },
        'role is stored in a different namespace than the table it was read from',
      );
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }

    const granted: Permission[] = [];
    for (const row of rows) {
      if (row.permission_key === null) {
        continue;
      }
      if (!isPermission(row.permission_key)) {
        this.logger.error(
          { roleScope: expectedScope },
          'catalogue contains an unknown permission key',
        );
        throw new CatalogueUnavailableError('unknown_permission_key');
      }
      granted.push(row.permission_key);
    }
    return immutablePermissionSet(granted);
  }

  /** Refuses an actor id that is not a UUID: it cannot have come from a verified session. */
  private assertActor(userId: string): void {
    if (!UUID_PATTERN.test(userId)) {
      throw new UnauthenticatedError('missing_actor');
    }
  }

  /**
   * Runs `work` in a transaction bound to `scope`.
   *
   * `withTransaction` is the only supported way to touch tenant-owned tables: it writes the
   * transaction-local context, reads it back, and aborts if it did not land.
   */
  private async inScope<T>(scope: RequestScope, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const client = await this.database.connect();
    try {
      return await withTransaction(client, scope, work);
    } finally {
      client.release();
    }
  }
}

/** The actor a denial is recorded against, derived from whichever context failed. */
function actorOf(context: AuthorizationContext): DenialActor {
  return context.kind === 'platform'
    ? { userId: context.userId, tenantId: null }
    : { userId: context.userId, tenantId: context.tenantId };
}
