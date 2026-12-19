import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { ProviderStatusBadge } from '../provider-status-badge';

export const metadata: Metadata = {
  title: 'Billing webhook events',
};

export const dynamic = 'force-dynamic';

/** Webhook delivery log. Shows type, state, time and failure reason only; the payload is never loaded. */
export default async function AdminBillingWebhooksPage({
  searchParams,
}: {
  readonly searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const query = await searchParams;
  const raw = query['cursor'];
  const cursor = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';

  const client = await createServerBillingClient();
  const [result, provider] = await Promise.all([
    client.adminListWebhookEvents(cursor === '' ? undefined : cursor),
    client.adminProviderStatus(),
  ]);
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }
  const nextCursor = result.data.nextCursor ?? null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Webhook events"
        description="Provider deliveries and how each was handled."
      >
        <span className="flex flex-wrap items-center gap-3 text-sm">
          <ProviderStatusBadge status={provider.ok ? provider.data : null} />
          <Link className="text-[var(--color-accent)] underline" href="/admin/billing/plans">
            Plans
          </Link>
        </span>
      </PageHeader>

      <Panel
        title={`${result.data.items.length} event${result.data.items.length === 1 ? '' : 's'} on this page`}
      >
        {result.data.items.length === 0 ? (
          <EmptyState
            title="No webhook events"
            description="No provider delivery has been recorded."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {result.data.items.map((event) => (
              <li
                key={event.id}
                className="flex flex-col gap-1 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span className="font-mono text-xs">{event.eventType}</span>
                  <span className="font-medium">{event.state}</span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  received {formatTimestamp(event.receivedAt)}
                  {event.processedAt === null
                    ? ''
                    : ` · processed ${formatTimestamp(event.processedAt)}`}
                </span>
                {event.failureReason === null ? null : (
                  <span className="text-xs text-[var(--color-critical)]">
                    Reason: {event.failureReason}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {nextCursor === null ? null : (
          <p className="mt-4 mb-0 text-sm">
            <Link
              className="text-[var(--color-accent)] underline"
              href={`/admin/billing/webhooks?cursor=${encodeURIComponent(nextCursor)}`}
            >
              Next page
            </Link>
          </p>
        )}
      </Panel>
    </div>
  );
}
