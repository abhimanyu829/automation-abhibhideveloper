/**
 * Billing, subscription and entitlement contracts.
 *
 * Money is always a decimal string of integer minor units (never a float).
 * Every request schema is `.strict()` so unknown fields (for example a
 * caller-supplied tenantId, amount or currency) are rejected.
 */
import { z } from 'zod';

export const BILLING_INTERVALS = ['monthly', 'annual'] as const;
export const billingIntervalSchema = z.enum(BILLING_INTERVALS);
export type BillingInterval = z.infer<typeof billingIntervalSchema>;

/** Allow-list of currencies. Extend by code change only. */
export const SUPPORTED_CURRENCIES = ['INR', 'USD'] as const;
export const supportedCurrencySchema = z.enum(SUPPORTED_CURRENCIES);
export type SupportedCurrency = z.infer<typeof supportedCurrencySchema>;

export const CAPABILITIES = [
  'workspace.max_count',
  'ai.enabled',
  'ai.allowed_models',
  'ai.rpm_limit',
  'ai.period_tokens',
] as const;
export const capabilitySchema = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof capabilitySchema>;

export const SUBSCRIPTION_STATUSES = [
  'pending',
  'active',
  'past_due',
  'canceled',
  'expired',
] as const;
export const subscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES);
export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;

export const WEBHOOK_EVENT_STATES = ['received', 'processed', 'quarantined', 'failed'] as const;
export const webhookEventStateSchema = z.enum(WEBHOOK_EVENT_STATES);
export type WebhookEventState = z.infer<typeof webhookEventStateSchema>;

/** Maximum price amount in minor units (Requirement 2.1). */
export const MAX_PRICE_AMOUNT_MINOR = 100000000000n;

/** Decimal string of a positive integer no greater than the maximum price. */
export const priceAmountMinorSchema = z
  .string()
  .refine((v) => /^[1-9][0-9]{0,11}$/.test(v), { message: 'amount must be a positive integer' })
  .refine((v) => !/^[1-9][0-9]{0,11}$/.test(v) || BigInt(v) <= MAX_PRICE_AMOUNT_MINOR, {
    message: 'amount exceeds maximum',
  });

/** Decimal string of a non-negative integer minor-unit amount (payments may be zero-safe). */
export const amountMinorStringSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);

export const aiModelAliasLowerSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);

/** Per-capability entitlement values. Unknown capabilities are rejected. */
export const entitlementValuesSchema = z
  .object({
    'workspace.max_count': z.number().int().min(0).max(1_000_000).optional(),
    'ai.enabled': z.boolean().optional(),
    'ai.allowed_models': z.array(aiModelAliasLowerSchema).max(100).optional(),
    'ai.rpm_limit': z.number().int().min(1).max(10000).optional(),
    'ai.period_tokens': z.number().int().min(1).max(1_000_000_000_000).optional(),
  })
  .strict();
export type EntitlementValues = z.infer<typeof entitlementValuesSchema>;

const uuidSchema = z.string().uuid();
const isoDateTimeSchema = z.string().datetime({ offset: true });

/* ----------------------------- Catalogue DTOs ----------------------------- */

export const planPriceDtoSchema = z
  .object({
    id: uuidSchema,
    planVersionId: uuidSchema,
    interval: billingIntervalSchema,
    currency: supportedCurrencySchema,
    amountMinor: priceAmountMinorSchema,
  })
  .strict();
export type PlanPriceDto = z.infer<typeof planPriceDtoSchema>;

export const planVersionStatusSchema = z.enum(['draft', 'published', 'superseded']);
export type PlanVersionStatus = z.infer<typeof planVersionStatusSchema>;

export const planStatusSchema = z.enum(['draft', 'active', 'archived']);
export type PlanStatus = z.infer<typeof planStatusSchema>;

export const planVersionDtoSchema = z
  .object({
    id: uuidSchema,
    planId: uuidSchema,
    version: z.number().int().min(1),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).nullable(),
    status: planVersionStatusSchema,
    publishedAt: isoDateTimeSchema.nullable(),
    prices: z.array(planPriceDtoSchema),
    entitlements: entitlementValuesSchema,
  })
  .strict();
