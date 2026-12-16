/**
 * Tenancy view helpers.
 *
 * The payload shapes themselves live in `@saas/contracts` and were landed by the tenancy
 * work: `TenantSummary`, `TenantMembershipEntry`, `TenantMember`, `WorkspaceSummary`,
 * `WorkspaceMember`, `pageInfoSchema`. This module adds only what a *screen* needs — human
 * labels for machine identifiers, and the role predicates the UI uses to decide whether a
 * control is offered at all.
 *
 * Rule: a label never guesses. An identifier with no label is shown verbatim, and an absent
 * value is reported as absent.
 */

import {
  ASSIGNABLE_TENANT_ROLES,
  TENANT_ROLE_IDS,
  WORKSPACE_ROLE_IDS,
  type TenantRoleId,
  type WorkspaceRoleId,
} from '@saas/contracts';

export { ASSIGNABLE_TENANT_ROLES, TENANT_ROLE_IDS, WORKSPACE_ROLE_IDS };
export type { TenantRoleId, WorkspaceRoleId };

/**
 * Human labels for the seeded role catalogue (`0003_access_catalogue.sql`).
 *
 * Tenant and workspace rows are labelled identically where the words coincide
 * ("Administrator") because the scope is always stated by the surrounding page, not by this
 * table.
 */
export const ROLE_LABELS: Readonly<Record<string, string>> = {
  tenant_owner: 'Owner',
  tenant_admin: 'Administrator',
  tenant_member: 'Member',
  workspace_admin: 'Administrator',
  workspace_editor: 'Editor',
  workspace_operator: 'Operator',
  workspace_viewer: 'Viewer',
};

/** Label for a role id, or the id itself when the catalogue has no label for it. */
export function roleLabel(role: string | null): string {
  if (role === null || role === '') {
    return 'Not reported';
  }
  return ROLE_LABELS[role] ?? role;
}

/**
 * Status labels across the three status vocabularies.
 *
 * They overlap (`active`, `suspended`), and where they do not, the value still reads
 * correctly in a sentence, so one table serves tenants, workspaces and memberships.
 */
const STATUS_LABELS: Readonly<Record<string, string>> = {
  active: 'Active',
  suspended: 'Suspended',
  closed: 'Closed',
  archived: 'Archived',
  removed: 'Removed',
};

/** Label for a status value, or the value itself when it is not in the vocabulary. */
export function statusLabel(status: string | null): string {
  if (status === null || status === '') {
    return 'Not reported';
  }
  return STATUS_LABELS[status] ?? status;
}

/**
 * Whether a tenant role may administer the tenant: profile, suspension, workspaces.
 *
 * Mirrors the permission catalogue: `tenant_owner` and `tenant_admin` hold `tenant.update`,
 * `tenant.workspaces.admin_all` and `tenant.members.*`. This predicate only decides whether a
 * control is *offered*; the API decides whether it is *allowed*, so a wrong answer here is a
 * visible refusal rather than a silent privilege.
 */
export function canAdministerTenant(role: string | null): boolean {
  return role === 'tenant_owner' || role === 'tenant_admin';
}

/**
 * Whether the role may change another member's role or remove them.
 *
 * `tenant_member` holds `tenant.read` only, so member administration is refused for it.
 */
export function canManageMembers(role: string | null): boolean {
  return role === 'tenant_owner' || role === 'tenant_admin';
}

/** Builds the members-page link for an offset-paginated listing. */
export function memberPageHref(basePath: string, offset: number): string {
  return offset <= 0 ? basePath : `${basePath}?offset=${String(offset)}`;
}
