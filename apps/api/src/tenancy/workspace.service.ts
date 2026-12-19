import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import {
  type AddWorkspaceMemberRequest,
  type AutomationBinding,
  type UpdateWorkspaceMemberRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDetailResponse,
  type WorkspaceListResponse,
  type WorkspaceMember,
  type WorkspaceMembersResponse,
  type WorkspaceSummary,
} from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import {
  AuthorizationService,
  type AuthorizationEvaluator,
} from '../authorization/authorization.service';
import type { TenantContext, WorkspaceContext } from '../authorization/contexts';
import { CatalogueUnavailableError } from '../authorization/authorization.errors';
import {
  isWorkspaceRoleId,
  TENANT_ADMINISTERS_ALL_WORKSPACES,
  type WorkspaceRoleId,
} from '../authorization/permissions';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { getRequestId } from '../common/logging/request-context';
import { DatabaseService } from '../database/database.service';
import { EntitlementResolver } from '../entitlements/entitlement.resolver';
import type { Transaction } from '../database/transaction';
import { insertUnprovisionedBinding, isAutomationBindingState } from './automation-binding';
import { canTransitionWorkspaceStatus, isMembershipStatus, isWorkspaceStatus } from './lifecycle';
import { assertRowWritten, isUniqueViolation, runScoped } from './scoped-transaction';
import { deriveSlug, normalizeSlug, withDisambiguator } from './slug';
import {
  InvalidStatusTransitionError,
  MemberNotFoundError,
  MembershipExistsError,
  SlugTakenError,
  TargetNotTenantMemberError,
  TenancyUnavailableError,
  TenancyWorkspaceNotFoundError,
  WorkspaceArchivedError,
} from './tenancy.errors';

/**
 * Workspace lifecycle and workspace membership, inside exactly one tenant.
 *
 * ## The two rules that shape every query here
 *
 *  1. **A workspace belongs to exactly one tenant, and that is a fact of the schema.**
 *     `workspaces` carries `unique (id, tenant_id)` and `workspace_memberships` references the
 *     pair, so a cross-tenant workspace is unrepresentable rather than merely refused
 *     (ADR-012 §2). This service never writes `tenant_id` after the insert, and the contract
 *     has no field for it: `updateWorkspace` cannot move a workspace even if a future
 *     refactor forgets, because the statement has no column to set.
 *
 *  2. **Tenant membership is re-checked on every read, by join.** Removing or suspending a
 *     tenant membership must make that person's workspace access unusable *immediately*, even
 *     though their `workspace_memberships` rows are kept for history. Relying on the session
 *     claim the guard resolved a millisecond ago would be one refactor away from stale
 *     authority, so each read joins `tenant_memberships … and status = 'active'`. The join can
 *     only ever *deny*, which is why it is safe to keep in every statement.
 *
 * ## Archived workspaces
 *
 * Archiving is reversible and keeps rows, memberships and history. It therefore refuses
 * privileged changes (`WorkspaceArchivedError`) and allows exactly one operation: restore.
 * A *suspended* workspace never reaches this service at all — the authorization layer refuses
 * it wholesale while resolving context.
 */
@Injectable()
export class WorkspaceService {
  private readonly logger: Logger;

  constructor(
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationEvaluator,
    @Inject(EntitlementResolver) private readonly entitlements: EntitlementResolver,
  ) {
    this.logger = rootLogger.child({ component: 'tenancy.workspace' });
  }

  /** How many slug candidates to try before giving up. See `TenantService.SLUG_ATTEMPTS`. */
  private static readonly SLUG_ATTEMPTS = 6;

  // ── Workspace lifecycle ───────────────────────────────────────────────────────

