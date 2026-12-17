import { randomBytes, randomUUID } from 'node:crypto';

/**
 * The role mapping between this platform and Activepieces.
 *
 * Two facts shape it, both verified rather than assumed (see the pre-implementation audit §9.2):
 *
 * 1. Activepieces 0.95.0 ships exactly three project roles: `ADMIN`, `EDITOR`, `VIEWER`.
 * 2. This platform has seven tenant/workspace roles plus three platform roles. The vendor model is
 *    therefore *narrower*, and the mapping must be lossy in one direction only: a SaaS role may map
 *    to a vendor role of the same or lesser privilege, never greater.
 *
 * The rule for a SaaS role with no vendor equivalent is the one the brief states (§7.3): do not
 * invent a vendor role, do not promote the user to make the iframe usable — return `null`, deny the
 * embed session for that member, and keep the finer permission enforced in the SaaS backend.
 */

export const VENDOR_PROJECT_ROLES = ['ADMIN', 'EDITOR', 'VIEWER'] as const;

export type VendorProjectRole = (typeof VENDOR_PROJECT_ROLES)[number];

/**
 * Least-privilege mapping.
 *
 * `workspace_operator` is the interesting case: the vendor has no operator role, and an operator
 * may run flows without editing them. Mapping to `EDITOR` would grant authoring the SaaS model denies
 * and mapping to `ADMIN` would be worse, so the mapping grants `VIEWER` and the SaaS backend keeps
 * the operator's real permissions. Same reasoning for `tenant_member`: membership of a tenant is not
 * a grant of access to any particular workspace, so it maps to nothing.
 */
const ROLE_MAP: Readonly<Record<string, VendorProjectRole>> = {
  tenant_owner: 'ADMIN',
  tenant_admin: 'ADMIN',
  workspace_admin: 'ADMIN',
  workspace_editor: 'EDITOR',
  workspace_operator: 'VIEWER',
  workspace_viewer: 'VIEWER',
};

/**
 * Maps a SaaS role to a vendor project role, or `null` when the vendor cannot express it.
 *
 * An unknown role returns `null` rather than throwing: callers must treat `null` as "no embed
 * session for this member", and a thrown error inside a permission check tends to be caught and
 * turned into a default somewhere.
 */
export function mapSaasRoleToVendorRole(role: string): VendorProjectRole | null {
  return ROLE_MAP[role] ?? null;
}

/** True when this SaaS role may hold any vendor identity at all. */
export function roleMayUseAutomation(role: string): boolean {
  return mapSaasRoleToVendorRole(role) !== null;
}

/**
 * The shape of a workspace-scoped external user identifier.
 *
 * Opaque, prefixed and fixed-length so that:
 * - it cannot be a sequential value a caller could enumerate;
 * - it cannot be derived from an email address (which changes) or from the user id (which is the
 *   platform's internal identifier and should not leak);
 * - the database can enforce the shape with a check constraint.
 */
const EXTERNAL_USER_ID_PATTERN = /^apu_[0-9a-f]{32}$/u;

export function generateExternalUserId(): string {
  return `apu_${randomBytes(16).toString('hex')}`;
}

export function isExternalUserId(value: string): boolean {
  return EXTERNAL_USER_ID_PATTERN.test(value);
}

/**
 * The identifier for a mapping *row* (as opposed to the vendor-side identity).
 *
 * Separate from `external_user_id` on purpose: the row is ours and may be referenced in audit
 * events; the vendor identifier is the value that eventually reaches Activepieces.
 */
export function generateIdentityRowId(): string {
  return randomUUID();
}
