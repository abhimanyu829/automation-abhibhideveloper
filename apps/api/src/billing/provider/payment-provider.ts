import type { IncomingHttpHeaders } from 'node:http';
import type { BillingInterval, SupportedCurrency } from '@saas/contracts';

/** DI token for the single configured provider. */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/**
 * Stored price data the provider needs. Built by the checkout service from the database,
 * never from client input.
 */
export interface PublishedPrice {
  readonly priceId: string;
  readonly planName: string;
  readonly interval: BillingInterval;
  readonly currency: SupportedCurrency;
  /** Decimal string of minor units. */
  readonly amountMinor: string;
}

export type ProviderSubscriptionStatus =
  | 'created'
  | 'authenticated'
  | 'active'
  | 'pending'
  | 'halted'
  | 'cancelled'
  | 'completed'
  | 'expired';

export interface ProviderSubscriptionSnapshot {
  readonly providerSubscriptionId: string;
  readonly status: ProviderSubscriptionStatus;
  readonly currentStartEpochS: number | null;
  readonly currentEndEpochS: number | null;
  readonly paidCount: number;
}

export interface MappedProviderEvent {
  eventId: string;
  type: string;
  createdAtEpochS: number;
  providerSubscriptionId: string | null;
  notesCheckoutId: string | null;
  providerStatus: string | null;
  currentStartEpochS: number | null;
  currentEndEpochS: number | null;
  payment: {
    id: string;
    invoiceId: string | null;
    amountMinor: string;
    currency: string;
    status: string;
    createdAtEpochS: number;
    receiptUrl: string | null;
  } | null;
}

export interface PaymentProvider {
  readonly status: 'configured' | 'not_configured';
  ensureProviderPlan(price: PublishedPrice): Promise<{ providerPlanId: string }>;
  createCheckout(input: {
    providerPlanId: string;
    checkoutId: string;
    interval: BillingInterval;
  }): Promise<{ providerSubscriptionId: string; hostedUrl: string }>;
  fetchSubscription(providerSubscriptionId: string): Promise<ProviderSubscriptionSnapshot>;
  cancelSubscription(
    providerSubscriptionId: string,
    atCycleEnd: boolean,
  ): Promise<ProviderSubscriptionSnapshot>;
  /** Throws on failure. Returns the provider event id. */
  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): { eventId: string };
  /** Pure; call only after `verifyWebhook` succeeded. */
  mapWebhookEvent(rawBody: Buffer): MappedProviderEvent;
}
