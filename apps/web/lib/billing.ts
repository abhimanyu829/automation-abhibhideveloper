/**
 * The billing client (customer and platform-staff surfaces).
 *
 * One file for both audiences, like the template and AI clients: transport, CSRF strategy and error
 * envelope must not drift. Authority is enforced by the API (`tenant.billing.*`, `platform.billing.*`),
 * so nothing here widens access.
 *
 * Nothing about plans, prices, currencies or entitlements is hard-coded: every value shown comes from a
 * response parsed with a `@saas/contracts` schema. Tenant selection uses the `x-tenant-id` header, as the
 * tenancy and AI clients do; the API verifies it against membership. No request body carries a tenant id,
 * an amount or a currency.
 */

import {
  checkoutRequestSchema,
  checkoutResponseSchema,
  currentSubscriptionDtoSchema,
  paymentDtoSchema,
  planDtoSchema,
  providerStatusDtoSchema,
  publishedPlanListResponseSchema,
  subscriptionDtoSchema,
  webhookEventDtoSchema,
  type CheckoutResponse,
  type CurrentSubscriptionDto,
  type EntitlementValues,
  type PlanDto,
  type ProviderStatusDto,
  type PublishedPlanListResponse,
  type SubscriptionDto,
} from '@saas/contracts';
import { z } from 'zod';
import { requestJson, type ApiResult, type HttpMethod } from './api-client';
import type { CsrfToken } from './csrf';

/** Supplies the CSRF header value for a state-changing request. */
export type CsrfProvider = () => CsrfToken | null;

export interface BillingClientOptions {
  readonly baseUrl: string;
  readonly csrf?: CsrfProvider;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly cookieSource?: () => string | null;
}

/** Response envelopes for list routes. Items are parsed with the contract DTO schemas. */
export const planListResponseSchema = z.object({ plans: z.array(planDtoSchema) }).passthrough();
export type PlanListResponse = z.infer<typeof planListResponseSchema>;

/** Current subscription: the API returns `null` (or an empty body field) when the tenant has none. */
export const currentSubscriptionResponseSchema = z.union([
  currentSubscriptionDtoSchema,
  z.null(),
  z.object({ subscription: currentSubscriptionDtoSchema.nullable() }).passthrough(),
]);

export const paymentListResponseSchema = z
  .object({ items: z.array(paymentDtoSchema), nextCursor: z.string().nullable().optional() })
  .passthrough();
export type PaymentListResponse = z.infer<typeof paymentListResponseSchema>;

export const adminSubscriptionListResponseSchema = z
  .object({ items: z.array(subscriptionDtoSchema), nextCursor: z.string().nullable().optional() })
  .passthrough();
export type AdminSubscriptionListResponse = z.infer<typeof adminSubscriptionListResponseSchema>;

export const webhookEventListResponseSchema = z
  .object({ items: z.array(webhookEventDtoSchema), nextCursor: z.string().nullable().optional() })
  .passthrough();
export type WebhookEventListResponse = z.infer<typeof webhookEventListResponseSchema>;

/** Draft price/version input. The API validates ranges; amounts are decimal strings, never floats. */
export interface PlanPriceInput {
  readonly interval: string;
  readonly currency: string;
  readonly amountMinor: string;
}

export interface CreatePlanRequest {
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
  readonly prices: readonly PlanPriceInput[];
  readonly entitlements: EntitlementValues;
}

export interface UpdatePlanVersionRequest {
  readonly name: string;
  readonly description?: string | null;
  readonly prices: readonly PlanPriceInput[];
  readonly entitlements: EntitlementValues;
}

export interface BillingClient {
  // Customer (tenant) surface
  listPlans(tenantId: string): Promise<ApiResult<PublishedPlanListResponse>>;
  startCheckout(
    tenantId: string,
    input: { readonly priceId: string; readonly idempotencyKey: string },
  ): Promise<ApiResult<CheckoutResponse>>;
  getSubscription(tenantId: string): Promise<ApiResult<CurrentSubscriptionDto | null>>;
  cancelSubscription(tenantId: string): Promise<ApiResult<SubscriptionDto>>;
  listPayments(tenantId: string, cursor?: string): Promise<ApiResult<PaymentListResponse>>;

  // Platform staff surface
  adminListPlans(): Promise<ApiResult<PlanListResponse>>;
  adminCreatePlan(input: CreatePlanRequest): Promise<ApiResult<PlanDto>>;
  adminUpdateVersion(
    planId: string,
    versionId: string,
    input: UpdatePlanVersionRequest,
  ): Promise<ApiResult<PlanDto>>;
  adminPublishVersion(planId: string, versionId: string): Promise<ApiResult<PlanDto>>;
  adminArchivePlan(planId: string): Promise<ApiResult<PlanDto>>;
  adminPreviewVersion(
    planId: string,
    versionId: string,
  ): Promise<ApiResult<PublishedPlanListResponse>>;
  adminListSubscriptions(cursor?: string): Promise<ApiResult<AdminSubscriptionListResponse>>;
  adminListWebhookEvents(cursor?: string): Promise<ApiResult<WebhookEventListResponse>>;
  adminProviderStatus(): Promise<ApiResult<ProviderStatusDto>>;
  adminCancelSubscription(
    subscriptionId: string,
    reason: string,
  ): Promise<ApiResult<SubscriptionDto>>;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/** Query string for an optional opaque cursor. */
function cursorQuery(cursor: string | undefined): string {
  return cursor === undefined ? '' : `?cursor=${segment(cursor)}`;
}

/**
 * A new idempotency key, valid under `idempotencyKeySchema` (`[A-Za-z0-9._:-]{8,128}`).
 * Generate it once per user intent and reuse it when retrying the same checkout.
 */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `chk-${hex}`;
}

