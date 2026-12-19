# Implementation Plan: Subscriptions, Pricing, Payments and Entitlements

## Overview

Implementation language is TypeScript (NestJS 12 API, Next.js 16 web, zod contracts, vitest, fast-check). All paths follow the repository layout in the design. Existing migrations are never edited. Agent labels in brackets show exclusive file ownership from the design. Tasks that touch existing files (permissions, bootstrap, workspace service, AI policy) are scoped to the smallest edit.

## Tasks

- [x] 1. Freeze shared contracts, configuration and permissions [Agent 0]
  - [x] 1.1 Add billing zod contracts in `packages/contracts/src/billing.ts` and export from `index.ts`
    - Define `BillingInterval`, `SupportedCurrency`, `Capability`, `SubscriptionStatus`, `WebhookEventState`, entitlement value schema, plan, price, checkout, subscription, payment, webhook-event and `EntitlementDecision` schemas
    - Represent money as decimal strings in JSON and `bigint` internally
    - Make every request schema `.strict()` so `tenantId`, `amount`, `currency` are rejected
    - Rebuild the contracts package
    - _Requirements: 2.1, 2.2, 2.5, 3.1, 3.3, 4.5, 5.3_
  - [x] 1.2 Add billing permissions to `apps/api/src/authorization/permissions.ts`, billing config to `parse-env.ts`, and env documentation
    - Add `tenant.billing.read`, `tenant.billing.manage`, `platform.billing.plans.read`, `platform.billing.plans.manage`, `platform.billing.plans.publish`, `platform.billing.subscriptions.read`, `platform.billing.subscriptions.manage` with the role grants in the design
    - Add the `billing` config block: all-or-none Razorpay variables, `BILLING_ENFORCEMENT`, `BILLING_PAST_DUE_GRACE_DAYS`, `BILLING_PROVIDER_TIMEOUT_MS`, `BILLING_RETURN_URL`
    - Update `.env.example` and `docs/development/environment-variables.md` with names only
    - _Requirements: 4.1, 4.2, 6.4, 6.5, 11.9_
  - [x] 1.3 Add `fast-check` as a devDependency to `apps/api` and `apps/web`, and mount the raw-body parser for the webhook path in `bootstrap.ts`
    - Register `express.raw({ type: () => true, limit: 262144 })` on `${API_V1_PREFIX}/billing/webhooks/razorpay` before `express.json`
    - Update the lockfile with the frozen-lockfile-compatible command
    - _Requirements: 7.1, 7.4_
  - [x] 1.4 Write property test for tenant roles and platform billing permissions
    - **Property 5: Tenant roles never satisfy platform billing permissions**
    - **Validates: Requirements 4.2, 4.8**

- [x] 2. Plan catalogue schema and service [Agent 1]
  - [x] 2.1 Write migration `0013_billing_catalogue.sql`
    - Create `billing_plans`, `billing_plan_versions`, `billing_plan_prices`, `billing_plan_entitlements`, `billing_provider_plans` with the constraints in the design
    - Enable and FORCE RLS; staff-only writes on drafts; no update or delete policy on published rows; no delete policy anywhere
    - Seed the seven permissions and role grants
    - _Requirements: 1.8, 2.1, 2.2, 2.5, 2.7, 3.1, 4.1, 4.2_
  - [x] 2.2 Write migration `0014_billing_subscriptions_and_webhooks.sql`
    - Create `billing_customers`, `billing_checkout_attempts`, `billing_subscriptions`, `billing_payments`, `billing_webhook_events` with FORCE RLS and tenant policies
    - Add partial unique index for one live Subscription per Tenant
    - Add `billing_record_webhook_event`, `billing_resolve_provider_subscription` and `billing_finish_webhook_event` as `SECURITY DEFINER` with fixed `search_path`, revoked from public and granted to the runtime role only
    - Add the subscription transition trigger (terminal absorption, `active` only with `app.billing_event_id` set)
    - _Requirements: 4.6, 5.5, 5.6, 7.7, 7.14, 8.8, 8.12_
  - [x] 2.3 Implement price and entitlement validators in `billing/catalog`
    - Integer bounds, currency allow-list, interval allow-list, capability allow-list and per-capability types, using `bigint` or strings only
    - Write property test for price validation
    - **Property 3: Price validation**
    - **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5**
    - Write property test for entitlement definition validation
    - **Property 4: Entitlement definition validation**
    - **Validates: Requirements 3.1, 3.2, 3.3**
  - [x] 2.4 Implement `PlanCatalog` service: create draft, edit draft, publish, archive, new draft from published, `getPublishedPrice`, `listPublished`, preview
    - Publish in one transaction and supersede the prior published version
    - Record audit events through `AuditService.record` in the same transaction, including `denied` outcomes
    - _Requirements: 1.1, 1.2, 1.3, 1.5, 1.6, 1.7, 1.9, 3.4, 3.5, 5.1, 14.1, 14.4_
  - [x] 2.5 Implement admin and customer catalogue controllers
    - Admin routes use `AuthGuard`, `CsrfGuard`, `AUTHORIZATION_GUARDS`, `@PlatformStaff()` and `@RequirePermission`
    - Customer `GET /billing/plans` requires `tenant.billing.read` and returns only published, non-archived data plus the unavailable-capabilities statement
    - Parse every response against its contract schema
    - _Requirements: 1.6, 3.5, 4.3, 4.4, 4.9, 5.1_
  - [x] 2.6 Write property test for published-row immutability against the real database
    - **Property 1: Published rows are immutable**
    - **Validates: Requirements 1.4, 1.8**
  - [ ]* 2.7 Write property test for preview versus customer summary
    - **Property 2: Preview equals customer summary**
    - **Validates: Requirements 1.9**

