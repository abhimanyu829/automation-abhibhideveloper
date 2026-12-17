import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import {
  type AssignableTenantRole,
  type MemberPageQuery,
  type TenantListResponse,
  type TenantMember,
  type TenantMembersResponse,
  type TenantMembershipEntry,
  type TenantSummary,
  type UpdateTenantMemberRequest,
  type UpdateTenantRequest,
} from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import {
  AuthorizationDeniedError,
  CatalogueUnavailableError,
  MembershipRequiredError,
} from '../authorization/authorization.errors';
import type { TenantContext } from '../authorization/contexts';
import type { Permission } from '../authorization/permissions';
import { isTenantRoleId } from '../authorization/permissions';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { getRequestId } from '../common/logging/request-context';
import { DatabaseService } from '../database/database.service';
import { SCOPE_SETTING_KEYS, type Transaction } from '../database/transaction';
import { insertUnprovisionedBinding } from './automation-binding';
import {
  canTransitionMembershipStatus,
  canTransitionTenantStatus,
  isMembershipStatus,
  isTenantStatus,
  refusesOwnerLoss,
  TENANT_OWNER_ROLE,
  TENANT_RECOVERY_ROLE,
} from './lifecycle';
import { assertRowWritten, isUniqueViolation, runScoped } from './scoped-transaction';
import { deriveSlug, normalizeSlug, withDisambiguator } from './slug';
import {
  InvalidStatusTransitionError,
  LastOwnerRequiredError,
  MemberNotFoundError,
  OwnershipTransferRefusedError,
  SlugTakenError,
  TenancyUnavailableError,
  TenantNotFoundError,
} from './tenancy.errors';

/**
 * Tenant lifecycle, tenant membership management, and the last-owner invariant.
 *
 * ## What this service is the only implementation of
 *
 *  - **Onboarding is one transaction.** A tenant row, the creator's owner membership, the
 *    default workspace and that workspace's unprovisioned automation binding are written
 *    together, so a failure anywhere leaves nothing behind — no tenant without an owner, no
 *    owner without a workspace (ADR-012 Consequences: "an unfinished onboarding cannot be
 *    represented"). The bootstrap order is the one the RLS policies require: insert the tenant
 *    while `app.user_id` is set and no tenant is, then set `app.tenant_id` to the new id, then
 *    write the rows the tenant policies accept.
 *
 *  - **The last-owner invariant is checked under a row lock.** Every operation that can end an
 *    owner — removal, demotion, suspension — first takes `select … for update` on the tenant's
 *    active owner rows and only then decides. Two concurrent removals therefore cannot each
 *    observe "another owner exists": the second waits for the first to commit, re-reads, and
 *    refuses. The predicate itself is pure (`refusesOwnerLoss`) and unit tested; the lock is
 *    what makes the answer true.
 *
 *  - **A tenant is never deleted and a membership is never deleted.** `0004` grants no DELETE
 *    policy, and ending access is a status change (`removed`), which is what keeps the history
 *    of who had access coherent.
 *
 * ## What it deliberately does not do
 *
 * Ownership transfer, invitations and tenant closure are separate slices. `tenant_owner` is
 * not assignable through `updateMemberRole` (the contract refuses it), and no route here
 * writes `tenants.status = 'closed'` — `tenants_closed_consistent` pairs that with `closed_at`,
 * which the closure flow owns.
 */
@Injectable()
export class TenantService {
  private readonly logger: Logger;

