import type { Metadata } from 'next';
import Link from 'next/link';
import { SUBSCRIPTION_STATUSES } from '@saas/contracts';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { staffBillingAbilities } from '@/lib/billing-permissions';
import { formatTimestamp } from '@/lib/format';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { ProviderStatusBadge } from '../provider-status-badge';
import { StaffCancelForm } from './staff-cancel-form';

export const metadata: Metadata = {
  title: 'Subscriptions administration',
};

export const dynamic = 'force-dynamic';

function first(value: string | readonly string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : (value as string | undefined))?.trim() ?? '';
}

/**
 * Staff subscription list.
 *
 * The billing client exposes a cursor only, so the tenant and status filters narrow the page the API
 * returned; they do not search other pages. The cancel form is offered only to staff whose role holds
 * `platform.billing.subscriptions.manage`, and only for subscriptions that can still be canceled.
 */
export default async function AdminBillingSubscriptionsPage({
  searchParams,
}: {
  readonly searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }
  const can = staffBillingAbilities(session.me.platformRole);

  const query = await searchParams;
  const tenantFilter = first(query['tenantId']);
  const statusFilter = first(query['status']);
  const cursor = first(query['cursor']);

  const client = await createServerBillingClient();
  const [result, provider] = await Promise.all([
    client.adminListSubscriptions(cursor === '' ? undefined : cursor),
    client.adminProviderStatus(),
  ]);
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const items = result.data.items.filter(
    (s) =>
      (tenantFilter === '' || s.tenantId === tenantFilter) &&
      (statusFilter === '' || s.status === statusFilter),
  );
  const nextCursor = result.data.nextCursor ?? null;
  const nextParams = new URLSearchParams();
  if (tenantFilter !== '') nextParams.set('tenantId', tenantFilter);
  if (statusFilter !== '') nextParams.set('status', statusFilter);
  if (nextCursor !== null) nextParams.set('cursor', nextCursor);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Subscriptions"
        description="Every tenant's subscription and its provider-confirmed state."
      >
        <span className="flex flex-wrap items-center gap-3 text-sm">
          <ProviderStatusBadge status={provider.ok ? provider.data : null} />
          <Link className="text-[var(--color-accent)] underline" href="/admin/billing/plans">
            Plans
          </Link>
        </span>
      </PageHeader>

      <Panel title="Filter">
        <form className="flex flex-wrap items-end gap-3" method="get">
          <label className="flex flex-col gap-1 text-sm" htmlFor="filter-tenant">
            <span className="font-medium">Tenant id</span>
            <input
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2 font-mono text-xs"
              id="filter-tenant"
              name="tenantId"
              defaultValue={tenantFilter}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor="filter-status">
            <span className="font-medium">Status</span>
            <select
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2 text-sm"
              id="filter-status"
              name="status"
              defaultValue={statusFilter}
            >
              <option value="">Any</option>
              {SUBSCRIPTION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <button
            className="rounded-md bg-[var(--color-ink)] px-3 py-2 text-sm font-medium text-white"
            type="submit"
          >
            Apply
          </button>
        </form>
      </Panel>

      <Panel title={`${items.length} subscription${items.length === 1 ? '' : 's'} on this page`}>
        {items.length === 0 ? (
          <EmptyState
            title="No subscriptions match"
            description="Change the filters or check the next page."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {items.map((s) => {
              const cancelable = s.status !== 'canceled' && s.status !== 'expired';
              return (
                <li
                  key={s.id}
                  className="flex flex-col gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
                >
                  <span className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                    <span className="font-mono text-xs">tenant {s.tenantId}</span>
                    <span className="font-medium">{s.status.replaceAll('_', ' ')}</span>
                  </span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    period end {formatTimestamp(s.currentPeriodEnd)}
                    {s.cancelAtPeriodEnd ? ' · cancels at period end' : ''}
                    {s.pastDueSince === null
                      ? ''
                      : ` · past due since ${formatTimestamp(s.pastDueSince)}`}
                    {' · created '}
                    {formatTimestamp(s.createdAt)}
                  </span>
                  {can.manageSubscriptions && cancelable ? (
                    <StaffCancelForm subscriptionId={s.id} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {nextCursor === null ? null : (
          <p className="mt-4 mb-0 text-sm">
            <Link
              className="text-[var(--color-accent)] underline"
              href={`/admin/billing/subscriptions?${nextParams.toString()}`}
            >
              Next page
            </Link>
          </p>
        )}
      </Panel>
    </div>
  );
}