- [x] 3. Checkpoint: migrations and catalogue
  - Apply migrations 0013 and 0014 with the existing runner, confirm `status` shows 0 pending, and run the catalogue tests. Ask the user if questions arise.

- [x] 4. Payment provider adapter (Razorpay) [Agent 2]
  - [x] 4.1 Implement the Razorpay client and `PaymentProvider` in `billing/provider`
    - Re-verify against the official Razorpay Subscriptions docs the plan `period` names, `total_count` ceiling, subscription statuses and event names; pin them as named constants with the doc URL in a comment
    - Basic auth, API version `v1` constant, `AbortSignal` timeout from config, `ensureProviderPlan` (insert-only mapping, one create under an advisory lock), `createCheckout` with `notes.checkout_id`, `fetchSubscription`, `cancelSubscription(atCycleEnd)`
    - Report `not_configured` when the three variables are absent
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.6, 6.8, 6.9, 6.10_
  - [x] 4.2 Implement `signature.ts` (HMAC-SHA256 hex, `timingSafeEqual`, length check first) and the pure `mapWebhookEvent`
    - Map subscription and payment entities to `MappedProviderEvent`; amounts as strings; accept only an allow-listed set of safe metadata keys
    - Write property test for signature round trip and tamper detection
    - **Property 9: Webhook signature round trip and tamper detection**
    - **Validates: Requirements 7.2, 7.3**
  - [x] 4.3 Implement typed provider errors and sanitisation
    - Closed error codes; never copy a provider body, header or credential into a message or log
    - Write property test for error sanitisation
    - **Property 8: Provider errors are sanitised**
    - **Validates: Requirements 6.3, 6.7**
  - [x] 4.4 Write adapter contract tests against a local `127.0.0.1` stand-in
    - Cover request shape and auth header, timeout, 401 mapping, cancel flag passthrough, fetch mapping, concurrent `ensureProviderPlan`
    - Label these fixture tests and record sandbox cases as `OWNER_BLOCKED_CREDENTIALS` when no credentials exist
    - _Requirements: 6.1, 6.6, 6.7, 6.8, 6.9, 6.10, 14.6_

- [x] 5. Checkout [Agent 3]
  - [x] 5.1 Implement `CheckoutService.start`
    - Attempt insert with `(tenant_id, idempotency_key)` uniqueness, price re-read joined to published and non-archived version, live-subscription conflict check, provider calls outside the transaction, pending Subscription insert, failed-attempt retry path, audit events
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 8.12, 14.2_
  - [x] 5.2 Implement the checkout controller
    - `POST /billing/checkout` with `.strict()` body `{ priceId, idempotencyKey }`, `tenant.billing.manage`, CSRF, tenant derived from membership, `denied` audit on refusal
    - _Requirements: 4.3, 4.5, 5.1, 14.4_
  - [x] 5.3 Write property test for checkout using only stored price data
    - **Property 6: Checkout uses only stored price data**
    - **Validates: Requirements 4.5, 5.2, 5.3**
  - [x] 5.4 Write property test for checkout idempotency
    - **Property 7: Checkout idempotency**
    - **Validates: Requirements 5.6**

