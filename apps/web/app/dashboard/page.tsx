import type { Metadata } from 'next';
import Link from 'next/link';
import type { TenantMembershipEntry, WorkspaceSummary } from '@saas/contracts';
import { CapabilityStatusCard } from '@/components/capability-status-card';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { EmptyState, StateBox } from '@/components/state-view';
import { readActivepiecesCapabilities } from '@/lib/activepieces-status';
import { formatTimestamp } from '@/lib/format';
import { settle, type Settled } from '@/lib/settle';
import { createServerBillingClient } from '@/lib/server-billing';
import { createServerTemplateClient } from '@/lib/server-templates';
import { createServerUsageClient } from '@/lib/server-usage';
import { UsageCard } from '@/components/usage-card';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { canAdministerTenant, roleLabel } from '@/lib/tenancy';

export const metadata: Metadata = {
  title: 'Dashboard',
};

export const dynamic = 'force-dynamic';

const LINK_CLASS = 'text-[var(--color-accent)] underline';

function UnavailableCard({ title }: { readonly title: string }) {
  return (
    <StateBox tone="warning" title={`${title} is unavailable`} live="status">
      <p className="m-0">This could not be loaded right now. Other sections are not affected.</p>
    </StateBox>
  );
}

function OrganizationCard({
  membership,
  workspaces,
}: {
  readonly membership: TenantMembershipEntry;
  readonly workspaces: Settled<readonly WorkspaceSummary[]>;
}) {
  const tenantPath = `/tenants/${encodeURIComponent(membership.tenantId)}`;
  return (
    <Panel title="Organization and workspaces">
      <p className="m-0 mb-3 text-sm">
        <Link className={LINK_CLASS} href={tenantPath}>
          {membership.tenantName}
        </Link>{' '}
        <span className="text-[var(--color-ink-muted)]">· {roleLabel(membership.role)}</span>
      </p>
      {workspaces.kind !== 'data' ? (
        <p className="m-0 text-sm">Workspaces are unavailable right now.</p>
      ) : workspaces.data.length === 0 ? (
        <EmptyState
          title="No workspaces"
          description="This organization has no workspaces you can see yet."
        />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
          {workspaces.data.map((workspace) => {
            const base = `${tenantPath}/workspaces/${encodeURIComponent(workspace.id)}`;
            return (
              <li key={workspace.id} className="flex flex-wrap items-baseline gap-3">
                <Link className={LINK_CLASS} href={base}>
                  {workspace.name}
                </Link>
                <Link className={LINK_CLASS} href={`${base}/ai`}>
                  AI
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

async function SubscriptionCard({ tenantId }: { readonly tenantId: string }) {
  const client = await createServerBillingClient();
  const result = settle(await client.getSubscription(tenantId));
  if (result.kind === 'hidden') {
    return null;
  }
  if (result.kind === 'unavailable') {
    return <UnavailableCard title="Subscription" />;
  }
  const current = result.data;
  return (
    <Panel title="Subscription">
      {current === null ? (
        <p className="m-0 text-sm">
          No subscription.{' '}
          <Link className={LINK_CLASS} href={`/billing?tenantId=${encodeURIComponent(tenantId)}`}>
            Choose a plan
          </Link>
        </p>
      ) : (
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-[var(--color-ink-muted)]">Status</dt>
          <dd className="m-0 font-medium">{current.status.replace('_', ' ')}</dd>
          <dt className="text-[var(--color-ink-muted)]">Plan</dt>
          <dd className="m-0">{current.planName}</dd>
          <dt className="text-[var(--color-ink-muted)]">Current period ends</dt>
          <dd className="m-0">{formatTimestamp(current.currentPeriodEnd)}</dd>
        </dl>
      )}
    </Panel>
  );
}

async function UsageSection({ tenantId }: { readonly tenantId: string }) {
  const client = await createServerUsageClient();
  return <UsageCard usage={settle(await client.getUsageSummary(tenantId))} />;
}

async function TemplatesCard() {
  const client = await createServerTemplateClient();
  const result = settle(await client.listMarketplace({ sort: 'newest', page: 1, pageSize: 1 }));
  if (result.kind !== 'data') {
    return <UnavailableCard title="Published templates" />;
  }
  return (
    <Panel title="Published templates">
      <p className="m-0 text-sm">
        <span className="font-medium">{result.data.total}</span> published{' '}
        {result.data.total === 1 ? 'template' : 'templates'}.{' '}
        <Link className={LINK_CLASS} href="/marketplace">
          Browse the marketplace
        </Link>
      </p>
    </Panel>
  );
}

async function WorkflowsCard({
  tenantId,
  workspaceId,
}: {
  readonly tenantId: string;
  readonly workspaceId: string | null;
}) {
  if (workspaceId === null) {
    return (
      <Panel title="Workflows">
        <p className="m-0 text-sm">Workflow status needs a workspace. None is available.</p>
      </Panel>
    );
  }
  const status = await readActivepiecesCapabilities(tenantId, workspaceId);
  return <CapabilityStatusCard status={status} />;
}

/**
 * Customer dashboard for the active organization.
 *
 * Every figure is the API's answer for the caller. Each card is independent: a failed read shows
 * that card as unavailable, a 403 omits it, and nothing falls back to zero.
 */
export default async function DashboardPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const params = await searchParams;
  const requested = typeof params['tenantId'] === 'string' ? params['tenantId'] : undefined;

  const memberships = await session.client.listTenants();
  if (!memberships.ok) {
    return <SessionFailureView failure={toUiFailure(memberships.error)} />;
  }
  const active = memberships.data.filter((m) => m.status === 'active');
  const current = active.find((m) => m.tenantId === requested) ?? active[0];

  if (current === undefined) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Dashboard" />
        <EmptyState
          title="No organization"
          description="You are not a member of an organization yet."
        >
          <Link className={LINK_CLASS} href="/tenants">
            Go to organizations
          </Link>
        </EmptyState>
      </div>
    );
  }

  const workspaceResult = await session.client.listWorkspaces(current.tenantId);
  if (
    !workspaceResult.ok &&
    (workspaceResult.error.status === 403 ||
      workspaceResult.error.code === 'FORBIDDEN' ||
      workspaceResult.error.code === 'MEMBERSHIP_REQUIRED')
  ) {
    return <SessionFailureView failure={toUiFailure(workspaceResult.error)} />;
  }
  const workspaces = settle(workspaceResult);
  const firstWorkspaceId =
    workspaces.kind === 'data' && workspaces.data[0] !== undefined ? workspaces.data[0].id : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Dashboard" description={`Overview for ${current.tenantName}.`}>
        {active.length > 1 ? (
          <nav aria-label="Switch organization">
            <ul className="m-0 flex list-none flex-wrap gap-3 p-0 text-sm">
              {active.map((m) => (
                <li key={m.tenantId}>
                  {m.tenantId === current.tenantId ? (
                    <span aria-current="true" className="font-medium">
                      {m.tenantName}
                    </span>
                  ) : (
                    <Link
                      className={LINK_CLASS}
                      href={`/dashboard?tenantId=${encodeURIComponent(m.tenantId)}`}
                    >
                      {m.tenantName}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
      </PageHeader>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <OrganizationCard membership={current} workspaces={workspaces} />
        {canAdministerTenant(current.role) ? (
          <SubscriptionCard tenantId={current.tenantId} />
        ) : null}
        <UsageSection tenantId={current.tenantId} />
        <TemplatesCard />
        <WorkflowsCard tenantId={current.tenantId} workspaceId={firstWorkspaceId} />
      </div>
    </div>
  );
}
