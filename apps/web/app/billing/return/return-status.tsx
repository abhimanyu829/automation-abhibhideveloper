'use client';

import { useEffect, useState } from 'react';
import type { CurrentSubscriptionDto } from '@saas/contracts';
import { FailureView, LoadingState, StateBox } from '@/components/state-view';
import type { BillingClient } from '@/lib/billing';
import { getBrowserBillingClient } from '@/lib/browser-billing';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import {
  BillingNotPermittedView,
  BillingUnavailableView,
  classifyBillingFailure,
} from '../billing-state';

type Observed =
  | { readonly kind: 'checking' }
  | { readonly kind: 'subscription'; readonly subscription: CurrentSubscriptionDto | null }
  | { readonly kind: 'not_permitted' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failure'; readonly failure: UiFailure };

export const POLL_INTERVAL_MS = 3000;
export const MAX_POLLS = 20;

/**
 * Shows what the server says about the subscription after the hosted checkout.
 *
 * Coming back from the provider proves nothing: only the server's own status can say `active`, and it
 * does so only after a verified provider event. While the status is `pending` (or no subscription is
 * visible yet) this polls the API and says the payment is still being confirmed.
 */
export function ReturnStatus({
  tenantId,
  client,
  intervalMs = POLL_INTERVAL_MS,
  maxPolls = MAX_POLLS,
}: {
  readonly tenantId: string;
  readonly client?: BillingClient;
  readonly intervalMs?: number;
  readonly maxPolls?: number;
}) {
  const [observed, setObserved] = useState<Observed>({ kind: 'checking' });
  const [exhausted, setExhausted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const api = client ?? getBrowserBillingClient();

    async function poll(attempt: number): Promise<void> {
      const result = await api.getSubscription(tenantId);
      if (cancelled) {
        return;
      }
      if (!result.ok) {
        const kind = classifyBillingFailure(result.error);
        if (kind === 'not_permitted') {
          setObserved({ kind: 'not_permitted' });
        } else if (kind === 'unavailable') {
          setObserved({ kind: 'unavailable' });
        } else {
          setObserved({ kind: 'failure', failure: toUiFailure(result.error) });
        }
        return;
      }
      setObserved({ kind: 'subscription', subscription: result.data });
      const settled = result.data !== null && result.data.status !== 'pending';
      if (settled) {
        return;
      }
      if (attempt + 1 >= maxPolls) {
        setExhausted(true);
        return;
      }
      timer = setTimeout(() => {
        void poll(attempt + 1);
      }, intervalMs);
    }

    void poll(0);
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [tenantId, client, intervalMs, maxPolls]);

  switch (observed.kind) {
    case 'checking':
      return <LoadingState what="Checking your payment status…" />;
    case 'not_permitted':
      return <BillingNotPermittedView />;
    case 'unavailable':
      return <BillingUnavailableView />;
    case 'failure':
      return <FailureView failure={observed.failure} />;
    case 'subscription': {
      const subscription = observed.subscription;
      if (subscription === null || subscription.status === 'pending') {
        return (
          <StateBox tone="info" live="status" title="Payment is being confirmed">
            <p className="m-0">
              Your payment has not been confirmed yet. Your subscription stays pending until the
              payment provider confirms it, which can take a short while.
            </p>
            {exhausted ? (
              <p className="m-0">
                It is still pending. You can leave this page and check the billing page later.
              </p>
            ) : (
              <p className="m-0">This page checks again automatically.</p>
            )}
          </StateBox>
        );
      }
      if (subscription.status === 'active') {
        return (
          <StateBox tone="info" live="status" title="Subscription active">
            <p className="m-0">
              The platform confirms your {subscription.planName} subscription is active.
            </p>
          </StateBox>
        );
      }
      return (
        <StateBox tone="warning" live="status" title="Subscription not active">
          <p className="m-0">
            The platform reports this subscription as {subscription.status.replace('_', ' ')}.
          </p>
        </StateBox>
      );
    }
  }
}
