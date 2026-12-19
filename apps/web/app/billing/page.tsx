import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatMinorAmount } from '@/lib/billing';
import { formatTimestamp } from '@/lib/format';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { CancelSubscriptionPanel, PlanList } from './billing-panels';
import {
  BillingNotPermittedView,
  BillingUnavailableView,
  classifyBillingFailure,
  resolveBillingTenant,
} from './billing-state';

export const metadata: Metadata = {
  title: 'Billing',
};

export const dynamic = 'force-dynamic';

/** Only http(s) receipt links are rendered as links. */
function safeReceiptUrl(url: string | null): string | null {
  if (url === null) {
    return null;
  }
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'https:' || protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Billing overview for one organization.
 *
 * Everything shown is the server's answer: the subscription state, the published plans and prices,
 * and the payment history. The page holds no plan, price or entitlement of its own. The subscription
 * is read first; if the caller lacks `tenant.billing.read` the API refuses it and nothing else is
 * requested.
 */
export default async function BillingPage({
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
  const resolution = resolveBillingTenant(memberships.data, requested, '/billing');
  if (resolution.kind === 'view') {
    return resolution.view;
  }
  const tenantId = resolution.tenantId;

  const client = await createServerBillingClient();
  const subscription = await client.getSubscription(tenantId);
  if (!subscription.ok) {
    const kind = classifyBillingFailure(subscription.error);
    if (kind === 'not_permitted') {
      return (
        <div className="flex flex-col gap-6">
          <PageHeader title="Billing" />
          <BillingNotPermittedView />
        </div>
      );
    }
    if (kind === 'unavailable') {
      return (
        <div className="flex flex-col gap-6">
          <PageHeader title="Billing" />
          <BillingUnavailableView />
        </div>
      );
    }
    return <SessionFailureView failure={toUiFailure(subscription.error)} />;
  }

  const [plans, payments] = await Promise.all([
    client.listPlans(tenantId),
    client.listPayments(tenantId),
  ]);

  let unavailable = false;
  for (const result of [plans, payments]) {
    if (!result.ok) {
      const kind = classifyBillingFailure(result.error);
      if (kind === 'unavailable') {
        unavailable = true;
      } else {
        return <SessionFailureView failure={toUiFailure(result.error)} />;
      }
    }
  }

  const current = subscription.data;
  const showCancel =
    current !== null &&
    current.status === 'active' &&
    !current.cancelAtPeriodEnd &&
    current.currentPeriodEnd !== null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Billing"
        description="Your subscription, the available plans, and your payment history. Everything here is the platform's own record."
      />

      {unavailable ? <BillingUnavailableView /> : null}

      <Panel title="Subscription">
        {current === null ? (
          <EmptyState
            title="No subscription"
            description="This organization has no subscription. Choose a plan below to start one."
          />
        ) : (
          <div className="flex flex-col gap-3">
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-[var(--color-ink-muted)]">Status</dt>
              <dd className="m-0 font-medium">{current.status.replace('_', ' ')}</dd>
              <dt className="text-[var(--color-ink-muted)]">Plan</dt>
              <dd className="m-0">{current.planName}</dd>
              <dt className="text-[var(--color-ink-muted)]">Price</dt>
              <dd className="m-0">
                {formatMinorAmount(current.amountMinor, current.currency)} / {current.interval}
              </dd>
              <dt className="text-[var(--color-ink-muted)]">Current period ends</dt>
              <dd className="m-0">{formatTimestamp(current.currentPeriodEnd)}</dd>
              <dt className="text-[var(--color-ink-muted)]">Cancellation</dt>
              <dd className="m-0">
                {current.cancelAtPeriodEnd
                  ? 'Cancels at the end of the current period'
                  : 'Not scheduled'}
              </dd>
            </dl>
            {current.status === 'pending' ? (
              <p className="m-0 text-sm text-[var(--color-ink-muted)]">
                Payment has not been confirmed yet. The subscription becomes active only when the
                payment provider confirms it.
              </p>
            ) : null}
            {current.status === 'past_due' ? (
              <p className="m-0 text-sm text-[var(--color-caution)]">
                The latest payment failed. Update your payment method with the provider to keep
                access.
              </p>
            ) : null}
            {showCancel && current.currentPeriodEnd !== null ? (
              <CancelSubscriptionPanel
                tenantId={tenantId}
                periodEnd={formatTimestamp(current.currentPeriodEnd)}
              />
            ) : null}
          </div>
        )}
      </Panel>

      <Panel title="Plans">
        {!plans.ok ? (
          <EmptyState
            title="Plans are not available"
            description="Plans could not be loaded in this environment."
          />
        ) : plans.data.plans.length === 0 ? (
          <EmptyState
            title="No plans published"
            description="No plan is available to subscribe to yet."
          />
        ) : (
          <PlanList
            tenantId={tenantId}
            plans={plans.data.plans}
            subscriptionStatus={current === null ? null : current.status}
            currentPlanVersionId={current === null ? null : current.planVersionId}
            checkoutDisabled={unavailable}
          />
        )}
        {plans.ok && plans.data.notProvided.length > 0 ? (
          <ul className="m-0 mt-4 flex list-none flex-col gap-1 p-0 text-xs text-[var(--color-ink-muted)]">
            {plans.data.notProvided.map((statement) => (
              <li key={statement}>{statement}</li>
            ))}
          </ul>
        ) : null}
      </Panel>

      <Panel title="Payment history">
        {!payments.ok || payments.data.items.length === 0 ? (
          <EmptyState title="No payments" description="No payment has been recorded yet." />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {payments.data.items.map((payment) => {
              const receipt = safeReceiptUrl(payment.receiptUrl);
              return (
                <li
                  key={payment.id}
                  className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 text-sm first:pt-0 last:border-b-0 last:pb-0"
                >
                  <span className="flex flex-col gap-0.5">
                    <span className="font-medium">
                      {formatMinorAmount(payment.amountMinor, payment.currency)}
                    </span>
                    <span className="text-xs text-[var(--color-ink-muted)]">
                      {payment.status} · {formatTimestamp(payment.providerCreatedAt)}
                    </span>
                  </span>
                  {receipt === null ? null : (
                    <a
                      className="text-[var(--color-accent)] underline"
                      href={receipt}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Receipt
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}
