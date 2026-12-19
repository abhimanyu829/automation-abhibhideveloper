# Requirements Document

## Introduction

Phase 8 adds the commercial layer to the existing multi-tenant automation SaaS control plane (NestJS 12 API in `apps/api`, Next.js 16 web app in `apps/web`, shared zod contracts in `packages/contracts`, PostgreSQL with FORCE row-level security, checksummed SQL migrations). The repository today contains identity, tenancy, RBAC, audit, the Activepieces adapter boundary, the template marketplace (Phase 6) and the AI control plane (Phase 7). It contains no plan, price, subscription, payment, invoice or entitlement code, no payment provider SDK or credentials, and no job queue. Phase 7 left one seam for this phase: `AiEntitlementPort`, which currently answers `{ allowed: true, reason: 'no_policy' }`.

This feature delivers:

- A platform-staff-managed catalogue of immutable, versioned plans and prices.
- One payment provider integration (Razorpay Subscriptions and Webhooks, see Decision D-1 in the design), using provider-hosted checkout only.
- Authenticated checkout for a tenant billing administrator.
- Cryptographically verified, idempotent webhook processing as the only source of payment and subscription state.
- A subscription lifecycle with cancellation at period end.
- A central server-side entitlement resolver that backend actions call before acting.
- Small customer and administrator billing screens that read only from authenticated APIs.

Out of scope: a second provider, card collection, coupons, tax engines, usage metering and overages (Phase 10), wallets or credits, FX conversion, revenue analytics, automated refunds or disputes, dashboard redesign (Phase 9), and any claim that a plan enables Activepieces capabilities that are licence- or infrastructure-blocked. Phase 4's NOT COMPLETE status is not changed by this phase.

Where this document says a repository convention applies, the convention is the one present in the repository (flat `apps/api/src/<module>/` folders, `apps/api/migrations/NNNN_*.sql`, `apps/api/test/{unit,integration}`, `apps/web/app/**`), not the `modules/` and `features/` paths used in the original brief.

## Glossary

- **Billing_System**: The set of API modules, database objects and web routes introduced by this phase.
- **Plan_Catalog**: The API module that stores plans, plan versions, plan prices and plan entitlements and serves them to staff and customers.
- **Plan**: A stable commercial product identity with a draft, active or archived state.
- **Plan_Version**: An immutable snapshot of a Plan's configuration once published.
- **Plan_Price**: An immutable amount in integer minor units with an ISO 4217 currency code and a billing interval (monthly or annual), attached to one Plan_Version.
- **Minor_Units**: The smallest currency unit as an integer (for example paise or cents).
- **Entitlement_Definition**: A typed capability key with a boolean, integer or string-list value stored against a Plan_Version.
- **Entitlement_Resolver**: The server-side service that answers whether a Tenant may use a capability and with what limit.
- **Capability**: A named platform operation that the Entitlement_Resolver can allow or deny. The supported set is `workspace.max_count`, `ai.enabled`, `ai.allowed_models` and `ai.rpm_limit`.
- **Enforcement_Flag**: The configuration value `BILLING_ENFORCEMENT` (`on` or `off`) that decides whether denials from the Entitlement_Resolver are applied by callers.
- **Tenant**: A customer organisation as defined by the existing tenancy module.
- **Billing_Administrator**: A user whose tenant role holds the permission `tenant.billing.manage`.
- **Billing_Reader**: A user whose tenant role holds the permission `tenant.billing.read`.
- **Platform_Billing_Staff**: A platform staff member whose role holds the relevant `platform.billing.*` permission and whose session is at `mfa` level.
- **Checkout_Service**: The API module that creates a Checkout_Attempt and a provider-hosted checkout for a Tenant.
- **Checkout_Attempt**: A stored record of one checkout request, keyed by Tenant and idempotency key and bound to one immutable Plan_Price.
- **Payment_Provider**: The single provider adapter, which is Razorpay.
- **Provider_Subscription**: The Razorpay subscription object created for a Checkout_Attempt.
- **Webhook_Receiver**: The unauthenticated HTTP endpoint that receives provider webhooks.
- **Webhook_Event**: A stored provider event with a unique provider event identifier and a processing state of `received`, `processed`, `quarantined` or `failed`.
- **Subscription_Service**: The API module that applies verified provider events to Subscriptions and exposes subscription reads and cancellation.
- **Subscription**: A Tenant's purchase of one Plan_Price, with a status of `pending`, `active`, `past_due`, `canceled` or `expired`, a `cancel_at_period_end` flag, and a verified current period start and end.
- **Grace_Period**: The number of days, configured by `BILLING_PAST_DUE_GRACE_DAYS` (default 3), during which a `past_due` Subscription still grants entitlements.
- **Payment_Record**: A stored provider payment or invoice reference with amount, currency, status and optional hosted receipt URL.
- **Billing_Read_Service**: The API module that returns the current Subscription and Payment_Records for a Tenant.
- **Customer_Billing_UI**: The authenticated web screens under `/billing` for a Tenant.
- **Admin_Billing_UI**: The authenticated web screens under `/admin/billing` for Platform_Billing_Staff.
- **AI_Entitlement_Port**: The existing Phase 7 `AiEntitlementPort` class that the AI policy resolver calls before every provider request.
- **AI_Policy_Resolver**: The existing Phase 7 `AiPolicyResolver` that resolves workspace policy and model for an AI request.
- **Audit_Service**: The existing `AuditService` that appends rows to `audit_events`.
- **Webhook_Secret**: The configured secret used to verify provider webhook signatures, read from the environment and never stored in the database.