  /**
   * Creates a workspace in the caller's tenant, and its unprovisioned automation binding.
   *
   * The permission is asserted here rather than only declared on the route because
   * `TenantGuard` refuses a workspace-scope permission on a route that names no workspace
   * (`workspace_selector_required`) — creating one cannot name one yet. The route therefore
   * declares the tenant-scope authority that the catalogue grants to exactly the same roles,
   * and this assertion evaluates `workspace.create` itself through the same evaluator.
   */
  async createWorkspace(
    context: TenantContext,
    input: { readonly name: string },
  ): Promise<WorkspaceDetailResponse> {
    // `assertPermission` evaluates `workspace.create` through the same catalogue logic the
    // guards use, records a denial, and raises the refusal. A tenant context *can* satisfy a
    // workspace-scope permission — the role holds it — so this is the real check, not a
    // workaround: it is only the guard's selector rule that cannot express it here.
    await this.authorization.assertPermission(context, 'workspace.create');
    // No-op while BILLING_ENFORCEMENT is off; otherwise refuses at the plan's workspace limit.
    await this.entitlements.assertWorkspaceCapacity(context.tenantId);

    const base = deriveSlug(input.name, 'workspace');

    for (let attempt = 0; attempt < WorkspaceService.SLUG_ATTEMPTS; attempt += 1) {
      const slug =
        attempt === 0 ? base : withDisambiguator(base, randomUUID().replace(/-/gu, '').slice(0, 8));
      try {
        return await this.insertWorkspace(context, { name: input.name, slug });
      } catch (error) {
        if (isUniqueViolation(error, 'workspaces_tenant_slug_unique')) {
          // Slug uniqueness is per tenant, so the retry is cheap and reveals nothing about
          // other tenants: the constraint is the authority, not a prior select.
          continue;
        }
        throw error;
      }
    }

    this.logger.error({ slugBaseLength: base.length }, 'exhausted workspace slug candidates');
    throw new SlugTakenError('slug_taken');
  }

