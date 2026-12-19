# Phase 8 — subscriptions, payments and entitlements: handoff

**Status: PASS for implementation. Provider sandbox: BLOCKED (`OWNER_BLOCKED_CREDENTIALS`).**
Requirements 14.5, 14.6. Spec: `.kiro/specs/subscriptions-payments-entitlements/`.

## 1. What exists end to end

- **Catalogue.** Staff create plans, versions, prices and entitlements as drafts, then publish or archive
  (`/admin/billing/plans*`). Published versions are immutable. Customers read published plans (`GET /billing/plans`).
- **Checkout.** `POST /billing/checkout` (CSRF, `tenant.billing.manage`) takes an idempotency key, creates the
  provider plan lazily (stored in `billing_provider_plans`), then the provider subscription. Amount and currency
  come from the stored price, never from the request. A tenant with a `pending|active|past_due` subscription is refused.
- **Webhooks.** `POST /billing/webhooks/razorpay`: no session, raw body, HMAC-SHA256 check of `X-Razorpay-Signature`,
  stored in `billing_webhook_events`, applied synchronously. Failures return 5xx so Razorpay retries.
- **Subscriptions and payments.** `billing_subscriptions` and `billing_payments`, driven only by webhooks.
  Cancel at period end for tenants and staff. No plan change or proration (cancel, then buy again).
- **Entitlements.** `EntitlementResolver` decides access from one pure function (`access-decision.ts`).
- **UI.** Customer `/billing` and `/billing/return`; staff `/admin/billing/plans`, `/subscriptions`, `/webhooks`.

## 2. Provider

Razorpay REST `v1`, **no SDK**: Node `fetch`, Basic auth, `AbortSignal` timeout, `crypto` HMAC with
`timingSafeEqual`. Base `https://api.razorpay.com/v1`. Constants are pinned in
`apps/api/src/billing/provider/razorpay.constants.ts`: periods `monthly`/`yearly`, interval 1, `total_count`
1200 monthly / 100 annual (100-year maximum), cancel flag `cancel_at_cycle_end`, ids `plan_*` / `sub_*`, and the
seven consumed `subscription.*` events. Change a constant only after re-reading the linked Razorpay page.

## 3. Migrations 0013 to 0016

| File                                            | Content                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `0013_billing_catalogue.sql`                    | `billing_plans`, `_plan_versions`, `_plan_prices`, `_plan_entitlements`, `_provider_plans`  |
| `0014_billing_subscriptions_and_webhooks.sql`   | `billing_customers`, `_checkout_attempts`, `_subscriptions`, `_payments`, `_webhook_events` |
| `0015_entitlements_for_subscribed_versions.sql` | tenant reads entitlements of the version it subscribed to                                   |
| `0016_subscribed_versions_and_prices_read.sql`  | tenant reads the version and price it subscribed to                                         |

0014 was edited once after it was applied locally and before release. The dev database checksum was updated to
match. Any other database that applied the earlier 0014 needs the same fix. Fresh databases are unaffected.

## 4. New environment variables (names only)

`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (all three or none),
`BILLING_ENFORCEMENT`, `BILLING_PAST_DUE_GRACE_DAYS`, `BILLING_PROVIDER_TIMEOUT_MS`, `BILLING_RETURN_URL`.

## 5. BILLING_ENFORCEMENT rollout order

Default is `off`: Phase 4 and Phase 7 behaviour is unchanged.

1. Apply migrations 0013 to 0016.
2. Set the Razorpay variables and the public HTTPS webhook URL in the Razorpay dashboard.
3. Publish at least one plan.
4. Subscribe the pilot tenants and confirm each shows `active`.
5. Only then set `BILLING_ENFORCEMENT=on`. A tenant without a qualifying subscription is denied.

Rollback is setting it back to `off`.

## 6. Enforced states and capabilities

| Subscription state    | Access                                                                           |
| --------------------- | -------------------------------------------------------------------------------- |
| `active`              | allowed until period end plus grace; with cancel at period end, until period end |
| `past_due`            | allowed until `past_due_since` plus grace days                                   |
| `pending`             | denied `subscription_pending`                                                    |
| `canceled`, `expired` | denied `subscription_inactive`                                                   |
| past period or grace  | denied `period_ended` / `past_due_grace_expired`                                 |

Missing or invalid dates fail closed. Four capabilities are enforced: `workspace.max_count`, `ai.enabled`,
`ai.allowed_models`, `ai.rpm_limit`.

## 7. Verification (last regression)

| Suite                | Result |
| -------------------- | ------ |
| api unit             | 498    |
| api integration      | 499    |
| web                  | 133    |
| repo (`test:repo`)   | 76     |
| lint, `tsc --noEmit` | clean  |

Commands: `pnpm test` (api unit + web), `pnpm test:integration`, `pnpm test:repo`, `pnpm lint`, `pnpm typecheck`,
`pnpm db:status`, `pnpm db:migrate`.

## 8. Sandbox status: OWNER_BLOCKED_CREDENTIALS

Provider cases ran only against fixtures and a loopback stand-in. **Fixture tests are not provider proof.** To
unblock, the owner supplies: Razorpay test key id, key secret, webhook secret, a public HTTPS webhook URL, and
GST/tax settings in the Razorpay dashboard (the platform stores no tax calculation). Also confirm Razorpay is the
merchant account. Then run a real checkout, charge, halt and cancel against the sandbox.

## 9. Explicit non-claims

- No entitlement for template deployment or workflow execution exists or is enforced.
- Phase 4 status is unchanged.
- No live provider, sandbox or production payment has been exercised.

## 10. Known limits

- A crash after the provider subscription call but before the local write leaves an orphan provider subscription.
- The workspace capacity check can race: two simultaneous creations may both pass.
- Drafts cannot remove prices or entitlements once added.
- The admin subscription list filters only the current page unless the API filters are used.
- The checkout failure message is not surfaced in the UI.
- Layout text still says billing is absent.
- Receipt URLs are stored only when the webhook carries an invoice `short_url`.

## 11. What Phases 9 and 10 consume

- `EntitlementResolver.resolve(...)` and `assertAllowed(...)` for capability decisions (plus `resolveAi`,
  `assertWorkspaceCapacity`).
- `billing_subscriptions` for plan, status and period.
- `billing_payments` for payment history.

New capabilities need a contract entry, a validator rule and a published plan version that carries them.