## Requirements

### Requirement 1: Plan lifecycle and immutable versions

**User Story:** As Platform_Billing_Staff, I want to draft, publish and archive plans with immutable versions, so that customers always buy a stable, auditable offer.

#### Acceptance Criteria

1. WHEN Platform_Billing_Staff with `platform.billing.plans.manage` submit a valid plan definition, THE Plan_Catalog SHALL create a Plan in `draft` state.
2. WHILE a Plan_Version is in `draft` state, THE Plan_Catalog SHALL allow Platform_Billing_Staff with `platform.billing.plans.manage` to edit its name, description, prices and Entitlement_Definitions.
3. WHEN Platform_Billing_Staff with `platform.billing.plans.publish` publish a draft Plan_Version, THE Plan_Catalog SHALL mark the Plan_Version and its Plan_Prices as published in one transaction.
4. IF a request attempts to modify a published Plan_Version, a published Plan_Price or a published Entitlement_Definition, THEN THE Plan_Catalog SHALL reject the request with a conflict error and leave the stored values unchanged.
5. WHEN Platform_Billing_Staff edit a Plan that has a published Plan_Version, THE Plan_Catalog SHALL create a new draft Plan_Version and leave all published Plan_Versions unchanged.
6. WHEN Platform_Billing_Staff with `platform.billing.plans.publish` archive a Plan, THE Plan_Catalog SHALL mark the Plan as archived and exclude its Plan_Prices from the purchasable list.
7. WHILE a Plan is archived, THE Plan_Catalog SHALL keep every existing Subscription tied to the Plan_Price it purchased.
8. THE Plan_Catalog SHALL enforce published-row immutability in the database by granting no UPDATE or DELETE policy on published Plan_Versions, Plan_Prices or Entitlement_Definitions to the runtime role.
9. WHEN Platform_Billing_Staff request a plan preview, THE Plan_Catalog SHALL return the same customer-visible summary that the customer list would return for that Plan_Version.

### Requirement 2: Money and price integrity

**User Story:** As a platform operator, I want all money handled as exact integers with explicit currencies, so that no price is ever distorted by rounding or silent conversion.

#### Acceptance Criteria

1. THE Plan_Catalog SHALL store every Plan_Price amount as an integer number of Minor_Units greater than zero and no greater than 100000000000.
2. THE Plan_Catalog SHALL store every Plan_Price currency as an uppercase ISO 4217 code from an allow-list of supported currencies.
3. IF a plan definition supplies an amount that is not an integer, is not positive, or exceeds the maximum, THEN THE Plan_Catalog SHALL reject the definition with a validation error.
4. IF a plan definition supplies a currency outside the allow-list, THEN THE Plan_Catalog SHALL reject the definition with a validation error.
5. THE Plan_Catalog SHALL accept only `monthly` and `annual` as billing intervals.
6. THE Billing_System SHALL perform all money arithmetic and comparison on integers or strings and SHALL NOT use JavaScript floating-point numbers for money.
7. THE Plan_Catalog SHALL store one Plan_Price per currency per interval per Plan_Version and SHALL perform no currency conversion.