  private async insertWorkspace(
    context: TenantContext,
    input: { readonly name: string; readonly slug: string },
  ): Promise<WorkspaceDetailResponse> {
    const workspaceId = randomUUID();

    return runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        // `tenant_id` comes from the verified context and from nowhere else: the contract has
        // no field for it, so a client cannot place a workspace in another tenant.
        const inserted = await tx.query(
          `insert into workspaces (id, tenant_id, name, slug, status)
           values ($1, $2, $3, $4, 'active')`,
          [workspaceId, context.tenantId, input.name, input.slug],
        );
        assertRowWritten(inserted.rowCount, 'workspace_write_refused');

        await insertUnprovisionedBinding(tx, {
          tenantId: context.tenantId,
          workspaceId,
        });

        await this.audit.record(tx, {
          action: 'workspace.created',
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          workspaceId,
          targetType: 'workspace',
          targetId: workspaceId,
          requestId: getRequestId() ?? null,
          metadata: { slug: input.slug },
        });

        const row = await this.selectWorkspace(tx, context.tenantId, workspaceId, context.userId);
        if (row === null) {
          throw new TenancyUnavailableError('workspace_write_refused');
        }
        return this.toDetail(row);
      },
    );
  }

  /**
   * The workspaces the caller may enter in this tenant.
   *
   * A caller holding `tenant.workspaces.admin_all` (owner, administrator) sees the tenant's
   * workspaces; everybody else sees only the workspaces where they hold an active membership.
   * Both branches still require an active *tenant* membership, which is the join below: the
   * listing is the first thing a suspended membership must lose.
   */
  async listWorkspacesForCaller(context: TenantContext): Promise<WorkspaceListResponse> {
    const administerAll = context.permissions.has(TENANT_ADMINISTERS_ALL_WORKSPACES);

    const rows = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) =>
        (
          await tx.query<WorkspaceRow>(
            `select w.id, w.name, w.slug, w.status, w.created_at, w.updated_at
             from workspaces w
             join tenant_memberships tm
               on tm.tenant_id = w.tenant_id
              and tm.user_id = $2
              and tm.status = 'active'
             where w.tenant_id = $1
               and ($3::boolean
                    or exists (
                      select 1 from workspace_memberships wm
                      where wm.workspace_id = w.id
                        and wm.tenant_id = w.tenant_id
                        and wm.user_id = $2
                        and wm.status = 'active'
                    ))
             order by w.created_at asc, w.id asc`,
            [context.tenantId, context.userId, administerAll],
          )
        ).rows,
    );

    const workspaces: WorkspaceSummary[] = [];
    for (const row of rows) {
      workspaces.push(this.toSummary(row));
    }
    return { workspaces };
  }

  /** One workspace plus its automation binding, read inside the caller's tenant. */
  async getWorkspaceForCaller(context: WorkspaceContext): Promise<WorkspaceDetailResponse> {
    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => this.selectWorkspace(tx, context.tenantId, context.workspaceId, context.userId),
    );
    if (row === null) {
      throw new TenancyWorkspaceNotFoundError('workspace_not_found');
    }
    return this.toDetail(row);
  }

  /** Updates the workspace profile: name and slug only. Never `tenant_id`, never `status`. */
  async updateWorkspace(
    context: WorkspaceContext,
    input: UpdateWorkspaceRequest,
  ): Promise<WorkspaceDetailResponse> {
    this.assertWritable(context);
    const slug = input.slug === undefined ? null : normalizeSlug(input.slug);

    try {
      const row = await runScoped(
        this.database,
        { userId: context.userId, tenantId: context.tenantId },
        async (tx) => {
          const updated = await tx.query(
            `update workspaces
             set name = coalesce($3, name),
                 slug = coalesce($4, slug),
                 updated_at = now()
             where id = $1 and tenant_id = $2`,
            [context.workspaceId, context.tenantId, input.name ?? null, slug],
          );
          assertRowWritten(updated.rowCount, 'workspace_write_refused');

          await this.audit.record(tx, {
            action: 'workspace.updated',
            outcome: 'success',
            actorId: context.userId,
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
            targetType: 'workspace',
            targetId: context.workspaceId,
            requestId: getRequestId() ?? null,
            metadata: { nameChanged: input.name !== undefined, slugChanged: slug !== null },
          });

          return this.selectWorkspace(tx, context.tenantId, context.workspaceId, context.userId);
        },
      );
      if (row === null) {
        throw new TenancyWorkspaceNotFoundError('workspace_not_found');
      }
      return this.toDetail(row);
    } catch (error) {
      if (isUniqueViolation(error, 'workspaces_tenant_slug_unique')) {
        throw new SlugTakenError('slug_taken');
      }
      throw error;
    }
  }

  /** Archives the workspace: reversible, keeps every row, and refuses writes until restored. */
  async archiveWorkspace(context: WorkspaceContext): Promise<WorkspaceDetailResponse> {
    return this.transitionWorkspace(context, 'archived', 'workspace.archived');
  }

  /** Restores an archived workspace. The one operation an archived workspace allows. */
  async restoreWorkspace(context: WorkspaceContext): Promise<WorkspaceDetailResponse> {
    return this.transitionWorkspace(context, 'active', 'workspace.restored');
  }

  /** One implementation of the archived/active move, with the audit row that records it. */
  private async transitionWorkspace(
    context: WorkspaceContext,
    target: 'active' | 'archived',
    action: string,
  ): Promise<WorkspaceDetailResponse> {
    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const current = await this.selectWorkspace(
          tx,
          context.tenantId,
          context.workspaceId,
          context.userId,
        );
        if (current === null) {
          throw new TenancyWorkspaceNotFoundError('workspace_not_found');
        }
        if (!isWorkspaceStatus(current.status)) {
          this.logger.error({ workspaceStatus: 'unrecognised' }, 'workspace status unknown');
          throw new TenancyUnavailableError('unreadable_state');
        }
        if (!canTransitionWorkspaceStatus(current.status, target)) {
          throw new InvalidStatusTransitionError('invalid_status_transition');
        }

        // `archived_at` moves with `status` because `workspaces_archived_consistent` requires
        // the pair to agree; letting them disagree is a state the database refuses outright.
        const updated =
          target === 'archived'
            ? await tx.query(
                `update workspaces
                 set status = 'archived', archived_at = now(), updated_at = now()
                 where id = $1 and tenant_id = $2 and status = $3`,
                [context.workspaceId, context.tenantId, current.status],
              )
            : await tx.query(
                `update workspaces
                 set status = 'active', archived_at = null, updated_at = now()
                 where id = $1 and tenant_id = $2 and status = $3`,
                [context.workspaceId, context.tenantId, current.status],
              );
        if ((updated.rowCount ?? 0) !== 1) {
          throw new InvalidStatusTransitionError('invalid_status_transition');
        }

        await this.audit.record(tx, {
          action,
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          workspaceId: context.workspaceId,
          targetType: 'workspace',
          targetId: context.workspaceId,
          requestId: getRequestId() ?? null,
          metadata: { from: current.status, to: target },
        });

        return this.selectWorkspace(tx, context.tenantId, context.workspaceId, context.userId);
      },
    );
    if (row === null) {
      throw new TenancyWorkspaceNotFoundError('workspace_not_found');
    }
    return this.toDetail(row);
  }

  // ── Workspace membership ──────────────────────────────────────────────────────

  /**
   * The workspace's members.
   *
   * Only people whose *tenant* membership is active are listed. A row for somebody who was
   * removed from the tenant would be a statement about access they do not have, and the
   * history that made them ineligible lives in `tenant_memberships`, where an administrator
   * reads it.
   */
  async getWorkspaceMembers(context: WorkspaceContext): Promise<WorkspaceMembersResponse> {
    const rows = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) =>
        (
          await tx.query<WorkspaceMemberRow>(
            `select wm.user_id, wm.role_id, wm.status, wm.created_at, u.display_name
             from workspace_memberships wm
             join tenant_memberships tm
               on tm.tenant_id = wm.tenant_id
              and tm.user_id = wm.user_id
              and tm.status = 'active'
             join users u on u.id = wm.user_id
             where wm.workspace_id = $1
               and wm.tenant_id = $2
               and wm.status <> 'removed'
             order by wm.created_at asc, wm.user_id asc
             limit 200`,
            [context.workspaceId, context.tenantId],
          )
        ).rows,
    );

    const members: WorkspaceMember[] = [];
    for (const row of rows) {
      const member = this.toMember(row);
      if (member !== null) {
        members.push(member);
      }
    }
    return { members };
  }

  /**
   * Adds an existing tenant member to the workspace.
   *
   * Tenant membership is the prerequisite (ADR-012 §1), so a target without an active one is
   * refused rather than quietly granted workspace access they could not use.
   *
   * A previously *removed* workspace membership is reactivated instead of inserted: the unique
   * index on `(workspace_id, user_id)` means a second row is impossible, and the row is the
   * person's history in this workspace. An *active* duplicate is a conflict — the request is
   * asking for a state that already holds.
   */
  async addWorkspaceMember(
    context: WorkspaceContext,
    input: AddWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    this.assertWritable(context);

    try {
      const row = await runScoped(
        this.database,
        { userId: context.userId, tenantId: context.tenantId },
        async (tx) => {
          const tenantMembership = (
            await tx.query<{ status: string }>(
              `select status from tenant_memberships where tenant_id = $1 and user_id = $2`,
              [context.tenantId, input.userId],
            )
          ).rows[0];
          if (tenantMembership === undefined || tenantMembership.status !== 'active') {
            throw new TargetNotTenantMemberError('target_not_tenant_member');
          }

          const existing = (
            await tx.query<{ status: string }>(
              `select status from workspace_memberships
               where workspace_id = $1 and tenant_id = $2 and user_id = $3
               for update`,
              [context.workspaceId, context.tenantId, input.userId],
            )
          ).rows[0];

          if (existing === undefined) {
            const inserted = await tx.query(
              `insert into workspace_memberships
                 (id, tenant_id, workspace_id, user_id, role_id, status)
               values ($1, $2, $3, $4, $5, 'active')`,
              [randomUUID(), context.tenantId, context.workspaceId, input.userId, input.role],
            );
            assertRowWritten(inserted.rowCount, 'workspace_write_refused');
            await this.audit.record(tx, {
              action: 'workspace.member.added',
              outcome: 'success',
              actorId: context.userId,
              tenantId: context.tenantId,
              workspaceId: context.workspaceId,
              targetType: 'membership',
              targetId: input.userId,
              requestId: getRequestId() ?? null,
              metadata: { role: input.role },
            });
          } else if (existing.status === 'removed') {
            const reactivated = await tx.query(
              `update workspace_memberships set status = 'active', role_id = $4, updated_at = now()
               where workspace_id = $1 and tenant_id = $2 and user_id = $3`,
              [context.workspaceId, context.tenantId, input.userId, input.role],
            );
            assertRowWritten(reactivated.rowCount, 'workspace_write_refused');
            await this.audit.record(tx, {
              action: 'workspace.member.readded',
              outcome: 'success',
              actorId: context.userId,
              tenantId: context.tenantId,
              workspaceId: context.workspaceId,
              targetType: 'membership',
              targetId: input.userId,
              requestId: getRequestId() ?? null,
              metadata: { role: input.role },
            });
          } else {
            throw new MembershipExistsError('membership_exists');
          }

          return this.selectMemberRow(tx, context.tenantId, context.workspaceId, input.userId);
        },
      );

      if (row === null) {
        throw new MemberNotFoundError('member_not_found');
      }
      const member = this.toMember(row);
      if (member === null) {
        throw new CatalogueUnavailableError('role_scope_mismatch');
      }
      return member;
    } catch (error) {
      // The unique index is the authority: two concurrent adds both see "no row" above, and
      // exactly one insert wins. The loser is a conflict, not a server error.
      if (isUniqueViolation(error, 'workspace_memberships_unique')) {
        throw new MembershipExistsError('membership_exists');
      }
      throw error;
    }
  }

  /** Changes a workspace member's role. */
  async updateWorkspaceMemberRole(
    context: WorkspaceContext,
    targetUserId: string,
    input: UpdateWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    this.assertWritable(context);
    const role: WorkspaceRoleId = input.role;

    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const existing = (
          await tx.query<{ role_id: string; status: string }>(
            `select role_id, status from workspace_memberships
             where workspace_id = $1 and tenant_id = $2 and user_id = $3
             for update`,
            [context.workspaceId, context.tenantId, targetUserId],
          )
        ).rows[0];
        if (existing === undefined || existing.status === 'removed') {
          throw new MemberNotFoundError('member_not_found');
        }

        if (existing.role_id !== role) {
          const updated = await tx.query(
            `update workspace_memberships set role_id = $4, updated_at = now()
             where workspace_id = $1 and tenant_id = $2 and user_id = $3`,
            [context.workspaceId, context.tenantId, targetUserId, role],
          );
          assertRowWritten(updated.rowCount, 'workspace_write_refused');
          await this.audit.record(tx, {
            action: 'workspace.member.role_changed',
            outcome: 'success',
            actorId: context.userId,
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
            targetType: 'membership',
            targetId: targetUserId,
            requestId: getRequestId() ?? null,
            metadata: { from: existing.role_id, to: role },
          });
        }

        return this.selectMemberRow(tx, context.tenantId, context.workspaceId, targetUserId);
      },
    );

    if (row === null) {
      throw new MemberNotFoundError('member_not_found');
    }
    const member = this.toMember(row);
    if (member === null) {
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }
    return member;
  }

  /** Ends a workspace membership by status. The tenant membership is untouched. */
  async removeWorkspaceMember(context: WorkspaceContext, targetUserId: string): Promise<void> {
    this.assertWritable(context);

    await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const updated = await tx.query(
          `update workspace_memberships set status = 'removed', updated_at = now()
           where workspace_id = $1 and tenant_id = $2 and user_id = $3 and status <> 'removed'`,
          [context.workspaceId, context.tenantId, targetUserId],
        );
        if ((updated.rowCount ?? 0) !== 1) {
          throw new MemberNotFoundError('member_not_found');
        }

        await this.audit.record(tx, {
          action: 'workspace.member.removed',
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          workspaceId: context.workspaceId,
          targetType: 'membership',
          targetId: targetUserId,
          requestId: getRequestId() ?? null,
        });
      },
    );
  }

  // ── Shared internals ──────────────────────────────────────────────────────────

  /** An archived workspace refuses privileged changes; restoring is the way back. */
  private assertWritable(context: WorkspaceContext): void {
    if (context.workspaceStatus === 'archived') {
      throw new WorkspaceArchivedError('workspace_archived');
    }
  }

  /**
   * Reads one workspace with its binding, re-checking the caller's tenant membership by join.
   *
   * `left join` on the binding so a workspace whose binding is missing is still readable as a
   * row — `toDetail` then refuses to describe it as anything, rather than inventing a state.
   */
  private async selectWorkspace(
    tx: Transaction,
    tenantId: string,
    workspaceId: string,
    callerId: string,
  ): Promise<WorkspaceRow | null> {
    const rows = (
      await tx.query<WorkspaceRow>(
        `select w.id, w.name, w.slug, w.status, w.created_at, w.updated_at,
                b.provider, b.state, b.external_project_ref
         from workspaces w
         join tenant_memberships tm
           on tm.tenant_id = w.tenant_id
          and tm.user_id = $3
          and tm.status = 'active'
         left join automation_environment_bindings b
           on b.workspace_id = w.id
          and b.tenant_id = w.tenant_id
         where w.id = $1 and w.tenant_id = $2`,
        [workspaceId, tenantId, callerId],
      )
    ).rows;
    return rows[0] ?? null;
  }

  private async selectMemberRow(
    tx: Transaction,
    tenantId: string,
    workspaceId: string,
    targetUserId: string,
  ): Promise<WorkspaceMemberRow | null> {
    const rows = (
      await tx.query<WorkspaceMemberRow>(
        `select wm.user_id, wm.role_id, wm.status, wm.created_at, u.display_name
         from workspace_memberships wm
         join users u on u.id = wm.user_id
         where wm.workspace_id = $1 and wm.tenant_id = $2 and wm.user_id = $3`,
        [workspaceId, tenantId, targetUserId],
      )
    ).rows;
    return rows[0] ?? null;
  }

  private toSummary(row: WorkspaceRow): WorkspaceSummary {
    if (!isWorkspaceStatus(row.status)) {
      this.logger.error({ workspaceStatus: 'unrecognised' }, 'workspace has an unknown status');
      throw new TenancyUnavailableError('unreadable_state');
    }
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private toDetail(row: WorkspaceRow): WorkspaceDetailResponse {
    return { workspace: this.toSummary(row), automationBinding: this.toBinding(row) };
  }

  /**
   * The binding as the API may describe it.
   *
   * A missing row, a state outside the two Phase 4 values, or a non-null project reference all
   * mean the same thing to a reader: this build cannot say what the workspace's automation
   * environment is, so it says nothing rather than something wrong. The check constraint makes
   * the last two unreachable; the refusal is here so a future migration cannot quietly widen
   * what this endpoint reports.
   */
  private toBinding(row: WorkspaceRow): AutomationBinding {
    if (row.provider === null || row.state === null) {
      this.logger.error({ workspaceId: row.id }, 'workspace has no automation binding');
      throw new TenancyUnavailableError('unreadable_state');
    }
    if (!isAutomationBindingState(row.state) || row.external_project_ref !== null) {
      this.logger.error(
        { workspaceId: row.id, bindingState: row.state },
        'binding is outside the phase-4 contract',
      );
      throw new TenancyUnavailableError('unreadable_state');
    }
    return { provider: row.provider, state: row.state, externalProjectRef: null };
  }

  private toMember(row: WorkspaceMemberRow): WorkspaceMember | null {
    if (!isWorkspaceRoleId(row.role_id) || !isMembershipStatus(row.status)) {
      this.logger.error({ roleScope: 'workspace' }, 'workspace membership outside the catalogue');
      return null;
    }
    return {
      userId: row.user_id,
      role: row.role_id,
      status: row.status,
      displayName: row.display_name,
      joinedAt: row.created_at.toISOString(),
    };
  }
}

/** `workspaces` row joined to its automation binding. */
interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly provider: string | null;
  readonly state: string | null;
  readonly external_project_ref: string | null;
}

/** A workspace membership as listed to a client. */
interface WorkspaceMemberRow {
  readonly user_id: string;
  readonly role_id: string;
  readonly status: string;
  readonly created_at: Date;
  readonly display_name: string | null;
}