/** Formats a decimal-string minor amount for display, using the currency's own exponent. */
export function formatMinorAmount(amountMinor: string, currency: string): string {
  let digits = 2;
  try {
    digits =
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
  } catch {
    digits = 2;
  }
  const negative = amountMinor.startsWith('-');
  const raw = negative ? amountMinor.slice(1) : amountMinor;
  const padded = raw.padStart(digits + 1, '0');
  const whole = padded.slice(0, padded.length - digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = digits === 0 ? '' : `.${padded.slice(padded.length - digits)}`;
  return `${negative ? '-' : ''}${currency} ${whole}${fraction}`;
}

export function createBillingClient(options: BillingClientOptions): BillingClient {
  const common = {
    baseUrl: options.baseUrl,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.cookieSource === undefined ? {} : { cookieSource: options.cookieSource }),
  };

  function headersFor(
    method: HttpMethod,
    extra?: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> | undefined {
    const headers: Record<string, string> = { ...extra };
    if (method !== 'GET' && options.csrf !== undefined) {
      const token = options.csrf();
      if (token !== null) {
        headers['x-csrf-token'] = String(token);
      }
    }
    return Object.keys(headers).length === 0 ? undefined : headers;
  }

  function send<T>(
    method: HttpMethod,
    path: string,
    schema: { parse(input: unknown): T },
    body?: unknown,
    extra?: Readonly<Record<string, string>>,
  ): Promise<ApiResult<T>> {
    const headers = headersFor(method, extra);
    return requestJson({
      ...common,
      method,
      path,
      schema,
      ...(body === undefined ? {} : { body }),
      ...(headers === undefined ? {} : { headers }),
    });
  }

  const tenant = (tenantId: string): Readonly<Record<string, string>> => ({
    'x-tenant-id': tenantId,
  });

  return {
    listPlans: (tenantId) =>
      send('GET', '/billing/plans', publishedPlanListResponseSchema, undefined, tenant(tenantId)),
    startCheckout: (tenantId, input) =>
      send(
        'POST',
        '/billing/checkout',
        checkoutResponseSchema,
        // Parsed first so a malformed key never leaves the browser.
        checkoutRequestSchema.parse({
          priceId: input.priceId,
          idempotencyKey: input.idempotencyKey,
        }),
        tenant(tenantId),
      ),
    getSubscription: async (tenantId) => {
      const result = await send(
        'GET',
        '/billing/subscription',
        currentSubscriptionResponseSchema,
        undefined,
        tenant(tenantId),
      );
      if (!result.ok) {
        return result;
      }
      const data = result.data;
      if (data === null) {
        return { ok: true, data: null };
      }
      if ('subscription' in data) {
        return { ok: true, data: data.subscription };
      }
      return { ok: true, data };
    },
    cancelSubscription: (tenantId) =>
      send('POST', '/billing/subscription/cancel', subscriptionDtoSchema, {}, tenant(tenantId)),
    listPayments: (tenantId, cursor) =>
      send(
        'GET',
        `/billing/payments${cursorQuery(cursor)}`,
        paymentListResponseSchema,
        undefined,
        tenant(tenantId),
      ),

    adminListPlans: () => send('GET', '/admin/billing/plans', planListResponseSchema),
    adminCreatePlan: (input) => send('POST', '/admin/billing/plans', planDtoSchema, input),
    adminUpdateVersion: (planId, versionId, input) =>
      send(
        'PUT',
        `/admin/billing/plans/${segment(planId)}/versions/${segment(versionId)}`,
        planDtoSchema,
        input,
      ),
    adminPublishVersion: (planId, versionId) =>
      send(
        'POST',
        `/admin/billing/plans/${segment(planId)}/versions/${segment(versionId)}/publish`,
        planDtoSchema,
        {},
      ),
    adminArchivePlan: (planId) =>
      send('POST', `/admin/billing/plans/${segment(planId)}/archive`, planDtoSchema, {}),
    adminPreviewVersion: (planId, versionId) =>
      send(
        'GET',
        `/admin/billing/plans/${segment(planId)}/versions/${segment(versionId)}/preview`,
        publishedPlanListResponseSchema,
      ),
    adminListSubscriptions: (cursor) =>
      send(
        'GET',
        `/admin/billing/subscriptions${cursorQuery(cursor)}`,
        adminSubscriptionListResponseSchema,
      ),
    adminListWebhookEvents: (cursor) =>
      send(
        'GET',
        `/admin/billing/webhook-events${cursorQuery(cursor)}`,
        webhookEventListResponseSchema,
      ),
    adminProviderStatus: () =>
      send('GET', '/admin/billing/provider-status', providerStatusDtoSchema),
    adminCancelSubscription: (subscriptionId, reason) =>
      send(
        'POST',
        `/admin/billing/subscriptions/${segment(subscriptionId)}/cancel`,
        subscriptionDtoSchema,
        { reason },
      ),
  };
}
