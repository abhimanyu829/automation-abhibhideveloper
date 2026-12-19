import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { NotFoundView } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatMinorAmount } from '@/lib/billing';
import { staffBillingAbilities } from '@/lib/billing-permissions';
import { formatTimestamp } from '@/lib/format';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { PlanAdminPanel } from './plan-admin-panel';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ readonly planId: string }>;
}): Promise<Metadata> {
  const { planId } = await params;
  return { title: `Plan ${planId.slice(0, 8)}` };
}

/** One plan with every version. Reads the staff list and selects the plan by id. */
export default async function AdminBillingPlanDetailPage({
  params,
}: {
  readonly params: Promise<{ readonly planId: string }>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }
  const can = staffBillingAbilities(session.me.platformRole);

  const { planId } = await params;
  const client = await createServerBillingClient();
  const result = await client.adminListPlans();
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }
  const plan = result.data.plans.find((p) => p.id === planId);
  if (plan === undefined) {
    return <NotFoundView />;
  }
  const versions = [...plan.versions].sort((a, b) => b.version - a.version);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={versions[0]?.name ?? plan.slug}
        description={`Plan ${plan.slug} (${plan.status})`}
      >
        <Link className="text-sm text-[var(--color-accent)] underline" href="/admin/billing/plans">
          All plans
        </Link>
      </PageHeader>

      <PlanAdminPanel
        plan={plan}
        can={{ managePlans: can.managePlans, publishPlans: can.publishPlans }}
      />

      <Panel title="Versions" description="Published and superseded versions are immutable.">
        <ul className="m-0 flex list-none flex-col gap-0 p-0">
          {versions.map((version) => (
            <li
              key={version.id}
              className="flex flex-col gap-1 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
            >
              <span className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="font-medium">
                  v{String(version.version)} {version.name}
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {version.status} &middot; published {formatTimestamp(version.publishedAt)}
                </span>
              </span>
              <span className="text-xs text-[var(--color-ink-muted)]">
                {version.prices.length === 0
                  ? 'No prices'
                  : version.prices
                      .map((p) => `${formatMinorAmount(p.amountMinor, p.currency)} / ${p.interval}`)
                      .join(' · ')}
              </span>
              <span className="font-mono text-[11px] text-[var(--color-ink-muted)]">
                {JSON.stringify(version.entitlements)}
              </span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