  constructor(
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(AuditService) private readonly audit: AuditService,
    // Explicit tokens everywhere, including class-typed parameters: the test transform does
    // not emit `design:paramtypes`, so a bare class type would arrive undefined (ADR-006).
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {
    this.logger = rootLogger.child({ component: 'tenancy' });
  }

  /**
   * How many slug candidates to try before giving up.
   *
   * The first candidate is the name-derived base; each retry appends random characters, so a
   * collision this many times in a row means the store is behaving impossibly rather than that
   * the name is popular. Bounded so a pathological loop cannot hold a connection.
   */
  private static readonly SLUG_ATTEMPTS = 6;

  /** The name and slug of the workspace every new tenant starts with. */
  private static readonly DEFAULT_WORKSPACE_NAME = 'General';
  private static readonly DEFAULT_WORKSPACE_SLUG = 'general';

  // ── Tenant lifecycle ───────────────────────────────────────────────────────────

  /**
   * Creates a tenant, its owner membership, a default workspace and that workspace's
   * unprovisioned automation binding, in one transaction.
   *
   * No permission is required and none exists to require: an authenticated caller with no
   * tenant yet is exactly who onboards. `tenants_insert` (0004) encodes the same rule at the
   * database — an insert needs an authenticated user, not a membership.
   */
  async createTenant(input: {
    readonly userId: string;
    readonly name: string;
  }): Promise<TenantSummary> {
    const base = deriveSlug(input.name, 'tenant');

    for (let attempt = 0; attempt < TenantService.SLUG_ATTEMPTS; attempt += 1) {
      const slug =
        attempt === 0 ? base : withDisambiguator(base, randomUUID().replace(/-/gu, '').slice(0, 8));
      try {
        return await this.bootstrapTenant({ userId: input.userId, name: input.name, slug });
      } catch (error) {
        if (isUniqueViolation(error, 'tenants_slug_key')) {
          // Another tenant already holds this handle. Retrying in a *new* transaction is what
          // keeps this free of savepoints: an aborted transaction cannot continue, and the
          // whole onboarding has to be atomic anyway.
          continue;
        }
        throw error;
      }
    }

    this.logger.error({ slugBaseLength: base.length }, 'exhausted slug candidates');
    throw new SlugTakenError('slug_taken');
  }

  /** The one transaction onboarding consists of. See the class comment for the ordering. */
  private async bootstrapTenant(input: {
    readonly userId: string;
    readonly name: string;
    readonly slug: string;
  }): Promise<TenantSummary> {
    const tenantId = randomUUID();
    const membershipId = randomUUID();
    const workspaceId = randomUUID();

    return runScoped(this.database, { userId: input.userId, tenantId: null }, async (tx) => {
      // 1. The tenant itself. No `returning`: the new row would have to satisfy the SELECT
      // policy, which needs a membership that does not exist yet, so it is re-read after the
      // context is established instead (hard constraint: an insert returns no row here).
      const inserted = await tx.query(
        `insert into tenants (id, name, slug, status) values ($1, $2, $3, 'active')`,
        [tenantId, input.name, input.slug],
      );
      assertRowWritten(inserted.rowCount, 'tenant_write_refused');

      // 2. Adopt the tenant for the rest of this transaction, exactly as the policies expect.
      //    `is_local => true` keeps it inside the transaction; a pooled connection can never
      //    carry it into another request.
      await tx.query(`select set_config($1, $2, true)`, [SCOPE_SETTING_KEYS.tenantId, tenantId]);

      // 3. The creator owns what they created. This is the membership that makes the tenant
      //    reachable afterwards, so it is written before anything else can fail.
      const membership = await tx.query(
        `insert into tenant_memberships (id, tenant_id, user_id, role_id, status)
         values ($1, $2, $3, $4, 'active')`,
        [membershipId, tenantId, input.userId, TENANT_OWNER_ROLE],
      );
      assertRowWritten(membership.rowCount, 'membership_write_refused');

      // 4. A tenant without a workspace has nothing to do, so the first one arrives with it.
      const workspace = await tx.query(
        `insert into workspaces (id, tenant_id, name, slug, status)
         values ($1, $2, $3, $4, 'active')`,
        [
          workspaceId,
          tenantId,
          TenantService.DEFAULT_WORKSPACE_NAME,
          TenantService.DEFAULT_WORKSPACE_SLUG,
        ],
      );
      assertRowWritten(workspace.rowCount, 'workspace_write_refused');

      // 5. The binding says, truthfully, that this workspace has no automation environment.
      //    The discipline for that value lives in `automation-binding.ts` and in the check
      //    constraint; nothing here may pass a project reference.
      await insertUnprovisionedBinding(tx, { tenantId, workspaceId });

      await this.audit.record(tx, {
        action: 'tenant.created',
        outcome: 'success',
        actorId: input.userId,
        tenantId,
        targetType: 'tenant',
        targetId: tenantId,
        requestId: getRequestId() ?? null,
        metadata: { slug: input.slug },
      });
      await this.audit.record(tx, {
        action: 'workspace.created',
        outcome: 'success',
        actorId: input.userId,
        tenantId,
        workspaceId,
        targetType: 'workspace',
        targetId: workspaceId,
        requestId: getRequestId() ?? null,
        metadata: { default: true },
      });

      // 6. Re-read: now that the transaction is scoped to the tenant the row is visible, and
      //    the answer is what the database stored rather than what we hoped to store.
      const row = await this.selectTenant(tx, tenantId);
      if (row === null) {
        throw new TenancyUnavailableError('tenant_write_refused');
      }
      return this.toSummary(row);
    });
  }

  /** The caller's own enterable memberships. Reads nothing it does not already own. */
  async listTenantsForUser(userId: string): Promise<TenantListResponse> {
    const rows = await runScoped(
      this.database,
      { userId, tenantId: null },
      async (tx) =>
        (
          await tx.query<MembershipTenantRow>(
            `select m.tenant_id,
                  m.role_id,
                  m.status as membership_status,
                  m.created_at,
                  t.name as tenant_name,
                  t.slug as tenant_slug,
                  t.status as tenant_status
           from tenant_memberships m
           left join tenants t on t.id = m.tenant_id
           where m.user_id = $1
             and m.status = 'active'
           order by m.created_at asc`,
            [userId],
          )
        ).rows,
    );

    const tenants: TenantMembershipEntry[] = [];
    for (const row of rows) {
      const entry = this.toMembershipEntry(row);
      if (entry !== null) {
        tenants.push(entry);
      }
    }
    return { tenants };
  }

  /** One tenant, read inside its own context. The guard has already verified the membership. */
  async getTenantForCaller(context: TenantContext): Promise<TenantSummary> {
    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => this.selectTenant(tx, context.tenantId),
    );
    if (row === null) {
      throw new TenantNotFoundError('tenant_not_found');
    }
    return this.toSummary(row);
  }

