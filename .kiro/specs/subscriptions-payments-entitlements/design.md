# Design Document

## Overview

Phase 8 adds plans, prices, one payment provider, checkout, webhook-driven subscriptions and a central entitlement resolver to the existing NestJS modular monolith. It reuses `AuthGuard`, `CsrfGuard`, `AUTHORIZATION_GUARDS`, `runScoped`, `AuditService`, `RateLimitService`, `ZodValidationPipe`, the checksummed migration runner and the zod contract package. It adds no queue, no scheduler and no second provider.

### Preflight audit (measured on the repository, not assumed)

| Capability                                                     | Label                        | Evidence                                                                                                                                                               |
| -------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication, sessions, CSRF                                 | VERIFIED_EXISTING            | `apps/api/src/auth/*`                                                                                                                                                  |
| Tenant context, RBAC evaluator, platform staff                 | VERIFIED_EXISTING            | `authorization/permissions.ts`, `contexts.ts`; roles `tenant_owner`, `tenant_admin`, `tenant_member`, `platform_super_admin`                                           |
| Billing-specific permissions                                   | IMPLEMENT_IN_PHASE_8         | Catalogue has no `*.billing.*` key                                                                                                                                     |
| Migrations and RLS pattern                                     | VERIFIED_EXISTING            | `migrations/0001`..`0012`, `app_current_tenant_id()`, `app_is_platform_staff()` (SECURITY DEFINER, 0005)                                                               |
| Audit                                                          | VERIFIED_EXISTING            | `AuditService.record(tx, event)`, sanitiser redacts credential-like keys                                                                                               |
| Plans, prices, subscriptions, payments, invoices, entitlements | IMPLEMENT_IN_PHASE_8         | No such table, route or code exists. Template `pricing` is display metadata only                                                                                       |
| Payment provider, SDK, env vars, webhook route                 | IMPLEMENT_IN_PHASE_8         | No `RAZORPAY_*`, `STRIPE_*` or provider dependency. Decision D3 in ADR-0004 is still pending                                                                           |
| Provider test credentials                                      | OWNER_BLOCKED_CREDENTIALS    | Not present in `.env` or `.env.example`                                                                                                                                |
| Secret manager                                                 | VERIFIED_EXISTING (env only) | Phase 7 uses `env:NAME` references and an AES-256-GCM envelope for MFA secrets. No vault exists                                                                        |
| Job queue                                                      | OUT_OF_SCOPE                 | None exists. Webhooks are processed synchronously                                                                                                                      |
| Phase 7 seam                                                   | VERIFIED_EXISTING            | `AiEntitlementPort.check({tenantId, workspaceId, capability: 'ai.chat'})` returns `{allowed:true, reason:'no_policy'}` and is injected into `AiPolicyResolver.resolve` |
| Phase 6 deployment gating                                      | OUT_OF_SCOPE                 | Template deployment is blocked by Phase 5 licensing; no entitlement is defined for it                                                                                  |
| Workflow execution entitlement                                 | OUT_OF_SCOPE                 | Phase 3 Gate E and Activepieces operations are blocked                                                                                                                 |
| `workspace.max_count` call site                                | VERIFIED_EXISTING            | `WorkspaceService.createWorkspace(context, {name})`                                                                                                                    |

### Key decisions

- **D-1 Provider: Razorpay Subscriptions.** The repository names no merchant. The brief selects Razorpay for an India-based merchant account. This is an assumption that the owner must confirm before sandbox work (see Open owner decision). The adapter is isolated so a different provider replaces one folder.
- **D-2 No SDK.** The adapter is about 150 lines over Node `fetch` with Basic auth against `https://api.razorpay.com/v1`, an `AbortSignal` timeout, and `crypto.createHmac` plus `timingSafeEqual` for webhooks. This avoids a new runtime dependency and an SDK version that could drift from the documented REST contract. The REST API version is `v1`, pinned in one constant.
- **D-3 Provider plan per price.** Razorpay requires a provider plan (`plan_id`) before a subscription. The provider plan is created lazily at first checkout for a price and stored in an insert-only mapping table, so `plan_prices` stay immutable.
- **D-4 Synchronous webhook processing.** A webhook is verified, stored, applied and acknowledged in one request. A failure returns 5xx so the provider retries.
- **D-5 Enforcement flag.** `BILLING_ENFORCEMENT=off|on`, default `off`. With `off`, existing Phase 4 and Phase 7 behaviour is unchanged and tests keep passing. With `on`, a Tenant without a qualifying Subscription is denied. Rollout order: publish a plan, subscribe pilot tenants, then switch on. A free default plan is out of scope.
- **D-6 Access rule.** One pure function decides access from status, flags, period end, `past_due_since`, `now` and grace days. Defined in Property 16.
- **D-7 Pay-later changes.** No plan change or proration operation exists. Cancel at period end, then buy again.
- **D-8 Receipt URLs.** Razorpay's `subscription.charged` payload carries payment and subscription entities, not an invoice document. `receipt_url` is stored only when an invoice entity with a `short_url` is present. No invoice fetch method is built.

