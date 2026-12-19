import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { staffBillingAbilities } from '@/lib/billing-permissions';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { ProviderStatusBadge } from '../provider-status-badge';
import { CreatePlanForm } from './create-plan-form';

export const metadata: Metadata = {
  title: 'Billing plans administration',
};

export const dynamic = 'force-dynamic';

/**
 * The staff plan list. Authority is enforced by the API; the create form is only offered to staff
 * whose role holds `platform.billing.plans.manage`.
 */
export default async function AdminBillingPlansPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }
  const can = staffBillingAbilities(session.me.platformRole);

  const client = await createServerBillingClient();
  const [plans, provider] = await Promise.all([
    client.adminListPlans(),
    client.adminProviderStatus(),
  ]);

  if (!plans.ok) {
    return <SessionFailureView failure={toUiFailure(plans.error)} />;
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Billing plans"
        description="Plans, versions, prices and entitlements. Published versions are immutable; a change is a new version."
      >
        <span className="flex flex-wrap items-center gap-3 text-sm">
          <ProviderStatusBadge status={provider.ok ? provider.data : null} />
          <Link
            className="text-[var(--color-accent)] underline"
            href="/admin/billing/subscriptions"
          >
            Subscriptions
          </Link>
          <Link className="text-[var(--color-accent)] underline" href="/admin/billing/webhooks">
            Webhook events
          </Link>
        </span>
      </PageHeader>

      <Panel
        title={`${plans.data.plans.length} plan${plans.data.plans.length === 1 ? '' : 's'}`}
        description="Every status, including drafts and archived plans."
      >
        {plans.data.plans.length === 0 ? (
          <EmptyState
            title="No plans yet"
            description="Create a draft, then publish a version to make it purchasable."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {plans.data.plans.map((plan) => {
              const latest = plan.versions.reduce<(typeof plan.versions)[number] | null>(
                (best, v) => (best === null || v.version > best.version ? v : best),
                null,
              );
              return (
                <li
                  key={plan.id}
                  className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
                >
                  <span className="flex flex-col gap-0.5">
                    <Link
                      className="font-medium text-[var(--color-accent)] underline"
                      href={`/admin/billing/plans/${plan.id}`}
                    >
                      {latest?.name ?? plan.slug}
                    </Link>
                    <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                      {plan.slug}
                    </span>
                  </span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {plan.status} &middot; {plan.versions.length} version
                    {plan.versions.length === 1 ? '' : 's'}
                    {latest === null
                      ? ''
                      : ` · latest v${String(latest.version)} (${latest.status})`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {can.managePlans ? (
        <Panel
          title="Create a draft"
          description="The draft is not visible to customers until a version is published."
        >
          <CreatePlanForm />
        </Panel>
      ) : null}
    </div>
  );
}