  /**
   * Updates the tenant profile: name and slug only.
   *
   * `status` is not in the contract, so a body carrying it fails validation before this method
   * runs; there is also no status assignment below, so the allowlist is a property of the code
   * rather than of a filter that could be bypassed. The slug is *not* re-derived when only the
   * name changes: the handle is already published in URLs and in whatever people bookmarked.
   */
  async updateTenant(context: TenantContext, input: UpdateTenantRequest): Promise<TenantSummary> {
    const slug = input.slug === undefined ? null : normalizeSlug(input.slug);

    try {
      const row = await runScoped(
        this.database,
        { userId: context.userId, tenantId: context.tenantId },
        async (tx) => {
          const updated = await tx.query(
            `update tenants
             set name = coalesce($2, name),
                 slug = coalesce($3, slug),
                 updated_at = now()
             where id = $1`,
            [context.tenantId, input.name ?? null, slug],
          );
          assertRowWritten(updated.rowCount, 'tenant_write_refused');

          await this.audit.record(tx, {
            action: 'tenant.updated',
            outcome: 'success',
            actorId: context.userId,
            tenantId: context.tenantId,
            targetType: 'tenant',
            targetId: context.tenantId,
            requestId: getRequestId() ?? null,
            metadata: {
              nameChanged: input.name !== undefined,
              slugChanged: slug !== null,
            },
          });

          return this.selectTenant(tx, context.tenantId);
        },
      );
      if (row === null) {
        throw new TenantNotFoundError('tenant_not_found');
      }
      return this.toSummary(row);
    } catch (error) {
      if (isUniqueViolation(error, 'tenants_slug_key')) {
        throw new SlugTakenError('slug_taken');
      }
      throw error;
    }
  }

  /**
   * Suspends the tenant: every context for it stops resolving, for everybody.
   *
   * This is the reversible counterpart of closure, so it takes `tenant.update` — the same
   * authority that may edit the profile — and not `tenant.close`, which is owner-only and
   * terminal.
   */
  async suspendTenant(context: TenantContext): Promise<TenantSummary> {
    return this.transitionTenant(context, 'suspended', 'tenant.suspended');
  }