### Requirement 3: Entitlement definitions

**User Story:** As Platform_Billing_Staff, I want to attach typed entitlement values to a plan version, so that backend actions can be limited by what the customer bought.

#### Acceptance Criteria

1. THE Plan_Catalog SHALL accept Entitlement_Definitions only for the Capabilities `workspace.max_count`, `ai.enabled`, `ai.allowed_models` and `ai.rpm_limit`.
2. IF a plan definition names a capability outside the supported set, THEN THE Plan_Catalog SHALL reject the definition with a validation error.
3. THE Plan_Catalog SHALL validate each Entitlement_Definition against the type of its Capability: a non-negative integer for `workspace.max_count` and `ai.rpm_limit`, a boolean for `ai.enabled`, and a list of lowercase model aliases for `ai.allowed_models`.
4. THE Plan_Catalog SHALL expose no entitlement for template deployment, workflow execution or support level.
5. WHEN the Plan_Catalog returns a plan to a customer, THE Plan_Catalog SHALL include a statement that workflow execution and template deployment are not provided by any plan.

### Requirement 4: Billing permissions and tenant isolation

**User Story:** As a tenant owner, I want billing actions restricted to authorised people and isolated per tenant, so that no other customer can see or change my billing.

#### Acceptance Criteria

1. THE Billing_System SHALL add the tenant permissions `tenant.billing.read` and `tenant.billing.manage` and the platform permissions `platform.billing.plans.read`, `platform.billing.plans.manage`, `platform.billing.plans.publish`, `platform.billing.subscriptions.read` and `platform.billing.subscriptions.manage` to the access catalogue and its migration seed.
2. THE Billing_System SHALL grant `tenant.billing.manage` and `tenant.billing.read` to the roles `tenant_owner` and `tenant_admin` and SHALL grant no billing permission to `tenant_member` or to any workspace role.
3. IF a user without `tenant.billing.manage` calls a checkout or cancellation route, THEN THE Billing_System SHALL respond with a forbidden error and create or change no billing record.
4. IF a user without `tenant.billing.read` calls a subscription or payment read route, THEN THE Billing_System SHALL respond with a forbidden error.
5. THE Billing_System SHALL derive the Tenant for every tenant billing request from the authenticated membership and SHALL ignore any tenant identifier in the request body or query.
6. THE Billing_System SHALL protect the tables for Checkout_Attempts, Subscriptions, Payment_Records and billing customers with FORCE row-level security so that a Tenant can read only its own rows.
7. IF a Tenant requests a billing record owned by another Tenant, THEN THE Billing_System SHALL respond as though the record does not exist.
8. IF a tenant role holds a `platform.billing.*` permission check, THEN THE Billing_System SHALL deny it with the existing scope-mismatch rule.
9. THE Billing_System SHALL require `@PlatformStaff()`, `@RequirePermission` and CSRF protection on every platform billing route that changes state.

### Requirement 5: Checkout

**User Story:** As a Billing_Administrator, I want to start a provider-hosted checkout for a published price, so that I can subscribe my tenant without exposing card data to the platform.

#### Acceptance Criteria

1. WHEN a Billing_Administrator requests the published plan list, THE Plan_Catalog SHALL return only published, non-archived Plan_Versions with their Plan_Prices.
2. WHEN a Billing_Administrator starts checkout with a price identifier and an idempotency key, THE Checkout_Service SHALL re-read the Plan_Price from the database immediately before calling the Payment_Provider.
3. THE Checkout_Service SHALL take the amount, currency, interval and Plan_Version only from the stored Plan_Price and SHALL ignore any amount, currency or Plan_Version supplied by the caller.
4. IF the requested Plan_Price is not published or its Plan is archived, THEN THE Checkout_Service SHALL reject the request with a conflict error and call no provider API.
5. IF a Tenant already has a Subscription in `pending`, `active` or `past_due` status, THEN THE Checkout_Service SHALL reject a new checkout with a conflict error.
6. WHEN a checkout request repeats a Tenant and idempotency key pair that already has a Checkout_Attempt, THE Checkout_Service SHALL return the stored Checkout_Attempt result and create no second Provider_Subscription.
7. WHEN the Payment_Provider returns a hosted checkout URL, THE Checkout_Service SHALL store the provider references on the Checkout_Attempt and return the hosted URL to the caller.
8. THE Checkout_Service SHALL bind the Provider_Subscription to the internal Checkout_Attempt identifier in the provider notes field.
9. WHILE no verified provider event has confirmed activation, THE Checkout_Service SHALL report the Checkout_Attempt and its Subscription as `pending`.
10. THE Checkout_Service SHALL store no card number, CVV, bank account or other payment instrument data.
11. IF the Payment_Provider call fails or times out, THEN THE Checkout_Service SHALL mark the Checkout_Attempt as `failed`, return a sanitized error, and allow the same idempotency key to be retried.