- [x] 6. Subscription lifecycle and entitlements [Agent 5]
  - [x] 6.1 Implement the pure `subscription-machine.ts`
    - Map provider statuses to internal statuses, terminal absorption, stale-event rule with terminal exception, `past_due_since` anchoring, forward-only period end
    - Write property test for the state machine
    - **Property 11: Subscription state machine**
    - **Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5, 8.8**
    - Write property test for reordering convergence and monotonic period end
    - **Property 12: Event reordering converges and periods only move forward**
    - **Validates: Requirements 8.9, 9.5**
  - [x] 6.2 Implement the pure `access-decision.ts`
    - Single rule from Property 16 with stable denial codes
    - Write property test for the access decision
    - **Property 16: Access decision**
    - **Validates: Requirements 11.2, 11.3, 11.4, 11.5**
  - [x] 6.3 Implement `SubscriptionService.applyVerifiedProviderEvent`
    - Resolve through the database function, set `app.billing_event_id`, run a scoped transaction, check `notes.checkout_id`, apply the reducer, upsert Payment_Record by provider payment id, set the mismatch flag and audit it, fetch authoritative state on a stale active-to-past_due event, commit event `processed` in the same transaction
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.10, 8.11, 10.1, 10.2, 10.3, 10.4, 14.1_
  - [x] 6.4 Implement cancellation, reconciliation, `BillingReadService` and controllers
    - Customer cycle-end cancel only; staff cancel with reason; sanitized failure leaves state unchanged; paginated payment history; `GET /billing/subscription` returns server state only
    - _Requirements: 4.3, 4.4, 4.7, 9.1, 9.2, 9.3, 9.4, 9.6, 9.7, 10.5, 14.1, 14.2_
  - [x] 6.5 Implement `EntitlementResolver` and `EntitlementsModule`
    - `resolve`, `assertAllowed`, `assertWorkspaceCapacity`, flag-off behaviour, fail-closed `entitlement_unavailable`, min-RPM helper; depends on `database` only
    - _Requirements: 11.1, 11.2, 11.6, 11.7, 11.8, 11.9, 11.15, 11.16_
  - [x] 6.6 Wire the two call sites with minimal edits
    - `WorkspaceService.createWorkspace` calls `assertWorkspaceCapacity` before inserting
    - Add `SubscriptionAiEntitlementPort` overriding `AiEntitlementPort` in `AiModule`; add optional `allowedModels` and `rpmLimit` to the decision; `AiPolicyResolver` applies them; flag `off` keeps `{ allowed: true, reason: 'no_policy' }`
    - _Requirements: 11.10, 11.11, 11.12, 11.13, 11.14, 11.16_
  - [x] 6.7 Write property tests for payments
    - **Property 13: One payment record per provider payment**
    - **Validates: Requirements 10.1**
    - **Property 14: Amount mismatch detection**
    - **Validates: Requirements 10.3**
    - **Property 15: Stored metadata is allow-listed**
    - **Validates: Requirements 10.4**
  - [ ]* 6.8 Write property test for the AI rate-limit minimum
    - **Property 17: AI rate limit never rises**
    - **Validates: Requirements 11.13**

- [x] 7. Webhook ingestion [Agent 4]
  - [x] 7.1 Implement `WebhookController` and `WebhookService`
    - Read the raw `Buffer`, verify before parse, require the event id header, rate-limit invalid sources with `RateLimitService`, record via the database function, short-circuit `processed`, retry `received` or `failed`, mark `failed` and return 500 on unexpected errors, redacted logging of event id, type and outcome only
    - _Requirements: 7.1, 7.2, 7.3, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11, 7.12, 7.13_
  - [x] 7.2 Write the webhook idempotence property and integration cases
    - **Property 10: Webhook delivery is idempotent**
    - **Validates: Requirements 7.8, 7.9, 8.11**
    - Integration cases for oversized body, malformed body, missing event id, invalid signature with unchanged row counts, retry after injected failure, unknown subscription quarantine
    - _Requirements: 7.3, 7.4, 7.5, 7.6, 7.10, 8.6_

- [x] 8. Module wiring and existing-test expectations [Agent 0]
  - [x] 8.1 Create `BillingModule`, register `BillingModule`, `SubscriptionsModule` and `EntitlementsModule` in `app.module.ts`
    - Confirm `AiModule` does not import `BillingModule` and that the API starts with no provider variables
    - _Requirements: 6.4, 11.16_
  - [x] 8.2 Update existing drift and OpenAPI expectations for the new permissions and routes
    - Extend the permission drift test and the `http-hardening` path expectations; do not weaken any assertion
    - _Requirements: 4.1, 4.9, 8.13_

- [x] 9. Checkpoint: backend complete
  - Run `apps/api` unit and integration suites, `tsc --noEmit`, `pnpm lint` and migration status. Ask the user if questions arise.

