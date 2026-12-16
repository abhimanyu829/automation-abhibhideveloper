import {
  MEMBERSHIP_STATUSES,
  TENANT_STATUSES,
  WORKSPACE_STATUSES,
  type MembershipStatus,
  type TenantRoleId,
  type TenantStatus,
  type WorkspaceStatus,
} from '@saas/contracts';

/**
 * Lifecycle predicates: which state changes this slice allows, and when a membership change
 * would leave a tenant with no owner.
 *
 * These are pure functions on purpose. They are the rules that must never be wrong, so they
 * are testable without a database, a transaction or a request — and the service layer then
 * only has to answer "what is the current state?" and "did the write land?". The checks are
 * repeated inside the transaction that performs the change (see `tenant.service.ts`), because
 * a predicate can only be as fresh as the state it was handed: the authoritative check is
 * the one made under a row lock.
 *
 * Status values are imported from `@saas/contracts` rather than restated here, so the API's
 * public vocabulary and the engine's cannot drift apart in one direction only.
 */

/** The statuses of `tenants.status` (0002). */
export const TENANT_STATUS_VALUES: readonly TenantStatus[] = TENANT_STATUSES;

/** The statuses of `workspaces.status` (0002). */
export const WORKSPACE_STATUS_VALUES: readonly WorkspaceStatus[] = WORKSPACE_STATUSES;

/** The statuses of both membership tables (0002). */
export const MEMBERSHIP_STATUS_VALUES: readonly MembershipStatus[] = MEMBERSHIP_STATUSES;

/**
 * The tenant role that may reactivate a suspended tenant.
 *
 * This is the *recovery* authority, and it is a role rather than a permission on purpose.
 * `AuthorizationService.resolveTenantContext` refuses a tenant whose status is not `active`
 * (`tenant_not_active`), so no tenant context — and therefore no permission check — can be
 * established for the one operation that undoes a suspension. The owner is the correct
 * authority: it is the only role the catalogue grants `tenant.close`, and reactivation is the
 * inverse of an owner-level act. `tenant.service.ts` documents the resulting asymmetry
 * (an administrator may suspend; only an owner may reactivate).
 */
export const TENANT_RECOVERY_ROLE: TenantRoleId = 'tenant_owner';

/** The role whose presence the last-owner invariant protects. */
export const TENANT_OWNER_ROLE: TenantRoleId = 'tenant_owner';

function includes<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

export function isTenantStatus(value: string): value is TenantStatus {
  return includes(TENANT_STATUS_VALUES, value);
}

export function isWorkspaceStatus(value: string): value is WorkspaceStatus {
  return includes(WORKSPACE_STATUS_VALUES, value);
}

export function isMembershipStatus(value: string): value is MembershipStatus {
  return includes(MEMBERSHIP_STATUS_VALUES, value);
}

/**
 * Tenant status transitions this slice implements.
 *
 * `active <-> suspended` is the pair the suspend/reactivate routes drive. `closed` is
 * terminal: closure is not in this slice, and a closed tenant must never be revived by an
 * accidental status write — `tenants_closed_consistent` pairs `status` with `closed_at`, so a
 * revival would also have to clear a timestamp that the closure flow owns.
 */
export function canTransitionTenantStatus(from: TenantStatus, to: TenantStatus): boolean {
  switch (from) {
    case 'active':
      return to === 'suspended';
    case 'suspended':
      return to === 'active';
    case 'closed':
      return false;
    default:
      return false;
  }
}

/**
 * Workspace status transitions this slice implements.
 *
 * `active <-> archived` is archiving and restoring (both reversible, both audited; an archived
 * workspace keeps its rows, its memberships and its history — ADR-012 §3).
 *
 * `suspended` is deliberately unreachable from this surface in either direction: it is an
 * operator state (a suspended workspace is refused wholesale by
 * `AuthorizationService.resolveWorkspaceContext`), and no tenant-facing route in this slice
 * may enter or leave it. Saying so here, rather than leaving it out, keeps the predicate
 * total: every pair has an answer, and the answer for an operator state is "no".
 */
export function canTransitionWorkspaceStatus(from: WorkspaceStatus, to: WorkspaceStatus): boolean {
  switch (from) {
    case 'active':
      return to === 'archived';
    case 'archived':
      return to === 'active';
    case 'suspended':
      return false;
    default:
      return false;
  }
}

/**
 * Membership status transitions this slice implements.
 *
 * `removed` is terminal for *this* surface. The schema notes that re-invitation reuses the
 * row, so a removed membership becomes active again through the invitations flow, which is a
 * separate slice with its own token and its own audit trail. A member-management route may
 * therefore suspend and reinstate, and may remove, but may not resurrect.
 */
export function canTransitionMembershipStatus(
  from: MembershipStatus,
  to: MembershipStatus,
): boolean {
  if (from === 'removed') {
    return false;
  }
  if (from === to) {
    return false;
  }
  return true;
}

/** True when this role/status pair is an owner the invariant is protecting. */
export function isActiveOwner(input: {
  readonly roleId: string;
  readonly status: string;
}): boolean {
  return input.roleId === TENANT_OWNER_ROLE && input.status === 'active';
}

/**
 * The last-owner predicate.
 *
 * `otherActiveOwners` is the number of *other* active owners that will still exist after the
 * change. A tenant must always keep at least one, so losing the final owner is refused
 * (ADR-012 §4). The count is supplied by the caller because only the caller — inside the
 * transaction, holding the row lock — knows it; this function decides, and it is unit tested
 * for every combination including the "not an owner at all" case, which must never be
 * mistaken for "the last owner".
 */
export function refusesOwnerLoss(input: {
  readonly targetRoleId: string;
  readonly targetStatus: string;
  readonly otherActiveOwners: number;
}): boolean {
  if (!isActiveOwner({ roleId: input.targetRoleId, status: input.targetStatus })) {
    return false;
  }
  return input.otherActiveOwners < 1;
}