### Requirement 6: Payment provider adapter

**User Story:** As a platform engineer, I want a small single-provider adapter, so that provider-specific behaviour stays out of the billing domain.

#### Acceptance Criteria

1. THE Payment_Provider SHALL implement Razorpay Subscriptions over the provider's HTTPS API version 1 using basic authentication with the configured key identifier and key secret.
2. THE Payment_Provider SHALL expose only the operations `ensureProviderPlan`, `createCheckout`, `fetchSubscription`, `cancelSubscription`, `verifyWebhook` and `mapWebhookEvent`.
3. THE Payment_Provider SHALL read the key identifier, key secret and Webhook_Secret from environment variables and SHALL NOT store them in the database, logs, API responses or audit metadata.
4. WHERE none of the three provider environment values is set, THE Billing_System SHALL start and report provider status `not_configured` on the staff provider status route.
5. IF only some of the three provider environment values are set, THEN THE Billing_System SHALL fail startup validation naming the variable and not its value.
6. THE Payment_Provider SHALL apply a bounded timeout to every provider request.
7. IF the provider rejects credentials or returns an unexpected response, THEN THE Payment_Provider SHALL raise a typed error whose message contains no credential, header or raw provider body.
8. WHEN the Checkout_Service requests a provider plan for a Plan_Price that has none, THE Payment_Provider SHALL create exactly one provider plan and the Billing_System SHALL record the provider plan identifier against that Plan_Price in an insert-only mapping.
9. WHEN the Subscription_Service requests cancellation, THE Payment_Provider SHALL call the provider cancel operation with `cancel_at_cycle_end` set to the value the caller specifies.
10. WHEN the Subscription_Service requests reconciliation, THE Payment_Provider SHALL fetch the Provider_Subscription from the provider and return its status, current period start and end, and paid count.

### Requirement 7: Webhook ingestion

**User Story:** As a platform operator, I want webhooks verified and stored durably before any state changes, so that only genuine provider events alter billing state.

#### Acceptance Criteria

1. THE Webhook_Receiver SHALL read the request body as raw bytes before any JSON parsing.
2. WHEN a webhook arrives, THE Webhook_Receiver SHALL compute the hexadecimal HMAC-SHA256 of the raw body with the Webhook_Secret and compare it to the `X-Razorpay-Signature` header using a constant-time comparison before parsing the body.
3. IF the signature header is missing, malformed or does not match, THEN THE Webhook_Receiver SHALL respond with a client error and change no stored data.
4. IF the raw body exceeds 262144 bytes, THEN THE Webhook_Receiver SHALL respond with a payload-too-large error and change no stored data.
5. IF a verified body is not valid JSON or lacks the fields required to map the event, THEN THE Webhook_Receiver SHALL respond with a client error and store the event as `quarantined` only when an event identifier header is present.
6. IF the `X-Razorpay-Event-Id` header is missing, THEN THE Webhook_Receiver SHALL respond with a client error and change no stored data.
7. WHEN a verified event arrives, THE Webhook_Receiver SHALL persist a Webhook_Event with a unique pair of provider name and provider event identifier before applying any state change.
8. WHEN a verified event arrives whose provider event identifier is already `processed`, THE Webhook_Receiver SHALL respond with success and apply no state change.
9. WHEN a verified event arrives whose provider event identifier is stored as `received` or `failed`, THE Webhook_Receiver SHALL attempt processing again.
10. IF processing a verified event throws an unexpected error, THEN THE Webhook_Receiver SHALL mark the Webhook_Event `failed`, respond with a server error so the provider retries, and leave all Subscription and Payment_Record data unchanged by that attempt.
11. WHEN processing finishes, THE Webhook_Receiver SHALL respond with success only after the Webhook_Event state is committed as `processed` or `quarantined`.
12. THE Webhook_Receiver SHALL rate-limit requests with an invalid signature per source address without limiting requests that carry a valid signature.
13. THE Webhook_Receiver SHALL log the event identifier, event type and processing outcome and SHALL NOT log the Webhook_Secret, the signature header, authorization headers or payload personal data.
14. THE Billing_System SHALL perform webhook database writes only through two narrow database functions, one that records a Webhook_Event and one that resolves a provider subscription to its Tenant, and SHALL NOT grant the runtime role a general row-level security bypass.