- [x] 10. Billing screens [Agent 6]
  - [x] 10.1 Implement `apps/web/lib/billing.ts` browser and server clients against the frozen contracts
    - Reuse the existing api-client, CSRF and session helpers; no hard-coded plans, prices or entitlements
    - _Requirements: 12.2_
  - [x] 10.2 Implement customer screens under `apps/web/app/billing`
    - Overview with status, plan, period end and cancel state; plan list; checkout handoff with a generated idempotency key; `/billing/return` polling server state; cancel confirmation; payment history with receipt links; not-permitted and not-configured states
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9, 14.5_
  - [x] 10.3 Implement admin screens under `apps/web/app/admin/billing`
    - Plan list, draft editor with entitlement fields, publish, archive, subscription list with tenant and status filters, webhook event list without payloads, provider status, staff cancel requiring a reason, actions hidden by permission
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6_
  - [x] 10.4 Write component tests for the customer and admin screens
    - Pending never renders as active, no hard-coded plan data, permission and not-configured states, reason required for staff cancel
    - _Requirements: 12.2, 12.5, 12.8, 12.9, 13.5, 13.6_

- [x] 11. Integration and security verification [Agents 7 and 8]
  - [x] 11.1 Write the focused integration suite (about 32 cases) in `apps/api/test/integration/billing-*.test.ts`
    - Plan catalogue (create, unauthorised, immutability, minor units, archived not purchasable), checkout (owner, member refused, tampered amount, tenant spoof, duplicate key, pending until event), subscription and entitlements (activation grants, redirect does not activate, renewal extends period, payment failure grace, cancel at period end, expired denies, cross-tenant), resilience (provider timeout retryable, credential failure sanitised, reconciliation, payment reference match, AI adapter reflects subscription, workspace limit)
    - Use fixture-signed webhooks and a local provider stand-in; label sandbox cases `OWNER_BLOCKED_CREDENTIALS` when credentials are absent
    - _Requirements: 1.1, 1.4, 2.1, 4.3, 4.5, 4.7, 5.4, 5.6, 5.9, 5.11, 8.1, 8.12, 9.1, 9.5, 10.5, 11.2, 11.3, 11.4, 11.5, 11.10, 11.11, 14.1, 14.4_
  - [x] 11.2 Write security and negative tests in `apps/api/test/integration/billing-security-*.test.ts`
    - Replay, tampered body, modified signature, oversized body, price tampering, cross-tenant read and write, tenant member cancel, log scan for secrets, runtime role is neither superuser nor `BYPASSRLS`, no immediate cancel route, audit rows present and redacted
    - Record any finding with reproduction in `docs/security/`
    - _Requirements: 4.5, 4.6, 4.7, 6.3, 7.3, 7.4, 7.13, 7.14, 9.7, 14.3_

- [x] 12. Checkpoint: full regression
  - Run `apps/api` unit and integration, `apps/web` tests, `pnpm test:repo`, `pnpm lint`, `tsc --noEmit` for api and web, `migrate.ts status`. Record exact counts. Ask the user if questions arise.

- [x] 13. Write the concise engineering handoff in `docs/phase-8/handoff.md` [Agent 0]
  - State commit hashes, working features, provider and REST API version, test counts and commands, sandbox evidence or the `OWNER_BLOCKED_CREDENTIALS` blocker, enforced states and capabilities, remaining defects, and the contract Phase 9 and Phase 10 consume
  - Mark Phase 8 PASS, BLOCKED or NOT COMPLETE accurately; do not alter the recorded Phase 4 status
  - _Requirements: 14.5, 14.6_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3"] },
    { "id": 2, "tasks": ["1.4", "2.1", "2.3", "4.1", "4.2", "6.1", "6.2", "10.1"] },
    { "id": 3, "tasks": ["2.2", "2.4", "4.3", "10.2", "10.3"] },
    { "id": 4, "tasks": ["2.5", "2.6", "2.7", "3", "4.4", "5.1", "6.3", "6.5", "10.4"] },
    { "id": 5, "tasks": ["5.2", "5.3", "5.4", "6.4", "6.6", "6.7", "6.8", "7.1"] },
    { "id": 6, "tasks": ["7.2", "8.1"] },
    { "id": 7, "tasks": ["8.2"] },
    { "id": 8, "tasks": ["9"] },
    { "id": 9, "tasks": ["11.1", "11.2"] },
    { "id": 10, "tasks": ["12"] },
    { "id": 11, "tasks": ["13"] }
  ]
}
```
