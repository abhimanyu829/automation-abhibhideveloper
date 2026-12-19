import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { resolveBillingTenant } from '../billing-state';
import { ReturnStatus } from './return-status';

export const metadata: Metadata = {
  title: 'Payment status',
};

export const dynamic = 'force-dynamic';

/**
 * Where the hosted checkout sends the customer back to.
 *
 * Arriving here is not evidence of payment. The status shown is read from the API, which reports
 * `active` only after a verified provider event.
 */
export default async function BillingReturnPage({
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
  const resolution = resolveBillingTenant(memberships.data, requested, '/billing/return');
  if (resolution.kind === 'view') {
    return resolution.view;
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Payment status" />
      <Panel title="Your subscription">
        <ReturnStatus tenantId={resolution.tenantId} />
      </Panel>
      <p className="m-0 text-sm">
        <Link
          className="text-[var(--color-accent)] underline"
          href={`/billing?tenantId=${encodeURIComponent(resolution.tenantId)}`}
        >
          Back to billing
        </Link>
      </p>
    </div>
  );
}