  /**
   * Reactivates a suspended tenant.
   *
   * ## Why this method does not take a `TenantContext`
   *
   * `AuthorizationService.resolveTenantContext` refuses any tenant whose status is not
   * `active` (`tenant_not_active`), so the one operation that undoes a suspension cannot be
   * reached through a tenant context — and therefore cannot be reached through
   * `@RequirePermission`. This is the single documented exception in the slice, and it is
   * deliberately narrow:
   *
   *  - the caller must hold an **active** membership in exactly that tenant, read from
   *    `tenant_memberships` in this request (never from a claim in the session);
   *  - the role must be `TENANT_RECOVERY_ROLE` (`tenant_owner`), the only role the catalogue
   *    grants `tenant.close`, so recovery belongs to the same authority that could have closed
   *    the tenant;
   *  - the write itself is conditional on the stored status still being `suspended`.
   *
   * The resulting asymmetry is intended and is tested: an administrator may suspend, and only
   * an owner may reactivate. The security property that matters is unchanged — a caller with
   * no active membership in the tenant learns nothing and changes nothing, and every refusal
   * answers exactly as the guard would.
   */
  async reactivateTenant(input: {
    readonly userId: string;
    readonly tenantId: string;
  }): Promise<TenantSummary> {
    const observed = await runScoped(
      this.database,
      { userId: input.userId, tenantId: null },
      async (tx) => {
        const rows = (
          await tx.query<RecoveryRow>(
            `select m.role_id, m.status as membership_status, t.status as tenant_status
             from tenant_memberships m
             left join tenants t on t.id = m.tenant_id
             where m.tenant_id = $1
               and m.user_id = $2`,
            [input.tenantId, input.userId],
          )
        ).rows;
        return rows[0] ?? null;
      },
    );

    const refusal = this.recoveryRefusal(observed);
    if (refusal !== null) {
      // Recorded detached, so the refusal survives even though no transaction commits for this
      // request. `tenantId` stays in metadata because the tenant may be unreadable by its own
      // actor: a row the actor cannot see is worse than a tenant-less event they can.
      await this.audit.recordDetached({
        action: 'tenant.reactivated',
        outcome: 'denied',
        actorId: input.userId,
        reason: refusal.reason,
        requestId: getRequestId() ?? null,
        metadata: { tenantId: input.tenantId },
      });
      throw refusal.error;
    }

    const row = await runScoped(
      this.database,
      { userId: input.userId, tenantId: input.tenantId },
      async (tx) => {
        const updated = await tx.query(
          `update tenants set status = 'active', updated_at = now()
           where id = $1 and status = 'suspended'`,
          [input.tenantId],
        );
        if ((updated.rowCount ?? 0) !== 1) {
          // The conditional predicate is the concurrency guard: another owner reactivated it,
          // or the tenant was closed in between. Either way the state is no longer `suspended`.
          throw new InvalidStatusTransitionError('invalid_status_transition');
        }

        await this.audit.record(tx, {
          action: 'tenant.reactivated',
          outcome: 'success',
          actorId: input.userId,
          tenantId: input.tenantId,
          targetType: 'tenant',
          targetId: input.tenantId,
          requestId: getRequestId() ?? null,
        });
        return this.selectTenant(tx, input.tenantId);
      },
    );
    if (row === null) {
      throw new TenantNotFoundError('tenant_not_found');
    }
    return this.toSummary(row);
  }

