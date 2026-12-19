/**
 * Navigation links for the signed-in portal.
 *
 * Presentation hint only. `/auth/me` reports the staff role, not its permissions, so the table
 * below mirrors the role grants in `apps/api/src/authorization/permissions.ts`. The API stays
 * the authority; a stale table can only hide or show a link, never widen access.
 */

import { staffBillingAbilities } from './billing-permissions';

export interface PortalLink {
  readonly label: string;
  readonly href: string;
}

interface StaffGrants {
  /** `platform.templates.read` */
  readonly templates: boolean;
  /** Any `platform.ai.*` permission. */
  readonly ai: boolean;
  /** platform.ai.usage.read */
  readonly usage: boolean;
}

const STAFF_GRANTS: Readonly<Record<string, StaffGrants>> = {
  platform_super_admin: { templates: true, ai: true, usage: true },
  platform_support_readonly: { templates: true, ai: true, usage: true },
  platform_operations: { templates: true, ai: true, usage: true },
};

const CUSTOMER_LINKS: readonly PortalLink[] = [
  { label: 'Dashboard', href: '/dashboard' },
  { label: 'Organizations', href: '/tenants' },
  { label: 'Marketplace', href: '/marketplace' },
  { label: 'Billing', href: '/billing' },
  { label: 'Account', href: '/account' },
];

export function customerLinks(): readonly PortalLink[] {
  return CUSTOMER_LINKS;
}

export function staffLinks(platformRole: string | null): readonly PortalLink[] {
  if (platformRole === null || !Object.hasOwn(STAFF_GRANTS, platformRole)) {
    return [];
  }
  const grants = STAFF_GRANTS[platformRole] as StaffGrants;
  const billing = staffBillingAbilities(platformRole);
  const links: PortalLink[] = [{ label: 'Overview', href: '/admin' }];
  if (grants.templates) {
    links.push({ label: 'Templates', href: '/admin/templates' });
  }
  if (billing.readPlans) {
    links.push({ label: 'Billing plans', href: '/admin/billing/plans' });
  }
  if (billing.readSubscriptions) {
    links.push({ label: 'Subscriptions', href: '/admin/billing/subscriptions' });
    links.push({ label: 'Webhooks', href: '/admin/billing/webhooks' });
  }
  if (grants.ai) {
    links.push({ label: 'AI', href: '/admin/ai' });
  }
  if (grants.usage) {
    links.push({ label: 'Usage', href: '/admin/usage' });
  }
  return links;
}