export type PlanVersionDto = z.infer<typeof planVersionDtoSchema>;

export const planDtoSchema = z
  .object({
    id: uuidSchema,
    slug: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/),
    status: planStatusSchema,
    versions: z.array(planVersionDtoSchema),
  })
  .strict();
export type PlanDto = z.infer<typeof planDtoSchema>;

/** Published plan list returned to customers (Requirement 3.5). */
export const publishedPlanDtoSchema = z
  .object({
    id: uuidSchema,
    slug: z.string(),
    version: planVersionDtoSchema,
  })
  .strict();
export type PublishedPlanDto = z.infer<typeof publishedPlanDtoSchema>;

export const publishedPlanListResponseSchema = z
  .object({
    plans: z.array(publishedPlanDtoSchema),
    notProvided: z.array(z.string()),
  })
  .strict();
export type PublishedPlanListResponse = z.infer<typeof publishedPlanListResponseSchema>;

/* -------------------------------- Checkout -------------------------------- */

export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);

export const checkoutRequestSchema = z
  .object({
    priceId: uuidSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();
export type CheckoutRequest = z.infer<typeof checkoutRequestSchema>;

export const checkoutResponseSchema = z
  .object({
    checkoutId: uuidSchema,
    status: z.enum(['created', 'failed']),
    hostedUrl: z.string().url().nullable(),
  })
  .strict();
export type CheckoutResponse = z.infer<typeof checkoutResponseSchema>;

/* ------------------------ Subscription and payment ------------------------ */

export const subscriptionDtoSchema = z
  .object({
    id: uuidSchema,
    tenantId: uuidSchema,
    priceId: uuidSchema,
    planVersionId: uuidSchema,
    status: subscriptionStatusSchema,
    cancelAtPeriodEnd: z.boolean(),
    currentPeriodStart: isoDateTimeSchema.nullable(),
    currentPeriodEnd: isoDateTimeSchema.nullable(),
    pastDueSince: isoDateTimeSchema.nullable(),
    createdAt: isoDateTimeSchema,
  })
  .strict();
export type SubscriptionDto = z.infer<typeof subscriptionDtoSchema>;

export const currentSubscriptionDtoSchema = subscriptionDtoSchema
  .extend({
    planName: z.string(),
    interval: billingIntervalSchema,
    currency: supportedCurrencySchema,
    amountMinor: priceAmountMinorSchema,
    entitlements: entitlementValuesSchema,
  })
  .strict();
export type CurrentSubscriptionDto = z.infer<typeof currentSubscriptionDtoSchema>;

export const cancelSubscriptionRequestSchema = z.object({}).strict();
export type CancelSubscriptionRequest = z.infer<typeof cancelSubscriptionRequestSchema>;

export const staffCancelSubscriptionRequestSchema = z
  .object({ reason: z.string().min(1).max(500) })
  .strict();
export type StaffCancelSubscriptionRequest = z.infer<typeof staffCancelSubscriptionRequestSchema>;

export const paymentDtoSchema = z
  .object({
    id: uuidSchema,
    subscriptionId: uuidSchema,
    amountMinor: amountMinorStringSchema,
    currency: z.string().regex(/^[A-Z]{3}$/),
    status: z.string().min(1).max(64),
    providerCreatedAt: isoDateTimeSchema,
    receiptUrl: z.string().url().nullable(),
    mismatch: z.boolean(),
  })
  .strict();
export type PaymentDto = z.infer<typeof paymentDtoSchema>;

/* ------------------------- Staff and provider views ------------------------ */

export const webhookEventDtoSchema = z
  .object({
    id: uuidSchema,
    provider: z.string().min(1).max(32),
    providerEventId: z.string().min(1).max(256),
    eventType: z.string().min(1).max(128),
    state: webhookEventStateSchema,
    signatureVerified: z.boolean(),
    failureReason: z.string().max(256).nullable(),
    receivedAt: isoDateTimeSchema,
    processedAt: isoDateTimeSchema.nullable(),
  })
  .strict();
export type WebhookEventDto = z.infer<typeof webhookEventDtoSchema>;

export const providerStatusDtoSchema = z
  .object({
    provider: z.string().min(1).max(32),
    status: z.enum(['configured', 'not_configured']),
    mode: z.enum(['test', 'live']).nullable(),
  })
  .strict();
export type ProviderStatusDto = z.infer<typeof providerStatusDtoSchema>;

/* ---------------------------- Entitlement decision --------------------------- */

export const ENTITLEMENT_DECISION_CODES = [
  'allowed',
  'enforcement_disabled',
  'no_subscription',
  'subscription_pending',
  'subscription_inactive',
  'past_due_grace_expired',
  'period_ended',
  'capability_not_in_plan',
  'limit_reached',
  'entitlement_unavailable',
] as const;
export const entitlementDecisionCodeSchema = z.enum(ENTITLEMENT_DECISION_CODES);
export type EntitlementDecisionCode = z.infer<typeof entitlementDecisionCodeSchema>;

export const entitlementDecisionSchema = z
  .object({
    allowed: z.boolean(),
    code: entitlementDecisionCodeSchema,
    capability: capabilitySchema,
    planVersionId: uuidSchema.nullable(),
    limit: z.number().int().min(0).nullable(),
    remaining: z.number().int().min(0).nullable(),
    validFrom: isoDateTimeSchema.nullable(),
    validUntil: isoDateTimeSchema.nullable(),
  })
  .strict();
export type EntitlementDecision = z.infer<typeof entitlementDecisionSchema>;

/* ------------------------- Staff plan administration ------------------------ */

/** A price as staff submit it. Amount is a decimal string of minor units (Requirement 2.1). */
export const planPriceInputSchema = z
  .object({
    interval: billingIntervalSchema,
    currency: supportedCurrencySchema,
    amountMinor: priceAmountMinorSchema,
  })
  .strict();
export type PlanPriceInput = z.infer<typeof planPriceInputSchema>;

export const createPlanRequestSchema = z
  .object({
    slug: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).nullish(),
    prices: z.array(planPriceInputSchema).max(8).default([]),
    entitlements: entitlementValuesSchema.default({}),
  })
  .strict();
export type CreatePlanRequest = z.infer<typeof createPlanRequestSchema>;

/** Draft edit. Omitted prices and entitlements are kept (merge semantics). */
export const updatePlanVersionRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).nullish(),
    prices: z.array(planPriceInputSchema).max(8).optional(),
    entitlements: entitlementValuesSchema.optional(),
  })
  .strict();
