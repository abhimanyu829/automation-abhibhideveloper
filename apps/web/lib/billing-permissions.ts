/**
 * Which billing actions to *offer* a platform staff member.
 *
 * This is a presentation hint only. `/auth/me` reports the staff role, not its permissions, so this
 * table mirrors the role grants in `apps/api/src/authorization/permissions.ts`. The API remains the
 * authority and refuses any action the caller lacks; a stale table can only hide or show a button,
 * never widen access.
 */

export interface StaffBillingAbilities {
  readonly readPlans: boolean;
  readonly managePlans: boolean;
  readonly publishPlans: boolean;
  readonly readSubscriptions: boolean;
  readonly manageSubscriptions: boolean;
}

const NONE: StaffBillingAbilities = {
  readPlans: false,
  managePlans: false,
  publishPlans: false,
  readSubscriptions: false,
  manageSubscriptions: false,
};

export function staffBillingAbilities(platformRole: string | null): StaffBillingAbilities {
  switch (platformRole) {
    case 'platform_super_admin':
      return {
        readPlans: true,
        managePlans: true,
        publishPlans: true,
        readSubscriptions: true,
        manageSubscriptions: true,
      };
    case 'platform_support_readonly':
      return { ...NONE, readPlans: true, readSubscriptions: true };
    case 'platform_operations':
      return { ...NONE, readSubscriptions: true };
    default:
      return NONE;
  }
}