### Requirement 8: Subscription lifecycle and event ordering

**User Story:** As a Billing_Administrator, I want my subscription state to follow verified provider events, so that what I see and what I can use always reflects what was actually paid.

#### Acceptance Criteria

1. WHEN a verified `subscription.activated` or `subscription.charged` event maps to a known Provider_Subscription, THE Subscription_Service SHALL set the Subscription to `active`, store the current period start and end from the event, and clear the time `past_due` began.
2. WHEN a verified `subscription.authenticated` event maps to a known Provider_Subscription in `pending` status, THE Subscription_Service SHALL keep the Subscription `pending`.
3. WHEN a verified `subscription.pending` or `subscription.halted` event maps to a known Subscription, THE Subscription_Service SHALL set the Subscription to `past_due` and record the time `past_due` began only if it is not already set.
4. WHEN a verified `subscription.cancelled` event maps to a known Subscription, THE Subscription_Service SHALL set the Subscription to `canceled` and clear the `cancel_at_period_end` flag.
5. WHEN a verified `subscription.completed` event maps to a known Subscription, THE Subscription_Service SHALL set the Subscription to `expired`.
6. IF a verified event maps to no known Provider_Subscription, or the notes Checkout_Attempt identifier does not match the stored Subscription, THEN THE Subscription_Service SHALL store the event as `quarantined` and change no Subscription.
7. IF a verified event type is outside the handled set, THEN THE Subscription_Service SHALL store the event as `processed` with no state change.
8. THE Subscription_Service SHALL never move a Subscription out of `canceled` or `expired`.
9. IF a verified event carries an event creation time older than the creation time of the last event applied to that Subscription and its mapped status is not `canceled` or `expired`, THEN THE Subscription_Service SHALL apply no status change from it.
10. WHEN a verified event would move an `active` Subscription to `past_due` and the event time is not newer than the last applied event, THE Subscription_Service SHALL fetch the Provider_Subscription from the provider and apply the fetched status.
11. WHEN a verified activating event succeeds, THE Subscription_Service SHALL make the Subscription change and the Webhook_Event `processed` state visible in the same database transaction.
12. THE Subscription_Service SHALL create a Subscription in `pending` status when a Checkout_Attempt is created and SHALL set it to `active` only through a verified provider event.
13. THE Billing_System SHALL provide no plan-change operation and no proration in this phase, so that a Tenant changes plan only by letting a canceled or expired Subscription end and starting a new checkout.

### Requirement 9: Cancellation and renewal

**User Story:** As a Billing_Administrator, I want to cancel at the end of the paid period, so that I keep access for what I already paid for.

#### Acceptance Criteria

1. WHEN a Billing_Administrator requests cancellation of an `active` Subscription, THE Subscription_Service SHALL request provider cancellation with `cancel_at_cycle_end` set to true and record `cancel_requested_at` and the actor.
2. WHEN the provider confirms cancellation at cycle end, THE Subscription_Service SHALL set `cancel_at_period_end` to true and keep the status `active`.
3. IF a Billing_Administrator requests cancellation of a Subscription that is not `active`, THEN THE Subscription_Service SHALL reject the request with a conflict error.
4. IF the provider call for cancellation fails, THEN THE Subscription_Service SHALL leave the Subscription unchanged and return a sanitized error.
5. WHEN a verified `subscription.charged` event arrives for an `active` Subscription, THE Subscription_Service SHALL replace the stored period start and end with the event values only when the new period end is later than the stored period end.
6. WHEN Platform_Billing_Staff with `platform.billing.subscriptions.manage` cancel a Subscription with a reason, THE Subscription_Service SHALL request provider cancellation, record the staff actor and reason, and record an audit event.
7. THE Subscription_Service SHALL offer no immediate cancellation to Billing_Administrators.