### Open owner decisions (do not block implementation)

1. Confirm Razorpay is the merchant account (otherwise swap the provider folder).
2. Supply test key id, key secret, webhook secret, and a public HTTPS webhook URL. Until then sandbox cases are `OWNER_BLOCKED_CREDENTIALS`.
3. Decide GST/tax settings in the Razorpay dashboard. The platform stores no tax calculation.
4. Set `BILLING_ENFORCEMENT=on` only after at least one plan is published and pilot tenants are subscribed.

### Provider facts verified from official documentation

Sources: [Razorpay webhook validation](https://razorpay.com/docs/webhooks/validate-test/) and [Cancel a Subscription](https://razorpay.com/docs/api/payments/subscriptions/cancel-subscription/). Content was rephrased for compliance with licensing restrictions.

- The signature header is `X-Razorpay-Signature`, a hex HMAC-SHA256 of the raw body keyed by the webhook secret. The secret is separate from the API key secret. The body must not be parsed or re-serialised before verification.
- `X-Razorpay-Event-Id` is unique per event and is the documented duplicate detector.
- Delivery order is not guaranteed.
- Cancel is `POST /v1/subscriptions/:id/cancel` with `cancel_at_cycle_end` boolean. A cancelled subscription cannot be reactivated. Cycle-end cancel is refused before the first billing cycle starts, and while another operation is in progress.
- Subscription statuses used here: `created`, `authenticated`, `active`, `pending`, `halted`, `cancelled`, `completed`, `expired`. Events used: `subscription.authenticated`, `.activated`, `.charged`, `.pending`, `.halted`, `.cancelled`, `.completed`. The exact list and the `total_count` ceiling must be re-checked against the live docs in task 1 before code is merged.

## Architecture

```mermaid
flowchart LR
  subgraph Web[apps/web]
    CUI[/billing/*/]
    AUI[/admin/billing/*/]
  end
  subgraph API[apps/api]
    CAT[billing/catalog]
    CHK[billing/checkout]
    PRV[billing/provider Razorpay]
    WH[billing/webhooks]
    SUB[subscriptions]
    ENT[entitlements]
    AI[ai: AiEntitlementPort + AiPolicyResolver]
    WS[tenancy: WorkspaceService]
  end
  DB[(PostgreSQL FORCE RLS)]
  RZP[Razorpay]
  CUI --> CHK
  CUI --> SUB
  AUI --> CAT
  AUI --> SUB
  CHK --> CAT
  CHK --> PRV --> RZP
  RZP -- signed webhook --> WH --> SUB
  SUB --> DB
  CAT --> DB
  CHK --> DB
  ENT --> DB
  AI --> ENT
  WS --> ENT
```

Dependency direction: `ai` and `tenancy` depend on `entitlements`; `entitlements` depends on `database` only. `billing/*` and `subscriptions` never import `ai`. `AiModule` does not import `BillingModule`. This prevents the circular import and keeps AI start-up independent of provider configuration (Requirement 11.16).

### Folder layout (repository convention)

```
apps/api/src/billing/billing.module.ts
apps/api/src/billing/catalog/        plan catalogue, validators, admin + customer controllers
apps/api/src/billing/provider/       razorpay.provider.ts, payment-provider.ts (interface), provider.errors.ts
apps/api/src/billing/checkout/       checkout.service.ts, checkout.controller.ts
apps/api/src/billing/webhooks/       webhook.controller.ts, webhook.service.ts, signature.ts
apps/api/src/subscriptions/          subscription.service.ts, subscription-machine.ts, billing-read.service.ts, controllers
apps/api/src/entitlements/           entitlement.resolver.ts, access-decision.ts, entitlements.module.ts
apps/api/migrations/0013_billing_catalogue.sql
apps/api/migrations/0014_billing_subscriptions_and_webhooks.sql
packages/contracts/src/billing.ts    (re-exported from index.ts)
apps/web/app/billing/**  apps/web/app/admin/billing/**  apps/web/lib/billing.ts
apps/api/test/unit/billing-*.test.ts  apps/api/test/integration/billing-*.test.ts  apps/web/test/**
```

The original brief names `modules/` and `features/` folders and `tests/phase-8`. The repository has no such folders, so the existing conventions win.

### Request flows

**Checkout.** `POST /api/v1/billing/checkout` (`AuthGuard`, `CsrfGuard`, tenant guards, `tenant.billing.manage`) → `CheckoutService.start(tenantId, actorUserId, priceId, idempotencyKey)`:

1. In a scoped transaction, insert `billing_checkout_attempts(tenant_id, idempotency_key)`. On unique violation `(tenant_id, idempotency_key)` return the stored attempt.
2. Re-read the Plan_Price joined to a published, non-archived Plan_Version. Reject otherwise.
3. Reject if a `pending|active|past_due` Subscription exists.
4. Commit the attempt as `creating`. Call `provider.ensureProviderPlan(price)` then `provider.createCheckout(...)` outside the transaction. The provider receives `notes.checkout_id`.
5. In a second transaction store `provider_subscription_id`, `hosted_url`, insert the Subscription as `pending`, mark the attempt `created`. On provider failure mark the attempt `failed` and return a sanitized error. A retry with the same key finds `failed` and re-runs steps 2 to 5.

A crash between the provider call and step 5 leaves an orphan provider subscription that nobody paid (status `created`). It carries `notes.checkout_id` and is never mapped, so a later webhook for it is quarantined. Accepted risk, recorded in the handoff.

**Webhook.** `POST /api/v1/billing/webhooks/razorpay`, no `AuthGuard`, no CSRF, no CORS dependence.

```mermaid
sequenceDiagram
  participant R as Razorpay
  participant W as WebhookController
  participant S as signature.ts
  participant D as DB functions
  participant U as SubscriptionService
  R->>W: POST raw body + X-Razorpay-Signature + X-Razorpay-Event-Id
  W->>S: verify(rawBuffer, header, secret)
  alt invalid
    S-->>W: false
    W-->>R: 400 (rate-limit per source address)
  else valid
    W->>D: billing_record_webhook_event(event_id, type, sha256(body))
    alt state = processed
      W-->>R: 200
    else received or failed
      W->>U: applyVerifiedProviderEvent(parsed)
      U->>D: billing_resolve_provider_subscription(provider_sub_id)
      U->>U: scoped tx: reduce, upsert payment, set event processed
      W-->>R: 200
    end
  end
```

**Bootstrap change.** `express.json` is registered before routing, so the webhook path needs `express.raw({ type: () => true, limit: 262144 })` mounted on `${API_V1_PREFIX}/billing/webhooks/razorpay` before `express.json`. Body-parser marks a request as parsed, so the JSON parser then skips it. The existing `createBodyParserErrorHandler` maps the 413. This is the only change to `bootstrap.ts`.

### Database function path (Requirement 7.14)

The webhook has no user and no tenant until the event is mapped. Two `SECURITY DEFINER` functions with `set search_path = pg_catalog, public`, `revoke all from public`, `grant execute to saas_app`, follow the `app_is_platform_staff` precedent:

- `billing_record_webhook_event(provider text, event_id text, event_type text, body_sha256 text, event_created_at timestamptz) returns table(id uuid, state text, is_new boolean)`. Inserts on conflict do nothing and returns the existing row.
- `billing_resolve_provider_subscription(provider_subscription_id text) returns table(subscription_id uuid, tenant_id uuid, checkout_attempt_id uuid)`.

After resolving the Tenant, the service calls `runScoped(database, { userId: '', tenantId }, ...)` so ordinary tenant RLS applies to the Subscription and Payment_Record writes. No `BYPASSRLS`, no policy keyed to a setting that any code can flip. `billing_webhook_events` has FORCE RLS, a staff-only select policy, and no insert policy for the runtime role, so the function is the only writer. A function marks the event `processed`, `failed` or `quarantined` through `billing_finish_webhook_event(id, state, reason)`, also `SECURITY DEFINER`, which only permits forward transitions.

A trigger on `billing_subscriptions` enforces two invariants independent of application code: a row never leaves `canceled` or `expired`, and `status` may become `active` only when `current_setting('app.billing_event_id', true)` is non-empty. `SubscriptionService.applyVerifiedProviderEvent` sets that value transaction-locally. This is defence in depth against a coding mistake, not a security boundary against a hostile insider.

## Components and Interfaces

### Shared contracts (frozen by Agent 0 before parallel work)

Declared in `packages/contracts/src/billing.ts` with zod schemas, exported from `index.ts`.

```ts
type BillingInterval = 'monthly' | 'annual';
type SupportedCurrency = 'INR' | 'USD'; // allow-list constant, extend by code change
type Capability = 'workspace.max_count' | 'ai.enabled' | 'ai.allowed_models' | 'ai.rpm_limit';
type SubscriptionStatus = 'pending' | 'active' | 'past_due' | 'canceled' | 'expired';
type WebhookEventState = 'received' | 'processed' | 'quarantined' | 'failed';

interface EntitlementValues {
  // validated by entitlementValuesSchema
  'workspace.max_count'?: number; // integer >= 0
  'ai.enabled'?: boolean;
  'ai.allowed_models'?: string[]; // /^[a-z][a-z0-9-]{1,63}$/
  'ai.rpm_limit'?: number; // integer 1..10000
}

interface PlanPriceDto {
  id: string;
  planVersionId: string;
  interval: BillingInterval;
  currency: SupportedCurrency;
  amountMinor: string; /* decimal string, never a float */
}

interface EntitlementDecision {
  allowed: boolean;
  code:
    | 'allowed'
    | 'enforcement_disabled'
    | 'no_subscription'
    | 'subscription_pending'
    | 'subscription_inactive'
    | 'past_due_grace_expired'
    | 'period_ended'
    | 'capability_not_in_plan'
    | 'limit_reached'
    | 'entitlement_unavailable';
  capability: Capability;
  planVersionId: string | null;
  limit: number | null;
  remaining: number | null;
  validFrom: string | null;
  validUntil: string | null;
}
```

Money is exposed as a decimal string in JSON because a PostgreSQL `bigint` can exceed `Number.MAX_SAFE_INTEGER` in principle. Internally the API uses `bigint` or string, never `number`, for amounts.

### Service contracts

```ts
interface PlanCatalog {
  getPublishedPrice(priceId: string, tx: Transaction): Promise<PublishedPrice | null>;
  listPublished(tx: Transaction): Promise<PublishedPlanDto[]>;
  createDraft / updateDraft / publish / archive / preview   // staff only
}
interface CheckoutService {
  start(tenantId: string, actorUserId: string, priceId: string, idempotencyKey: string):
    Promise<{ checkoutId: string; status: 'created' | 'failed'; hostedUrl: string | null }>;
}
interface PaymentProvider {
  readonly status: 'configured' | 'not_configured';
  ensureProviderPlan(price: PublishedPrice): Promise<{ providerPlanId: string }>;
  createCheckout(input: { providerPlanId: string; checkoutId: string; interval: BillingInterval }):
    Promise<{ providerSubscriptionId: string; hostedUrl: string }>;
  fetchSubscription(providerSubscriptionId: string): Promise<ProviderSubscriptionSnapshot>;
  cancelSubscription(providerSubscriptionId: string, atCycleEnd: boolean): Promise<ProviderSubscriptionSnapshot>;
  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): { eventId: string };   // throws on failure
  mapWebhookEvent(rawBody: Buffer): MappedProviderEvent;                               // pure, after verify
}
interface MappedProviderEvent {
  eventId: string; type: string; createdAtEpochS: number;
  providerSubscriptionId: string | null; notesCheckoutId: string | null;
  providerStatus: string | null; currentStartEpochS: number | null; currentEndEpochS: number | null;
  payment: { id: string; invoiceId: string | null; amountMinor: string; currency: string;
             status: string; createdAtEpochS: number; receiptUrl: string | null } | null;
}
interface SubscriptionService {
  applyVerifiedProviderEvent(event: MappedProviderEvent, webhookEventId: string): Promise<'processed' | 'quarantined'>;
  requestCancellation(context: TenantContext, subscriptionId: string): Promise<SubscriptionDto>;
  staffCancel(context: PlatformContext, subscriptionId: string, reason: string): Promise<SubscriptionDto>;
  reconcile(subscriptionId: string): Promise<SubscriptionDto>;
}
interface BillingReadService {
  getCurrentSubscription(tenantId: string, userId: string): Promise<CurrentSubscriptionDto | null>;
  listPayments(tenantId: string, userId: string, page: PageQuery): Promise<Page<PaymentDto>>;
}
interface EntitlementResolver {
  resolve(tenantId: string, capability: Capability, now?: Date): Promise<EntitlementDecision>;
  assertAllowed(tenantId: string, capability: Capability, context?: Record<string, unknown>): Promise<EntitlementDecision>;
}
```

### HTTP routes (all under `/api/v1`)

| Route                                                                                                                              | Guard                           | Permission                                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------- |
| `GET /billing/plans`                                                                                                               | tenant                          | `tenant.billing.read`                        |
| `POST /billing/checkout`                                                                                                           | tenant + CSRF                   | `tenant.billing.manage`                      |
| `GET /billing/subscription`                                                                                                        | tenant                          | `tenant.billing.read`                        |
| `POST /billing/subscription/cancel`                                                                                                | tenant + CSRF                   | `tenant.billing.manage`                      |
| `GET /billing/payments`                                                                                                            | tenant                          | `tenant.billing.read`                        |
| `POST /billing/webhooks/razorpay`                                                                                                  | none (signature)                | n/a                                          |
| `GET/POST /admin/billing/plans`, `PUT /admin/billing/plans/:id/versions/:vid`, `POST …/publish`, `POST …/archive`, `GET …/preview` | platform staff + CSRF on writes | `platform.billing.plans.read/manage/publish` |
| `GET /admin/billing/subscriptions`, `GET /admin/billing/webhook-events`, `GET /admin/billing/provider-status`                      | platform staff                  | `platform.billing.subscriptions.read`        |
| `POST /admin/billing/subscriptions/:id/cancel`                                                                                     | platform staff + CSRF           | `platform.billing.subscriptions.manage`      |

Tenant routes use the same tenant selection mechanism as the existing tenancy and AI runtime routes (`x-tenant-id` verified against membership). `POST` bodies are `.strict()` zod schemas: a `tenantId`, `amount` or `currency` field is a 400.

### Entitlement integration points

- **WorkspaceService.createWorkspace** gains one call: `await this.entitlements.assertWorkspaceCapacity(tenantId)`, a thin method on the resolver that counts non-archived workspaces and compares with `workspace.max_count`. When the flag is `off` it returns immediately.
- **AiEntitlementPort** keeps its class and DI token. A subclass `SubscriptionAiEntitlementPort extends AiEntitlementPort` is registered with `{ provide: AiEntitlementPort, useClass: ... }` inside `AiModule`. It delegates to `EntitlementResolver` when the flag is `on` and otherwise calls `super.check`. `AiEntitlementDecision` gains two optional fields, `allowedModels` and `rpmLimit`. `AiPolicyResolver.resolve` reads them: it refuses a requested alias outside `allowedModels` and uses `min(policy.requests_per_minute, rpmLimit)`. The `reason` union gains `'plan_included'` use (already present) and the denial reasons map to `entitlement_<code>`.
- Existing Phase 7 tests that substitute a denying port keep working because the token and signature are unchanged.

### Entitlement resolution algorithm

1. If the flag is `off` and no Subscription exists: allowed, code `enforcement_disabled`, `limit: null`.
2. Read the Tenant's newest non-terminal Subscription (else newest overall) with its Plan_Version entitlement rows in one scoped query.
3. Evaluate `accessDecision` (Property 16). If denied, return its code.
4. Look up the Capability in the version's entitlements. Missing → `capability_not_in_plan`.
5. Return the limit. `ai.enabled=false` denies with `capability_not_in_plan`.
6. With flag `off`, step 3 and 4 results are reported but `allowed` is forced to `true` and `code` to `enforcement_disabled`.
7. Any database error → `entitlement_unavailable`, `allowed: false`. Callers with flag `off` do not call the resolver.

## Data Models

Money columns are `bigint`. All tables use `FORCE ROW LEVEL SECURITY`. Names use the `billing_` prefix except where noted. Delete policies do not exist on any billing table.

| Table                       | Scope  | Key columns and constraints                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing_plans`             | global | `id`, `slug unique` (`^[a-z][a-z0-9-]{2,63}$`), `status in (draft, active, archived)`, `created_by_user_id`, timestamps                                                                                                                                                                                                                                                                 |
| `billing_plan_versions`     | global | `id`, `plan_id`, `version int`, `name`, `description`, `status in (draft, published, superseded)`, `published_at`, `unique (plan_id, version)`, one draft per plan (partial unique index), check `(status='published') = (published_at is not null)`                                                                                                                                    |
| `billing_plan_prices`       | global | `id`, `plan_version_id`, `interval in (monthly, annual)`, `currency char(3)` check `^[A-Z]{3}$` and allow-list, `amount_minor bigint` check `> 0 and <= 100000000000`, `unique (plan_version_id, interval, currency)`                                                                                                                                                                   |
| `billing_plan_entitlements` | global | `plan_version_id`, `capability` check in the four keys, `value_json jsonb`, `primary key (plan_version_id, capability)`                                                                                                                                                                                                                                                                 |
| `billing_provider_plans`    | global | `price_id primary key`, `provider text`, `provider_plan_id text unique`, insert-only                                                                                                                                                                                                                                                                                                    |
| `billing_customers`         | tenant | `tenant_id unique`, `provider`, `provider_customer_id` nullable. Razorpay creates the customer during hosted checkout, so the row is created only if the provider returns a customer id                                                                                                                                                                                                 |
| `billing_checkout_attempts` | tenant | `id`, `tenant_id`, `idempotency_key` (`^[A-Za-z0-9._:-]{8,128}$`), `price_id`, `actor_user_id`, `state in (creating, created, failed)`, `provider_subscription_id`, `hosted_url`, `failure_code`, `unique (tenant_id, idempotency_key)`                                                                                                                                                 |
| `billing_subscriptions`     | tenant | `id`, `tenant_id`, `price_id`, `plan_version_id`, `checkout_attempt_id unique`, `provider_subscription_id unique`, `status`, `cancel_at_period_end bool`, `current_period_start/end timestamptz`, `past_due_since`, `last_event_at`, `cancel_requested_at`, `cancel_requested_by`, `cancel_reason`, partial unique index on `tenant_id` where status in (`pending`,`active`,`past_due`) |
| `billing_payments`          | tenant | `id`, `tenant_id`, `subscription_id`, `provider_payment_id unique`, `provider_invoice_id`, `amount_minor bigint`, `currency`, `status`, `provider_created_at`, `receipt_url`, `mismatch bool`, `safe_metadata jsonb`                                                                                                                                                                    |
| `billing_webhook_events`    | global | `id`, `provider`, `provider_event_id`, `event_type`, `body_sha256`, `signature_verified bool default true`, `state`, `failure_reason`, `received_at`, `processed_at`, `unique (provider, provider_event_id)`. No body column                                                                                                                                                            |

RLS: global catalogue tables allow `select` to the request path only for published, non-archived rows (as in 0010/0011) and everything to `app_is_platform_staff()`. Insert and update on draft rows are staff-only. A published version, price or entitlement has no update or delete policy for any role (matches Requirement 1.8 and the Phase 6 `TPL-12` approach). Tenant tables allow `select` where `tenant_id = app_current_tenant_id()` or staff. Tenant `insert` and `update` policies are scoped to `tenant_id = app_current_tenant_id()`; legitimate transitions are enforced by service code and the subscription trigger.

Migration 0013 seeds the seven permissions into `permissions` and `role_permissions`. Migration 0014 holds the tenant tables, the webhook table, the functions and the trigger. Agent 1 owns both files. The TypeScript catalogue in `permissions.ts` is updated in the same change so the existing drift test stays green.

### Permission grants

| Role                           | Grants                                                               |
| ------------------------------ | -------------------------------------------------------------------- |
| `tenant_owner`, `tenant_admin` | `tenant.billing.read`, `tenant.billing.manage`                       |
| `platform_super_admin`         | all five `platform.billing.*`                                        |
| `platform_support_readonly`    | `platform.billing.plans.read`, `platform.billing.subscriptions.read` |
| `platform_operations`          | `platform.billing.subscriptions.read`                                |

### Configuration (`parse-env.ts`, new `billing` block)

| Variable                                                            | Rule                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | all three or none. Secret minimum 16 characters. Names appear in errors, never values |
| `BILLING_ENFORCEMENT`                                               | `off` (default) or `on`                                                               |
| `BILLING_PAST_DUE_GRACE_DAYS`                                       | integer 0..30, default 3                                                              |
| `BILLING_PROVIDER_TIMEOUT_MS`                                       | integer 1000..30000, default 10000                                                    |
| `BILLING_WEBHOOK_MAX_BYTES`                                         | fixed 262144, not configurable                                                        |
| `BILLING_RETURN_URL`                                                | optional absolute URL for the hosted checkout callback, validated like other URLs     |

`.env.example` and `docs/development/environment-variables.md` gain these names with empty values. No value is committed.

## Error Handling

| Condition                                                      | Result                                                                                       | State change            |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------- |
| Missing, malformed or wrong signature                          | 400 `WEBHOOK_SIGNATURE_INVALID`; counts toward the invalid-source rate limit                 | none                    |
| Body over 262144 bytes                                         | 413                                                                                          | none                    |
| Missing `X-Razorpay-Event-Id`                                  | 400                                                                                          | none                    |
| Verified body not JSON or missing mapping fields               | 400; event stored `quarantined` when the id header exists                                    | event row only          |
| Unknown provider subscription, or `notes.checkout_id` mismatch | 200; event `quarantined`                                                                     | event row only          |
| Unhandled event type                                           | 200; event `processed`                                                                       | none                    |
| Processing throws                                              | 500; event `failed`                                                                          | transaction rolled back |
| Provider timeout or 5xx on checkout                            | 502 `BILLING_PROVIDER_UNAVAILABLE`; attempt `failed`; same key retryable                     | attempt row only        |
| Provider 401                                                   | 502 `BILLING_PROVIDER_UNAVAILABLE` with no detail; logged as `provider_credentials_rejected` | attempt `failed`        |
| Provider status `not_configured`                               | 503 `BILLING_NOT_CONFIGURED` on checkout and cancel                                          | none                    |
| Published row mutation                                         | 409 `PLAN_VERSION_IMMUTABLE`                                                                 | none                    |
| Checkout for archived or unpublished price                     | 409 `PRICE_NOT_PURCHASABLE`                                                                  | none                    |
| Live subscription exists                                       | 409 `SUBSCRIPTION_EXISTS`                                                                    | none                    |
| Missing tenant billing permission                              | 403 `FORBIDDEN` plus `denied` audit                                                          | none                    |
| Other tenant's record                                          | 404                                                                                          | none                    |
| Resolver cannot read state                                     | decision `entitlement_unavailable`, caller refuses                                           | none                    |

All error messages come from fixed strings. Provider errors are mapped to a closed set of codes and the raw body is never copied into a message or log. The existing `AllExceptionsFilter` envelope is used.

## Testing Strategy

The repository's suites are the home for tests: `apps/api/test/unit` and `apps/api/test/integration` (vitest), `apps/web/test`, and root `tests/repo`. The brief's `tests/phase-8` folder does not exist in this repository and is not created.

- **Property-based tests (fast-check, at least 100 runs each).** `fast-check` is not currently a dependency. Agent 0 adds it as one `devDependency` to `apps/api` and `apps/web` as a coordinated manifest change. The pure units under test are `signature.ts`, `subscription-machine.ts`, `access-decision.ts`, price and entitlement validators, `mapWebhookEvent`, the metadata allow-list filter and the min-RPM helper. DB-backed properties (immutability, idempotence) use a bounded `numRuns` of 25 to 50 with the real database.
- **Example and integration tests.** About 32 cases using the matrix from the brief (plan catalogue 5, checkout 6, webhook 8, subscription and entitlements 7, resilience 6). Integration tests run the real Nest app and real PostgreSQL as the Phase 6 and 7 suites do.
- **Fixture versus sandbox.** Webhook tests sign bodies with a test secret using the same HMAC code path. The provider is replaced by a local HTTP stand-in on `127.0.0.1` for adapter tests, as Phase 7 did for the gateway. These are labelled fixture tests and do not count as provider proof. Sandbox cases stay `OWNER_BLOCKED_CREDENTIALS` until credentials exist.
- **Regression.** `apps/api` unit and integration suites, `apps/web` suite, `pnpm test:repo`, `pnpm lint`, `tsc --noEmit` for api and web, and migration status. The permission drift test and the OpenAPI path test (`http-hardening`) will need their expectations extended for the new routes. These are legitimate fact changes, not weakened assertions.
- **Security tests.** Price tampering, tenant spoofing in body, cross-tenant reads, replay, tampered body, oversized body, log scan for secrets, and a check that the runtime role is neither superuser nor `BYPASSRLS`.
- **UI.** Component tests with mocked API responses (`apps/web` vitest). No property tests for rendering.

### Parallel ownership (Agents 0 to 8, repository paths)

| Agent | Owns                                                                                                                                                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | `packages/contracts/src/billing.ts`, `app.module.ts`, `bootstrap.ts`, `parse-env.ts`, `.env.example`, package manifests, `permissions.ts`, final wiring |
| 1     | `apps/api/src/billing/catalog/**`, migrations 0013 and 0014                                                                                             |
| 2     | `apps/api/src/billing/provider/**`                                                                                                                      |
| 3     | `apps/api/src/billing/checkout/**`                                                                                                                      |
| 4     | `apps/api/src/billing/webhooks/**`                                                                                                                      |
| 5     | `apps/api/src/subscriptions/**`, `apps/api/src/entitlements/**`, the two small call-site edits in `ai/` and `tenancy/`                                  |
| 6     | `apps/web/app/billing/**`, `apps/web/app/admin/billing/**`, `apps/web/lib/billing.ts`, `apps/web/components/billing/**`                                 |
| 7     | `apps/api/test/**/billing-*`, `apps/web/test/billing-*`                                                                                                 |
| 8     | `apps/api/test/**/billing-security-*`, security findings in `docs/security/`                                                                            |

## Correctness Properties

A property is a statement that must hold for all valid inputs. Each maps to one fast-check test of at least 100 iterations (DB-backed properties 25 to 50).

### Property 1: Published rows are immutable

_For any_ published Plan_Version and _for any_ update or delete request against it, its prices, or its entitlements, the request is rejected and the stored values are byte-for-byte unchanged.

**Validates: Requirements 1.4, 1.8**

### Property 2: Preview equals customer summary

_For any_ Plan_Version, the staff preview projection equals the customer-visible summary projection of the same version.

**Validates: Requirements 1.9**

### Property 3: Price validation

_For any_ candidate amount, currency and interval, the price validator accepts the candidate if and only if the amount is an integer within 1 to 100000000000, the currency is in the allow-list, and the interval is `monthly` or `annual`.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5**

### Property 4: Entitlement definition validation

_For any_ map of capability keys to values, the validator accepts the map if and only if every key is one of the four supported capabilities and every value matches that capability's type and range.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 5: Tenant roles never satisfy platform billing permissions

_For any_ tenant role, workspace role and _for any_ `platform.billing.*` permission, `evaluatePermission` denies the request, and _for any_ platform role the result is allowed if and only if the role's grants contain that permission.

**Validates: Requirements 4.2, 4.8**

### Property 6: Checkout uses only stored price data

_For any_ checkout request body with arbitrary extra amount, currency, plan version or tenant fields, the request sent to the provider contains the amount, currency and interval of the stored Plan_Price and the tenant derived from membership.

**Validates: Requirements 4.5, 5.2, 5.3**

### Property 7: Checkout idempotency

_For any_ Tenant, price and idempotency key, and _for any_ number of repeated requests of at least one, the provider create-subscription call count is at most one and all responses carry the same checkout identifier.

**Validates: Requirements 5.6**

### Property 8: Provider errors are sanitised

_For any_ provider failure body or header content, including content that contains the key id, key secret or webhook secret, the typed error message and its serialisation contain none of those values and none of the raw body.

**Validates: Requirements 6.3, 6.7**

### Property 9: Webhook signature round trip and tamper detection

_For any_ body and secret, verification of the HMAC computed over that exact body succeeds, and _for any_ single-byte mutation of the body, a different secret, or any malformed or truncated signature, verification fails and no data is changed.

**Validates: Requirements 7.2, 7.3**

### Property 10: Webhook delivery is idempotent

_For any_ sequence of valid events and _for any_ repeated delivery of any events within it, the resulting Subscription and Payment_Record state equals the state after delivering each distinct event identifier exactly once.

**Validates: Requirements 7.8, 7.9, 8.11**

### Property 11: Subscription state machine

_For any_ starting state and mapped provider event, the reducer produces the status specified by Requirement 8, leaves `past_due_since` unchanged when already set while `past_due`, clears it on `active`, and _for any_ sequence of events a Subscription that reached `canceled` or `expired` never changes status again.

**Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5, 8.8**

### Property 12: Event reordering converges and periods only move forward

_For any_ set of events with distinct creation times and at most one terminal event (cancelled or completed), and _for any_ delivery order, the final status equals the status obtained by delivering them in creation-time order, and _for any_ sequence the stored period end is non-decreasing.

**Validates: Requirements 8.9, 9.5**

### Property 13: One payment record per provider payment

_For any_ sequence of charge events in which a provider payment identifier appears multiple times, exactly one Payment_Record exists for each distinct identifier.

**Validates: Requirements 10.1**

### Property 14: Amount mismatch detection

_For any_ payment amount and currency and stored price, the `mismatch` flag is true if and only if the amount or currency differs from the stored price.

**Validates: Requirements 10.3**

### Property 15: Stored metadata is allow-listed

_For any_ provider payload, the metadata stored on a Payment_Record contains only keys from the allow-list and contains no value from a card or bank field.

**Validates: Requirements 10.4**

### Property 16: Access decision

_For any_ status, `cancel_at_period_end`, period end, `past_due_since`, current time and grace days, `accessDecision` allows access if and only if: status is `active`, cancel flag false and now is not after period end plus grace; or status is `active`, cancel flag true and now is before period end; or status is `past_due` and now is before `past_due_since` plus grace. Status `pending`, `canceled` and `expired` always deny.

**Validates: Requirements 11.2, 11.3, 11.4, 11.5**

### Property 17: AI rate limit never rises

_For any_ workspace policy limit and entitlement limit, the effective requests-per-minute equals the smaller of the two and never exceeds either.

**Validates: Requirements 11.13**

### Coverage of acceptance criteria not covered by a property

Example, edge-case or integration tests cover the remainder: 1.1 to 1.3, 1.5 to 1.7, 2.6 (repository grep check), 2.7, 3.4, 3.5, 4.1, 4.3, 4.4, 4.6, 4.7, 4.9, 5.1, 5.4, 5.5, 5.7 to 5.11, 6.1, 6.4 to 6.6, 6.8 to 6.10, 7.1, 7.4 to 7.7, 7.10 to 7.14, 8.6, 8.7, 8.10, 8.12, 8.13, 9.1 to 9.4, 9.6, 9.7, 10.2, 10.5, 11.1, 11.6 to 11.12, 11.14 to 11.16, all of Requirements 12 to 14. Criterion 6.2 is a type-level constraint checked by compilation.
