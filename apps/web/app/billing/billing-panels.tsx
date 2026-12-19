'use client';

import { useRef, useState } from 'react';
import type { PublishedPlanDto, SubscriptionStatus } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { formatMinorAmount, type BillingClient } from '@/lib/billing';
import { getBrowserBillingClient, newIdempotencyKey } from '@/lib/browser-billing';
import { hardNavigate, hardReload, type Navigator, type Reloader } from '@/lib/navigation';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import { BillingUnavailableView, classifyBillingFailure } from './billing-state';

/** Statuses for which the server already holds a live subscription: a second checkout would conflict. */
const LIVE_STATUSES: ReadonlySet<SubscriptionStatus> = new Set<SubscriptionStatus>([
  'pending',
  'active',
  'past_due',
]);

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  'workspace.max_count': 'Maximum workspaces',
  'ai.enabled': 'AI access',
  'ai.allowed_models': 'Allowed AI models',
  'ai.rpm_limit': 'AI requests per minute',
  'ai.period_tokens': 'AI tokens per billing period',
};

function describeEntitlement(value: unknown): string {
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? 'None' : value.join(', ');
  }
  return String(value);
}

/** Only http(s) hosted checkout pages are followed. */
function isNavigableUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The published plans, with a checkout button per price.
 *
 * Every plan, price and entitlement comes from the server. The idempotency key is generated once per
 * price and reused on a retry of the same intent, so a double click or a retry cannot create a second
 * checkout. Pressing checkout starts a hosted payment; it never changes the subscription by itself.
 */
export function PlanList({
  tenantId,
  plans,
  subscriptionStatus,
  currentPlanVersionId,
  checkoutDisabled,
  client,
  navigate = hardNavigate,
}: {
  readonly tenantId: string;
  readonly plans: readonly PublishedPlanDto[];
  readonly subscriptionStatus: SubscriptionStatus | null;
  readonly currentPlanVersionId: string | null;
  readonly checkoutDisabled: boolean;
  readonly client?: BillingClient;
  readonly navigate?: Navigator;
}) {
  const keys = useRef(new Map<string, string>());
  const [pendingPriceId, setPendingPriceId] = useState<string | null>(null);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const hasLive = subscriptionStatus !== null && LIVE_STATUSES.has(subscriptionStatus);
  const blocked = checkoutDisabled || unavailable || hasLive;

  async function checkout(priceId: string): Promise<void> {
    let key = keys.current.get(priceId);
    if (key === undefined) {
      key = newIdempotencyKey();
      keys.current.set(priceId, key);
    }
    setPendingPriceId(priceId);
    setFailure(null);
    const result = await (client ?? getBrowserBillingClient()).startCheckout(tenantId, {
      priceId,
      idempotencyKey: key,
    });
    setPendingPriceId(null);
    if (!result.ok) {
      if (classifyBillingFailure(result.error) === 'unavailable') {
        setUnavailable(true);
        return;
      }
      setFailure(toUiFailure(result.error));
      return;
    }
    if (result.data.status !== 'created' || result.data.hostedUrl === null) {
      setFailure({
        kind: 'server_unavailable',
        message: 'Checkout could not be started. Nothing was charged. Try again in a moment.',
        requestId: null,
        fieldErrors: {},
      });
      return;
    }
    if (!isNavigableUrl(result.data.hostedUrl)) {
      setFailure({
        kind: 'unexpected_response',
        message: 'The checkout address was not usable.',
        requestId: null,
        fieldErrors: {},
      });
      return;
    }
    // The payment completes at the provider; the return page reads the server's subscription state.
    navigate(result.data.hostedUrl);
  }

  return (
    <div className="flex flex-col gap-4">
      {unavailable ? <BillingUnavailableView /> : null}
      {hasLive ? (
        <p className="m-0 text-sm text-[var(--color-ink-muted)]">
          This organization already has a subscription, so checkout is disabled.
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-4 p-0">
        {plans.map((plan) => {
          const entitlements = Object.entries(plan.version.entitlements);
          return (
            <li
              key={plan.id}
              className="flex flex-col gap-2 border-b border-[var(--color-border-subtle)] pb-4 last:border-b-0 last:pb-0"
            >
              <span className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">{plan.version.name}</span>
                {currentPlanVersionId === plan.version.id ? (
                  <span className="text-xs text-[var(--color-ink-muted)]">Current plan</span>
                ) : null}
              </span>
              {plan.version.description === null ? null : (
                <span className="text-sm text-[var(--color-ink-muted)]">
                  {plan.version.description}
                </span>
              )}
              {entitlements.length === 0 ? null : (
                <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {entitlements.map(([capability, value]) => (
                    <div key={capability} className="contents">
                      <dt className="text-[var(--color-ink-muted)]">
                        {CAPABILITY_LABELS[capability] ?? capability}
                      </dt>
                      <dd className="m-0">{describeEntitlement(value)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {plan.version.prices.map((price) => (
                  <li
                    key={price.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-sm"
                  >
                    <span>
                      {formatMinorAmount(price.amountMinor, price.currency)} / {price.interval}
                    </span>
                    <button
                      type="button"
                      onClick={() => void checkout(price.id)}
                      disabled={blocked || pendingPriceId !== null}
                      aria-disabled={blocked || pendingPriceId !== null}
                      className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-60"
                    >
                      {pendingPriceId === price.id ? 'Starting checkout…' : 'Subscribe'}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}

/**
 * Cancels at the end of the current period, after an explicit confirmation.
 *
 * The customer surface only ever cancels at period end; access continues until then.
 */
export function CancelSubscriptionPanel({
  tenantId,
  periodEnd,
  client,
  reload = hardReload,
}: {
  readonly tenantId: string;
  readonly periodEnd: string;
  readonly client?: BillingClient;
  readonly reload?: Reloader;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function cancel(): Promise<void> {
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserBillingClient()).cancelSubscription(tenantId);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => {
          setConfirming(true);
        }}
        className="self-start rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-1.5 text-sm font-medium"
      >
        Cancel at period end
      </button>
    );
  }

  return (
    <div role="alertdialog" aria-label="Confirm cancellation" className="flex flex-col gap-2">
      <p className="m-0 text-sm">
        Cancel this subscription at the end of the current period ({periodEnd})? Access continues
        until then and no further renewal is charged.
      </p>
      <span className="flex gap-2">
        <button
          type="button"
          onClick={() => void cancel()}
          disabled={pending}
          aria-disabled={pending}
          className="rounded-md bg-[var(--color-critical)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {pending ? 'Cancelling…' : 'Confirm cancellation'}
        </button>
        <button
          type="button"
          onClick={() => {
            setConfirming(false);
          }}
          disabled={pending}
          className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm font-medium"
        >
          Keep subscription
        </button>
      </span>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
