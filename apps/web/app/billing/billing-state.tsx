import Link from 'next/link';
import type { ReactElement } from 'react';
import type { TenantMembershipEntry } from '@saas/contracts';
import type { ApiClientError } from '@/lib/api-client';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState, StateBox } from '@/components/state-view';

/**
 * How a billing request failure is treated by the billing screens.
 *
 *  - `not_permitted`: the caller lacks `tenant.billing.read` (or membership). Nothing further is requested.
 *  - `unavailable`: the billing provider is not configured (503, `BILLING_NOT_CONFIGURED`). Checkout is disabled.
 *  - `other`: anything else, rendered through the shared failure view.
 */
export type BillingFailureClass = 'not_permitted' | 'unavailable' | 'other';

export function classifyBillingFailure(error: ApiClientError): BillingFailureClass {
  if (error.status === 403 || error.code === 'FORBIDDEN' || error.code === 'MEMBERSHIP_REQUIRED') {
    return 'not_permitted';
  }
  if (error.status === 503) {
    return 'unavailable';
  }
  return 'other';
}

/** Name-free denial: it does not confirm whether the organization exists. */
export function BillingNotPermittedView() {
  return (
    <StateBox tone="error" title="Billing is not available to your role">
      <p className="m-0">
        Your role in this organization does not include permission to view billing. Nothing about
        billing was requested.
      </p>
      <p className="m-0">Ask an owner or administrator of the organization if you need access.</p>
    </StateBox>
  );
}

/** The provider is not configured: say so, and never imply a payment can be taken. */
export function BillingUnavailableView() {
  return (
    <StateBox tone="warning" title="Billing is not available in this environment">
      <p className="m-0">
        The payment provider is not configured here, so checkout is disabled. No payment can be
        started and no subscription can change.
      </p>
    </StateBox>
  );
}

export type BillingTenantResolution =
  | { readonly kind: 'ready'; readonly tenantId: string }
  | { readonly kind: 'view'; readonly view: ReactElement };

/**
 * Picks the organization billing is shown for.
 *
 * `?tenantId=` must name one of the caller's own active memberships; otherwise a single membership
 * is used. With several memberships and no selection the caller is asked to choose. The API still
 * verifies the `x-tenant-id` header against membership, so this is convenience, not authority.
 */
export function resolveBillingTenant(
  memberships: readonly TenantMembershipEntry[],
  requested: string | undefined,
  basePath: string,
): BillingTenantResolution {
  const active = memberships.filter((m) => m.status === 'active');
  if (requested !== undefined && active.some((m) => m.tenantId === requested)) {
    return { kind: 'ready', tenantId: requested };
  }
  if (active.length === 1 && active[0] !== undefined && requested === undefined) {
    return { kind: 'ready', tenantId: active[0].tenantId };
  }
  if (active.length === 0) {
    return {
      kind: 'view',
      view: (
        <div className="flex flex-col gap-6">
          <PageHeader title="Billing" />
          <EmptyState
            title="No organization"
            description="Billing belongs to an organization. Join or create one first."
          />
        </div>
      ),
    };
  }
  return {
    kind: 'view',
    view: (
      <div className="flex flex-col gap-6">
        <PageHeader title="Billing" description="Choose the organization to view billing for." />
        <Panel title="Your organizations">
          <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
            {active.map((membership) => (
              <li key={membership.tenantId}>
                <Link
                  className="text-[var(--color-accent)] underline"
                  href={`${basePath}?tenantId=${encodeURIComponent(membership.tenantId)}`}
                >
                  {membership.tenantName}
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    ),
  };
}