export type UpdatePlanVersionRequest = z.infer<typeof updatePlanVersionRequestSchema>;

/** Staff list of every plan with all versions. */
export const planListResponseSchema = z.object({ plans: z.array(planDtoSchema) }).strict();
export type PlanListResponse = z.infer<typeof planListResponseSchema>;

/** Staff and customer bodies that carry no fields. */
export const emptyBillingRequestSchema = z.object({}).strict();

/* ----------------- Subscription and payment list envelopes (Phase 8, 6.4) ----------------- */

/** Opaque pagination cursor. Callers pass back `nextCursor` unchanged. */
export const billingCursorSchema = z.string().min(1).max(256);

export const billingPageQuerySchema = z
  .object({
    cursor: billingCursorSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type BillingPageQuery = z.infer<typeof billingPageQuerySchema>;

/** Staff subscription list filters. */
export const adminSubscriptionQuerySchema = billingPageQuerySchema
  .extend({
    tenantId: uuidSchema.optional(),
    status: subscriptionStatusSchema.optional(),
  })
  .strict();
export type AdminSubscriptionQuery = z.infer<typeof adminSubscriptionQuerySchema>;

/** `GET /billing/subscription`: `subscription` is null when the tenant has none. */
export const currentSubscriptionEnvelopeSchema = z
  .object({ subscription: currentSubscriptionDtoSchema.nullable() })
  .strict();
export type CurrentSubscriptionEnvelope = z.infer<typeof currentSubscriptionEnvelopeSchema>;

export const paymentListResponseSchema = z
  .object({ items: z.array(paymentDtoSchema), nextCursor: billingCursorSchema.nullable() })
  .strict();
export type PaymentListResponse = z.infer<typeof paymentListResponseSchema>;

export const adminSubscriptionListResponseSchema = z
  .object({ items: z.array(subscriptionDtoSchema), nextCursor: billingCursorSchema.nullable() })
  .strict();
export type AdminSubscriptionListResponse = z.infer<typeof adminSubscriptionListResponseSchema>;

export const webhookEventListResponseSchema = z
  .object({ items: z.array(webhookEventDtoSchema), nextCursor: billingCursorSchema.nullable() })
  .strict();
export type WebhookEventListResponse = z.infer<typeof webhookEventListResponseSchema>;

/* ------------------------- Usage metering and quota ------------------------ */

export const LIMIT_STATES = [
  'not_configured',
  'within_limit',
  'near_limit',
  'limit_reached',
  'not_supported',
] as const;
export const limitStateSchema = z.enum(LIMIT_STATES);
export type LimitState = z.infer<typeof limitStateSchema>;

export const USAGE_RESOURCE_TYPES = [
  'ai_input_tokens',
  'ai_output_tokens',
  'ai_tokens_total',
  'workspaces',
  'workflow_execution',
  'worker_runtime_ms',
  'storage_bytes',
  'active_concurrency',
] as const;
export const usageResourceTypeSchema = z.enum(USAGE_RESOURCE_TYPES);
export type UsageResourceType = z.infer<typeof usageResourceTypeSchema>;

export const USAGE_UNITS = ['tokens', 'count', 'milliseconds', 'bytes'] as const;
export const usageUnitSchema = z.enum(USAGE_UNITS);
export type UsageUnit = z.infer<typeof usageUnitSchema>;

export const USAGE_ITEM_STATUSES = ['measured', 'unavailable'] as const;
export const usageItemStatusSchema = z.enum(USAGE_ITEM_STATUSES);
export type UsageItemStatus = z.infer<typeof usageItemStatusSchema>;

export const USAGE_UNAVAILABLE_REASONS = ['BLOCKED_SOURCE_NOT_AVAILABLE', 'SOURCE_ERROR'] as const;
export const usageUnavailableReasonSchema = z.enum(USAGE_UNAVAILABLE_REASONS);
export type UsageUnavailableReason = z.infer<typeof usageUnavailableReasonSchema>;

export const USAGE_PERIOD_SOURCES = ['subscription', 'calendar_month'] as const;
export const usagePeriodSourceSchema = z.enum(USAGE_PERIOD_SOURCES);
export type UsagePeriodSource = z.infer<typeof usagePeriodSourceSchema>;

/** Non-negative integer as a decimal string (never a float). */
const usageDecimalStringSchema = z.string().regex(/^(0|[1-9][0-9]{0,24})$/);

export const usageItemSchema = z
  .object({
    resourceType: usageResourceTypeSchema,
    unit: usageUnitSchema,
    status: usageItemStatusSchema,
    reason: usageUnavailableReasonSchema.optional(),
    quantity: usageDecimalStringSchema.nullable(),
    limit: usageDecimalStringSchema.nullable(),
    limitState: limitStateSchema,
  })
  .strict();
export type UsageItem = z.infer<typeof usageItemSchema>;

export const usagePeriodSchema = z
  .object({
    start: isoDateTimeSchema,
    end: isoDateTimeSchema,
    source: usagePeriodSourceSchema,
  })
  .strict();
export type UsagePeriod = z.infer<typeof usagePeriodSchema>;

export const usageSummarySchema = z
  .object({
    tenantId: uuidSchema,
    workspaceId: uuidSchema.nullable(),
    period: usagePeriodSchema,
    items: z.array(usageItemSchema).max(32),
  })
  .strict();
export type UsageSummary = z.infer<typeof usageSummarySchema>;

/** Customer query: the tenant comes from the route guard, never from the caller. */
export const usageSummaryQuerySchema = z.object({ workspaceId: uuidSchema.optional() }).strict();
export type UsageSummaryQuery = z.infer<typeof usageSummaryQuerySchema>;

/** Staff query: the target tenant is explicit; the window is optional ISO dates. */
export const adminUsageQuerySchema = z
  .object({
    tenantId: uuidSchema,
    workspaceId: uuidSchema.optional(),
    from: isoDateTimeSchema.optional(),
    to: isoDateTimeSchema.optional(),
  })
  .strict();
export type AdminUsageQuery = z.infer<typeof adminUsageQuerySchema>;