### Requirement 10: Payment and invoice records

**User Story:** As a Billing_Reader, I want a history of payments and receipts, so that I can reconcile what was charged.

#### Acceptance Criteria

1. WHEN a verified `subscription.charged` event carries a payment entity, THE Subscription_Service SHALL insert one Payment_Record identified by the provider payment identifier and ignore a second insert for the same identifier.
2. THE Subscription_Service SHALL store on each Payment_Record the Tenant, Subscription, provider payment identifier, provider invoice identifier when present, integer Minor_Units amount, currency, status, provider timestamps and hosted receipt URL when present.
3. IF a payment entity currency or amount in an event differs from the stored Plan_Price for the Subscription, THEN THE Subscription_Service SHALL store the Payment_Record with a `mismatch` flag and record an audit event.
4. THE Subscription_Service SHALL store no card, bank or payment-instrument data and SHALL store only an allow-listed set of provider metadata keys.
5. WHEN a Billing_Reader requests payment history, THE Billing_Read_Service SHALL return that Tenant's Payment_Records in descending creation order with pagination.

### Requirement 11: Entitlement resolution and enforcement

**User Story:** As a platform engineer, I want one server-side resolver that every protected action calls, so that access follows verified subscription state and cannot be granted by the browser.

#### Acceptance Criteria

1. WHEN a backend action asks the Entitlement_Resolver for a Capability and Tenant, THE Entitlement_Resolver SHALL return an allowed flag, a stable denial code, the Plan_Version identifier, the Capability, a numeric limit where one applies, and the validity window.
2. WHILE a Subscription is `active`, THE Entitlement_Resolver SHALL resolve entitlements from the Plan_Version purchased by that Subscription.
3. WHILE a Subscription is `active` with `cancel_at_period_end` true and the current time is before the verified period end, THE Entitlement_Resolver SHALL continue to allow entitlements.
4. WHILE a Subscription is `past_due` and the current time is before the time `past_due` began plus the Grace_Period, THE Entitlement_Resolver SHALL continue to allow entitlements.
5. IF a Subscription is `pending`, `canceled` or `expired`, or is `past_due` beyond the Grace_Period, or is `active` with `cancel_at_period_end` false and the current time is after the verified period end plus the Grace_Period, or is `active` with `cancel_at_period_end` true and the current time is not before the verified period end, THEN THE Entitlement_Resolver SHALL deny every Capability with a stable denial code.
6. IF a Tenant has no Subscription, THEN THE Entitlement_Resolver SHALL deny every Capability with the code `no_subscription`.
7. IF the Entitlement_Resolver cannot read subscription state, THEN THE Entitlement_Resolver SHALL deny the Capability with the code `entitlement_unavailable`.
8. THE Entitlement_Resolver SHALL provide an `assertAllowed` operation that throws a typed error carrying the denial code.
9. WHERE the Enforcement_Flag is `off`, THE Entitlement_Resolver SHALL return allowed with the reason `enforcement_disabled` and SHALL still return the stored plan limits when a Subscription exists.
10. WHERE the Enforcement_Flag is `on`, THE Billing_System SHALL call `assertAllowed` for `workspace.max_count` before a workspace is created and SHALL refuse creation when the Tenant's non-archived workspace count is not below the limit.
11. WHERE the Enforcement_Flag is `on`, THE AI_Entitlement_Port SHALL refuse `ai.chat` when the Entitlement_Resolver denies `ai.enabled`.
12. WHERE the Enforcement_Flag is `on`, THE AI_Policy_Resolver SHALL refuse a requested model alias that is outside the `ai.allowed_models` entitlement.
13. WHERE the Enforcement_Flag is `on`, THE AI_Policy_Resolver SHALL use the smaller of the workspace policy requests-per-minute value and the `ai.rpm_limit` entitlement.
14. WHERE the Enforcement_Flag is `off`, THE AI_Entitlement_Port SHALL keep its existing `{ allowed: true, reason: 'no_policy' }` answer and THE AI_Policy_Resolver SHALL apply no billing limit.
15. THE Billing_System SHALL perform entitlement checks in backend services and controllers and SHALL treat any frontend hiding as presentation only.
16. THE Billing_System SHALL start the AI module without requiring the payment provider configuration.

