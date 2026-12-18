import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState, StateBox } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerAiClient } from '@/lib/server-ai';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';

export const metadata: Metadata = {
  title: 'Workspace AI',
};

export const dynamic = 'force-dynamic';

/**
 * What AI this workspace may use, and what it has spent.
 *
 * Reads `/ai/access` and `/ai/usage` with the caller's own session and the `x-tenant-id` selector. The API
 * verifies that selector against the caller's membership before it answers, so this page cannot show
 * another organization's policy — the refusal would arrive as a failure view instead.
 *
 * A workspace with no policy row is not "allowed by default": the page says the workspace is not
 * configured for AI, which is exactly what the request path would answer.
 */
export default async function WorkspaceAiPage({
  params,
}: {
  readonly params: Promise<{ readonly tenantId: string; readonly workspaceId: string }>;
}) {
  const { tenantId, workspaceId } = await params;

  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const client = await createServerAiClient();
  const access = await client.workspaceAccess(tenantId, workspaceId);
  if (!access.ok) {
    return <SessionFailureView failure={toUiFailure(access.error)} />;
  }

  const usage = await client.workspaceUsage(tenantId, workspaceId);
  if (!usage.ok) {
    return <SessionFailureView failure={toUiFailure(usage.error)} />;
  }

  const policy = access.data;
  const { events, periodConsumption } = usage.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="AI"
        description="Which models this workspace may request, its rate and budget limits, and what it has actually used."
      >
        <Link
          className="text-sm text-[var(--color-accent)] underline"
          href={`/tenants/${tenantId}/workspaces/${workspaceId}`}
        >
          Back to the workspace
        </Link>
      </PageHeader>

      {policy.enabled ? null : (
        <StateBox tone="warning" title="AI is not enabled for this workspace">
          <p className="m-0">
            There is no enabled AI policy for this workspace, so a request is refused before any
            provider is contacted. A platform administrator has to configure the policy.
          </p>
        </StateBox>
      )}

      <Panel
        title="Policy"
        description="Set by platform staff. The effective output cap is the smallest of your request, this policy, and the deployment setting."
      >
        <dl className="m-0 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Enabled</dt>
            <dd className="m-0 font-medium">{policy.enabled ? 'yes' : 'no'}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Allowed models</dt>
            <dd className="m-0 font-mono text-xs">
              {policy.allowedModelAliases.length === 0
                ? 'none'
                : policy.allowedModelAliases.join(', ')}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Requests per minute</dt>
            <dd className="m-0 font-medium">{policy.requestsPerMinute}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Max output tokens</dt>
            <dd className="m-0 font-medium">{policy.maxOutputTokens}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Budget</dt>
            <dd className="m-0 font-medium">
              {policy.budgetLimitMinor === null
                ? `no cap (${policy.budgetPeriod})`
                : `${policy.budgetLimitMinor} ${policy.budgetCurrency} (minor units) per ${policy.budgetPeriod === 'daily' ? 'day' : 'month'}`}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Default model</dt>
            <dd className="m-0 font-mono text-xs">{policy.defaultModelAlias ?? 'none'}</dd>
          </div>
        </dl>
      </Panel>

      <Panel
        title={`This period (${periodConsumption.period})`}
        description="Recorded cost, requests, and the requests whose cost is unknown because their model has no price."
      >
        <dl className="m-0 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Recorded cost</dt>
            <dd className="m-0 font-medium">
              {periodConsumption.spentMinor} {periodConsumption.currency} (minor units)
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Requests</dt>
            <dd className="m-0 font-medium">{periodConsumption.requests}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Unknown-cost requests</dt>
            <dd className="m-0 font-medium">{periodConsumption.unknownCostRequests}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-[var(--color-ink-muted)]">Cap</dt>
            <dd className="m-0 font-medium">
              {periodConsumption.limitMinor === null
                ? 'none'
                : `${periodConsumption.limitMinor} ${periodConsumption.currency}`}
            </dd>
          </div>
        </dl>
      </Panel>

      <Panel
        title={`${events.length} recent request${events.length === 1 ? '' : 's'}`}
        description="Newest first."
      >
        {events.length === 0 ? (
          <EmptyState
            title="No AI requests yet"
            description="Nothing has been served for this workspace, so the ledger is empty. That is a real zero."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {events.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="font-mono text-sm">{event.modelAlias}</span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {event.status}
                  {event.errorCode === null ? '' : ` (${event.errorCode})`} ·{' '}
                  {event.totalTokens === null ? 'tokens unknown' : `${event.totalTokens} tokens`} ·{' '}
                  {event.costMinor === null
                    ? 'cost unknown'
                    : `${event.costMinor} ${event.costCurrency ?? ''} minor units`}{' '}
                  · {formatTimestamp(event.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