  /** The single legal tenant status move of this slice, with the audit row that records it. */
  private async transitionTenant(
    context: TenantContext,
    target: 'suspended',
    action: string,
  ): Promise<TenantSummary> {
    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const current = await this.selectTenant(tx, context.tenantId);
        if (current === null) {
          throw new TenantNotFoundError('tenant_not_found');
        }
        if (!isTenantStatus(current.status)) {
          this.logger.error({ tenantId: context.tenantId }, 'tenant has an unknown status');
          throw new TenancyUnavailableError('unreadable_state');
        }
        if (!canTransitionTenantStatus(current.status, target)) {
          throw new InvalidStatusTransitionError('invalid_status_transition');
        }

        const updated = await tx.query(
          `update tenants set status = $2, updated_at = now()
           where id = $1 and status = $3`,
          [context.tenantId, target, current.status],
        );
        assertRowWritten(updated.rowCount, 'tenant_write_refused');

        await this.audit.record(tx, {
          action,
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          targetType: 'tenant',
          targetId: context.tenantId,
          requestId: getRequestId() ?? null,
          metadata: { from: current.status, to: target },
        });
        return this.selectTenant(tx, context.tenantId);
      },
    );
    if (row === null) {
      throw new TenantNotFoundError('tenant_not_found');
    }
    return this.toSummary(row);
  }

  // ── Tenant membership ─────────────────────────────────────────────────────────

  /**
   * The tenant's members, paginated.
   *
   * Safe fields only: display name, role, status, join date. Contact details are the one field
   * gated by authority — `email` is null unless the caller holds `tenant.members.read` —
   * because a plain member may see that colleagues exist without harvesting the tenant's
   * address book. No hash, no token and no session material is selected at all, so there is
   * nothing to redact.
   *
   * A `removed` membership is not listed: it is history, and this endpoint lists members.
   */
  async getTenantMembers(
    context: TenantContext,
    page: MemberPageQuery,
  ): Promise<TenantMembersResponse> {
    const includeContact = this.mayReadContactDetails(context);

    const result = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const members = (
          await tx.query<MemberRow>(
            `select m.user_id, m.role_id, m.status, m.created_at,
                    u.display_name, u.email_display
             from tenant_memberships m
             join users u on u.id = m.user_id
             where m.tenant_id = $1
               and m.status <> 'removed'
             order by m.created_at asc, m.user_id asc
             limit $2 offset $3`,
            [context.tenantId, page.limit, page.offset],
          )
        ).rows;
        const total =
          (
            await tx.query<{ total: number }>(
              `select count(*)::int as total
               from tenant_memberships
               where tenant_id = $1 and status <> 'removed'`,
              [context.tenantId],
            )
          ).rows[0]?.total ?? 0;
        return { members, total };
      },
    );

    const members: TenantMember[] = [];
    for (const row of result.members) {
      const member = this.toMember(row, includeContact);
      if (member !== null) {
        members.push(member);
      }
    }
    return {
      members,
      page: { limit: page.limit, offset: page.offset, total: result.total },
    };
  }

  /**
   * Changes a member's tenant role.
   *
   * The last owner cannot be demoted: the owner set is locked first, so two concurrent
   * demotions cannot both see "another owner exists". A no-op request (the role it already
   * holds) answers with the current row and writes nothing.
   */
  async updateMemberRole(
    context: TenantContext,
    targetUserId: string,
    input: UpdateTenantMemberRequest,
  ): Promise<TenantMember> {
    const role: AssignableTenantRole = input.role;
    const includeContact = this.mayReadContactDetails(context);

    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const owners = await this.lockActiveOwners(tx, context.tenantId);
        const target = await this.lockMember(tx, context.tenantId, targetUserId);

        if (target.status === 'removed') {
          throw new MemberNotFoundError('member_not_found');
        }
        if (target.role_id !== role) {
          const otherActiveOwners = owners.filter((owner) => owner.user_id !== targetUserId).length;
          if (
            refusesOwnerLoss({
              targetRoleId: target.role_id,
              targetStatus: target.status,
              otherActiveOwners,
            })
          ) {
            throw new LastOwnerRequiredError('last_owner_required');
          }

          const updated = await tx.query(
            `update tenant_memberships set role_id = $3, updated_at = now()
             where tenant_id = $1 and user_id = $2`,
            [context.tenantId, targetUserId, role],
          );
          assertRowWritten(updated.rowCount, 'membership_write_refused');

          await this.audit.record(tx, {
            action: 'tenant.member.role_changed',
            outcome: 'success',
            actorId: context.userId,
            tenantId: context.tenantId,
            targetType: 'membership',
            targetId: targetUserId,
            requestId: getRequestId() ?? null,
            metadata: { from: target.role_id, to: role },
          });
        }

        return this.selectMemberRow(tx, context.tenantId, targetUserId);
      },
    );

    if (row === null) {
      throw new MemberNotFoundError('member_not_found');
    }
    const member = this.toMember(row, includeContact);
    if (member === null) {
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }
    return member;
  }

  /**
   * Hands the tenant to another active member (ADR-012 §4).
   *
   * Two statements in one transaction, promotion first: after the promotion there are two
   * owners, after demoting the caller there is one. At no point — committed or otherwise — does
   * the tenant have zero owners, which is the invariant this whole slice protects.
   *
   * The previous owner is demoted to `tenant_admin` rather than removed. The brief allows
   * either; keeping the membership means they can still see what happened and can hand the
   * tenant back deliberately, instead of silently losing access to something they built.
   *
   * The recipient must be an *active* membership belonging to an active, email-verified
   * account: a pending or suspended membership cannot exercise the authority being granted,
   * and an unverified address is not a verified identity.
   */
  async transferOwnership(context: TenantContext, recipientUserId: string): Promise<TenantMember> {
    if (recipientUserId === context.userId) {
      throw new OwnershipTransferRefusedError('transfer_to_self');
    }
    const includeContact = this.mayReadContactDetails(context);
    // The role the previous owner keeps. Named here rather than in the query so the policy is
    // visible in one place.
    const previousOwnerRole: AssignableTenantRole = 'tenant_admin';

    const row = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        // Locks the owner rows, so a concurrent transfer or removal re-reads them only after
        // this transaction has committed. This is what keeps the invariant under a race.
        await this.lockActiveOwners(tx, context.tenantId);

        // Re-check the caller inside the transaction. The guard decided the permission before
        // any of this ran, so two concurrent transfers both arrive authorized; after the first
        // commits the second caller is a `tenant_admin` and must not move the tenant again.
        const caller = await this.lockMember(tx, context.tenantId, context.userId);
        if (caller.status !== 'active' || caller.role_id !== TENANT_OWNER_ROLE) {
          throw new OwnershipTransferRefusedError('caller_not_owner');
        }

        const recipient = await this.lockMember(tx, context.tenantId, recipientUserId);

        if (recipient.status !== 'active') {
          throw new OwnershipTransferRefusedError('recipient_not_active');
        }
        if (recipient.role_id === TENANT_OWNER_ROLE) {
          throw new OwnershipTransferRefusedError('recipient_already_owner');
        }

        const account = await tx.query<{ id: string }>(
          `select id from users
            where id = $1 and status = 'active' and email_verified_at is not null`,
          [recipientUserId],
        );
        if (account.rowCount !== 1) {
          throw new OwnershipTransferRefusedError('recipient_not_active');
        }

        const promoted = await tx.query(
          `update tenant_memberships set role_id = $3, updated_at = now()
            where tenant_id = $1 and user_id = $2`,
          [context.tenantId, recipientUserId, TENANT_OWNER_ROLE],
        );
        assertRowWritten(promoted.rowCount, 'membership_write_refused');

        const demoted = await tx.query(
          `update tenant_memberships set role_id = $3, updated_at = now()
            where tenant_id = $1 and user_id = $2`,
          [context.tenantId, context.userId, previousOwnerRole],
        );
        assertRowWritten(demoted.rowCount, 'membership_write_refused');

        await this.audit.record(tx, {
          action: 'tenant.ownership.transferred',
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          targetType: 'membership',
          targetId: recipientUserId,
          requestId: getRequestId() ?? null,
          metadata: {
            recipientPreviousRole: recipient.role_id,
            previousOwnerRole,
          },
        });

        return this.selectMemberRow(tx, context.tenantId, recipientUserId);
      },
    );

    if (row === null) {
      throw new MemberNotFoundError('member_not_found');
    }
    const member = this.toMember(row, includeContact);
    if (member === null) {
      throw new CatalogueUnavailableError('role_scope_mismatch');
    }
    return member;
  }

  /**
   * Ends a membership by status (`removed`), never by delete.
   *
   * Refused when it would leave the tenant with no active owner — including when the caller
   * removes themselves, which is the most likely way to reach the last owner by accident.
   */
  async removeMember(context: TenantContext, targetUserId: string): Promise<void> {
    await this.transitionMember(context, targetUserId, 'removed', 'tenant.member.removed');
  }

  /**
   * Suspends a membership: the person keeps their history but loses access immediately.
   *
   * Takes `tenant.members.remove` at the route, because suspension is a revocation that stops
   * short of ending the row — the same authority, the same audit trail.
   */
  async suspendMember(context: TenantContext, targetUserId: string): Promise<void> {
    await this.transitionMember(context, targetUserId, 'suspended', 'tenant.member.suspended');
  }

  /** Reinstates a suspended membership. `removed` is terminal here (re-invitation reuses it). */
  async reactivateMember(context: TenantContext, targetUserId: string): Promise<void> {
    await this.transitionMember(context, targetUserId, 'active', 'tenant.member.reactivated');
  }

  /** One implementation of "move a membership's status", with the lock and the audit row. */
  private async transitionMember(
    context: TenantContext,
    targetUserId: string,
    target: 'active' | 'suspended' | 'removed',
    action: string,
  ): Promise<void> {
    await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      async (tx) => {
        const owners = await this.lockActiveOwners(tx, context.tenantId);
        const member = await this.lockMember(tx, context.tenantId, targetUserId);

        if (!isMembershipStatus(member.status)) {
          this.logger.error(
            { membershipStatus: 'unrecognised' },
            'membership has an unknown status',
          );
          throw new TenancyUnavailableError('unreadable_state');
        }
        if (!canTransitionMembershipStatus(member.status, target)) {
          // Includes `removed -> active`: re-invitation is the documented path back, and this
          // route may not resurrect a row that an invitation flow owns.
          throw new InvalidStatusTransitionError('invalid_status_transition');
        }
        if (
          target !== 'active' &&
          refusesOwnerLoss({
            targetRoleId: member.role_id,
            targetStatus: member.status,
            otherActiveOwners: owners.filter((owner) => owner.user_id !== targetUserId).length,
          })
        ) {
          throw new LastOwnerRequiredError('last_owner_required');
        }

        const updated = await tx.query(
          `update tenant_memberships set status = $3, updated_at = now()
           where tenant_id = $1 and user_id = $2`,
          [context.tenantId, targetUserId, target],
        );
        assertRowWritten(updated.rowCount, 'membership_write_refused');

        await this.audit.record(tx, {
          action,
          outcome: 'success',
          actorId: context.userId,
          tenantId: context.tenantId,
          targetType: 'membership',
          targetId: targetUserId,
          requestId: getRequestId() ?? null,
          metadata: { from: member.status, to: target },
        });
      },
    );
  }

  // ── Shared internals ──────────────────────────────────────────────────────────

  /**
   * Locks the tenant's active owner rows, in a stable order, and returns them.
   *
   * This is the whole of the "including under concurrency" half of the last-owner invariant.
   * Two operations that could each end an owner both block here, so the second re-reads the
   * owner set *after* the first committed and sees reality rather than a stale count.
   * `order by user_id` keeps two multi-row lockers from deadlocking on each other.
   */
  private async lockActiveOwners(
    tx: Transaction,
    tenantId: string,
  ): Promise<readonly { readonly user_id: string }[]> {
    return (
      await tx.query<{ user_id: string }>(
        `select user_id from tenant_memberships
         where tenant_id = $1
           and status = 'active'
           and role_id = $2
         order by user_id asc
         for update`,
        [tenantId, TENANT_OWNER_ROLE],
      )
    ).rows;
  }

  /** Reads and locks the membership row an operation targets, or refuses it as absent. */
  private async lockMember(
    tx: Transaction,
    tenantId: string,
    targetUserId: string,
  ): Promise<MembershipStateRow> {
    const rows = (
      await tx.query<MembershipStateRow>(
        `select user_id, role_id, status
         from tenant_memberships
         where tenant_id = $1 and user_id = $2
         for update`,
        [tenantId, targetUserId],
      )
    ).rows;
    const row = rows[0];
    if (row === undefined) {
      throw new MemberNotFoundError('member_not_found');
    }
    return row;
  }

  /** Re-reads one membership in the shape a client sees. `null` when the policy hides it. */
  private async selectMemberRow(
    tx: Transaction,
    tenantId: string,
    targetUserId: string,
  ): Promise<MemberRow | null> {
    const rows = (
      await tx.query<MemberRow>(
        `select m.user_id, m.role_id, m.status, m.created_at,
                u.display_name, u.email_display
         from tenant_memberships m
         join users u on u.id = m.user_id
         where m.tenant_id = $1 and m.user_id = $2`,
        [tenantId, targetUserId],
      )
    ).rows;
    return rows[0] ?? null;
  }

  /** Reads one tenant inside the transaction's scope. `null` when the policy hides it. */
  private async selectTenant(tx: Transaction, tenantId: string): Promise<TenantRow | null> {
    const rows = (
      await tx.query<TenantRow>(
        `select id, name, slug, status, created_at, updated_at
         from tenants
         where id = $1`,
        [tenantId],
      )
    ).rows;
    return rows[0] ?? null;
  }

  /** Decides whether reactivation is permitted, from facts read in this request. */
  private recoveryRefusal(
    observed: RecoveryRow | null,
  ): { readonly error: Error; readonly reason: string } | null {
    if (observed === null) {
      // Indistinguishable from a forged tenant id: that is the point.
      return { error: new MembershipRequiredError('no_membership'), reason: 'no_membership' };
    }
    if (observed.membership_status === 'removed') {
      return {
        error: new MembershipRequiredError('membership_removed'),
        reason: 'membership_removed',
      };
    }
    if (observed.membership_status !== 'active') {
      return {
        error: new MembershipRequiredError('membership_suspended'),
        reason: 'membership_suspended',
      };
    }
    if (observed.role_id !== TENANT_RECOVERY_ROLE) {
      return {
        error: new AuthorizationDeniedError('missing_permission'),
        reason: 'recovery_requires_owner',
      };
    }
    if (observed.tenant_status === null) {
      return {
        error: new MembershipRequiredError('tenant_unverifiable'),
        reason: 'tenant_unverifiable',
      };
    }
    if (observed.tenant_status !== 'suspended') {
      return {
        error: new InvalidStatusTransitionError('invalid_status_transition'),
        reason: 'not_suspended',
      };
    }
    return null;
  }

  /** Contact details are gated on `tenant.members.read`; the rest of the list is not. */
  private mayReadContactDetails(context: TenantContext): boolean {
    const permissions: ReadonlySet<Permission> = context.permissions;
    return permissions.has('tenant.members.read');
  }

  private toSummary(row: TenantRow): TenantSummary {
    if (!isTenantStatus(row.status)) {
      this.logger.error({ tenantStatus: 'unrecognised' }, 'tenant has an unknown status');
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

  /** A membership row completed into a switcher entry, or `null` when it cannot be trusted. */
  private toMembershipEntry(row: MembershipTenantRow): TenantMembershipEntry | null {
    if (!isTenantRoleId(row.role_id)) {
      this.logger.error({ roleScope: 'tenant' }, 'membership names a non-tenant role');
      return null;
    }
    // Bound to a local so the narrowing below applies to a value and not to an expression.
    const tenantStatus = row.tenant_status;
    if (
      row.tenant_name === null ||
      row.tenant_slug === null ||
      tenantStatus === null ||
      !isTenantStatus(tenantStatus)
    ) {
      // The membership is active but the tenant is invisible or in an unknown state, which
      // contradicts 0004. Skipping is the only safe reading: the entry would name a tenant this
      // caller cannot enter.
      this.logger.error(
        { membershipStatus: row.membership_status },
        'membership tenant unreadable',
      );
      return null;
    }
    if (!isMembershipStatus(row.membership_status)) {
      return null;
    }
    return {
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      tenantSlug: row.tenant_slug,
      tenantStatus,
      role: row.role_id,
      status: row.membership_status,
      joinedAt: row.created_at.toISOString(),
    };
  }

  /** A membership row as a client may see it, with contact details only when permitted. */
  private toMember(row: MemberRow, includeContact: boolean): TenantMember | null {
    if (!isTenantRoleId(row.role_id) || !isMembershipStatus(row.status)) {
      this.logger.error({ roleScope: 'tenant' }, 'membership row is outside the catalogue');
      return null;
    }
    return {
      userId: row.user_id,
      role: row.role_id,
      status: row.status,
      displayName: row.display_name,
      email: includeContact ? row.email_display : null,
      joinedAt: row.created_at.toISOString(),
    };
  }
}

/** `tenants` row as selected by this service. */
interface TenantRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

/** A caller's membership joined to the tenant it names. */
interface MembershipTenantRow {
  readonly tenant_id: string;
  readonly role_id: string;
  readonly membership_status: string;
  readonly created_at: Date;
  readonly tenant_name: string | null;
  readonly tenant_slug: string | null;
  readonly tenant_status: string | null;
}

/** A tenant membership as listed to an administrator. */
interface MemberRow {
  readonly user_id: string;
  readonly role_id: string;
  readonly status: string;
  readonly created_at: Date;
  readonly display_name: string | null;
  readonly email_display: string | null;
}

/** The minimal membership state an invariant needs. */
interface MembershipStateRow {
  readonly user_id: string;
  readonly role_id: string;
  readonly status: string;
}

/** What reactivation is allowed to see about a membership and its tenant. */
interface RecoveryRow {
  readonly role_id: string;
  readonly membership_status: string;
  readonly tenant_status: string | null;
}