### Requirement 12: Customer billing screens

**User Story:** As a Billing_Administrator, I want a small billing screen, so that I can see my plan, pay, cancel and read my history.

#### Acceptance Criteria

1. WHEN an authorised user opens `/billing`, THE Customer_Billing_UI SHALL show the current Subscription status, plan name, current period end and cancellation state returned by the Billing_Read_Service.
2. THE Customer_Billing_UI SHALL show plans and prices only from the published plan API and SHALL contain no hard-coded plan, price or entitlement value.
3. WHEN a Billing_Administrator selects a price, THE Customer_Billing_UI SHALL call the checkout API with the price identifier and a generated idempotency key and then navigate to the returned hosted checkout URL.
4. WHEN the browser returns from the provider to `/billing/return`, THE Customer_Billing_UI SHALL poll the Billing_Read_Service and display the server-reported status.
5. WHILE the server-reported status is `pending`, THE Customer_Billing_UI SHALL display a pending message and SHALL NOT display an active state.
6. WHEN a Billing_Administrator confirms cancellation, THE Customer_Billing_UI SHALL call the cancellation API and display the refreshed server state.
7. WHEN an authorised user opens payment history, THE Customer_Billing_UI SHALL list Payment_Records from the Billing_Read_Service with a link to the hosted receipt when one exists.
8. IF the user lacks `tenant.billing.read`, THEN THE Customer_Billing_UI SHALL show a not-permitted message and request no billing data.
9. IF checkout is unavailable because the provider status is `not_configured`, THEN THE Customer_Billing_UI SHALL show that billing is unavailable and disable the checkout action.

### Requirement 13: Administrator billing screens and operations

**User Story:** As Platform_Billing_Staff, I want a small administration screen, so that I can manage plans and see subscription and webhook health.

#### Acceptance Criteria

1. WHEN Platform_Billing_Staff open `/admin/billing/plans`, THE Admin_Billing_UI SHALL list Plans with status and let them create a draft, edit a draft Plan_Version, publish it and archive a Plan, according to their permissions.
2. WHEN Platform_Billing_Staff with `platform.billing.subscriptions.read` open `/admin/billing/subscriptions`, THE Admin_Billing_UI SHALL list Subscriptions filtered by Tenant and status.
3. WHEN Platform_Billing_Staff with `platform.billing.subscriptions.read` open the webhook view, THE Admin_Billing_UI SHALL list Webhook_Events with type, state, received time and failure reason and SHALL show no payload body.
4. THE Admin_Billing_UI SHALL show the provider status `not_configured` or `configured` and SHALL NOT show any credential value or reference.
5. WHEN Platform_Billing_Staff with `platform.billing.subscriptions.manage` cancel a Subscription, THE Admin_Billing_UI SHALL require a reason before submitting.
6. IF a staff user lacks a permission for an action, THEN THE Admin_Billing_UI SHALL hide that action and THE Billing_System SHALL still refuse the API call.

### Requirement 14: Audit and truthful capability reporting

**User Story:** As a compliance reviewer, I want sensitive billing actions audited and unavailable capabilities stated honestly, so that records and customer promises match reality.

#### Acceptance Criteria

1. WHEN a plan is created, a Plan_Version is published, a Plan is archived, a Subscription is cancelled by staff or a Payment_Record is flagged `mismatch`, THE Audit_Service SHALL append an event with actor, target and outcome in the same transaction as the change.
2. WHEN a Billing_Administrator requests cancellation or starts checkout, THE Audit_Service SHALL append an event with actor, Tenant and outcome.
3. THE Billing_System SHALL pass audit metadata through the existing sanitiser and SHALL include no provider credential, signature or raw payload.
4. IF a billing action is refused for permission or validation reasons, THEN THE Audit_Service SHALL append a `denied` event.
5. THE Billing_System SHALL NOT state in any API response or screen that a plan enables Activepieces project provisioning, workflow import, activation, template deployment or workflow execution.
6. THE Billing_System SHALL report the sandbox verification of the provider as `OWNER_BLOCKED_CREDENTIALS` when no provider test credentials are configured and SHALL NOT simulate a provider event in production code paths.
