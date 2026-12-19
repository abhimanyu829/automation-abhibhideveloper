/**
 * Razorpay Subscriptions facts pinned from the official documentation (re-verified for
 * task 4.1). Change a value here only after re-reading the linked page.
 */

/** REST base. The API version is the `/v1` path segment. https://razorpay.com/docs/api/payments/subscriptions/create-plan/ */
export const RAZORPAY_API_VERSION = 'v1';
export const RAZORPAY_API_BASE_URL = `https://api.razorpay.com/${RAZORPAY_API_VERSION}`;

/**
 * Optional DI token for a base-URL override. Nothing provides it in the application, so
 * production always uses RAZORPAY_API_BASE_URL. Tests construct the provider directly with a
 * loopback stand-in URL.
 */
export const RAZORPAY_BASE_URL_OVERRIDE = Symbol('RAZORPAY_BASE_URL_OVERRIDE');

/**
 * Plan `period` values accepted by Create a Plan: daily, weekly, monthly, quarterly, yearly
 * (response lists daily, weekly, monthly, yearly). This platform only uses the two below.
 * https://razorpay.com/docs/api/payments/subscriptions/create-plan/
 */
export const RAZORPAY_PLAN_PERIOD = {
  monthly: 'monthly',
  annual: 'yearly',
} as const;

/** Billing cycles every plan created here repeats at (`interval` = 1 period). */
export const RAZORPAY_PLAN_INTERVAL = 1;

/**
 * `total_count` is required unless `end_at` is sent; the docs state a maximum subscription
 * duration of 100 years. Cycles = 100 years / cycle length.
 * https://razorpay.com/docs/api/payments/subscriptions/create-subscription/
 */
export const RAZORPAY_MAX_SUBSCRIPTION_YEARS = 100;
export const RAZORPAY_TOTAL_COUNT = {
  monthly: RAZORPAY_MAX_SUBSCRIPTION_YEARS * 12,
  annual: RAZORPAY_MAX_SUBSCRIPTION_YEARS,
} as const;

/**
 * Subscription entity statuses.
 * https://razorpay.com/docs/api/payments/subscriptions/create-subscription/
 */
export const RAZORPAY_SUBSCRIPTION_STATUSES = [
  'created',
  'authenticated',
  'active',
  'pending',
  'halted',
  'cancelled',
  'completed',
  'expired',
] as const;
export type RazorpaySubscriptionStatus = (typeof RAZORPAY_SUBSCRIPTION_STATUSES)[number];

/**
 * Webhook events this platform consumes. Delivery order is not guaranteed.
 * https://razorpay.com/docs/webhooks/validate-test/
 */
export const RAZORPAY_SUBSCRIPTION_EVENTS = [
  'subscription.authenticated',
  'subscription.activated',
  'subscription.charged',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
] as const;

/** Cancel: POST /subscriptions/:id/cancel with boolean `cancel_at_cycle_end`.
 * https://razorpay.com/docs/api/payments/subscriptions/cancel-subscription/ */
export const RAZORPAY_CANCEL_BODY_FLAG = 'cancel_at_cycle_end';

/** Provider identifier stored in `billing_provider_plans.provider`. */
export const RAZORPAY_PROVIDER_NAME = 'razorpay';

/** Provider ids: `plan_`/`sub_` followed by alphanumerics (docs show 14 characters). */
export const RAZORPAY_PLAN_ID_PATTERN = /^plan_[A-Za-z0-9]{6,40}$/u;
export const RAZORPAY_SUBSCRIPTION_ID_PATTERN = /^sub_[A-Za-z0-9]{6,40}$/u;
