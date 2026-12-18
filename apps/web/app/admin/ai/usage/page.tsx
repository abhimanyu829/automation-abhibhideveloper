import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerAiClient } from '@/lib/server-ai';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';

export const metadata: Metadata = {
  title: 'AI usage',
};

export const dynamic = 'force-dynamic';

/**
 * Platform-wide AI usage.
 *
 * Every figure comes from the ledger, which records what a request actually consumed and what it cost at
 * the rate in force. Three numbers are deliberately separate rather than merged into one "spend":
 *
 *  * `spentMinor` — the sum of recorded costs.
 *  * `unknownCostRequests` — requests that succeeded against a model with no price. Their cost is
 *    *unknown*, not zero, so they are counted apart instead of being quietly added as nothing.
 *  * `requests` — how many requests the ledger holds this period, whatever their outcome.
 */
export default async function AdminAiUsagePage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const client = await createServerAiClient();
  const result = await client.staffUsage();
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const { events, periodConsumption } = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="AI usage"
        description="What the platform actually served and what it cost. No prompt or completion text is stored anywhere, so none can appear here."
      />

      <Panel title={`This period (${periodConsumption.period})`} description="UTC month to date.">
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
            <dt className="text-xs text-[var(--color-ink-muted)]">Platform budget cap</dt>
            <dd className="m-0 font-medium">
              {periodConsumption.limitMinor === null
                ? 'none (caps are per workspace)'
                : `${periodConsumption.limitMinor} ${periodConsumption.currency}`}
            </dd>
          </div>
        </dl>
      </Panel>

      <Panel
        title={`${events.length} recent event${events.length === 1 ? '' : 's'}`}
        description="Newest first, across every tenant. Token counts and latency are what the provider reported."
      >
        {events.length === 0 ? (
          <EmptyState
            title="No AI requests recorded"
            description="The ledger is empty. That is a real zero: nothing has been served, so there is nothing to bill and nothing to report."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {events.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <span className="font-mono text-sm">{event.modelAlias}</span>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    tenant {event.tenantId} · workspace {event.workspaceId} · {event.providerType}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {event.status}
                  {event.errorCode === null ? '' : ` (${event.errorCode})`} ·{' '}
                  {event.promptTokens === null
                    ? 'prompt tokens unknown'
                    : `${event.promptTokens} prompt`}
                  {' / '}
                  {event.completionTokens === null
                    ? 'completion tokens unknown'
                    : `${event.completionTokens} completion`}
                  {event.latencyMs === null ? '' : ` · ${event.latencyMs} ms`} ·{' '}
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
