# Implementation Plan: Usage Metering and Quota

## Overview

TypeScript across `apps/api`, `apps/web` and `packages/contracts`. Reuse `ai_usage_events`, the Phase 8 resolver and Phase 9 pages. No new ledger, job, dependency or infrastructure. Keep tests to the focused set below.

## Tasks

- [x] 1. Contracts and schema
  - [x] 1.1 Extend contracts and the entitlement capability set
    - Append usage DTOs (`UsageItem`, `UsageSummary`, `LimitState`), add `ai.period_tokens` to the capability enum, entitlement value schema, `price` and entitlement validators and the plan editor field in `apps/web/app/admin/billing/plan-fields.tsx`, append `QUOTA_EXCEEDED` and `QUOTA_UNAVAILABLE` to `API_ERROR_CODES`, rebuild contracts
    - _Requirements: 5.1, 5.3, 5.4, 6.3, 6.7_
  - [x] 1.2 Write migration `0017_usage_quota.sql`
    - Replace the capability check on `billing_plan_entitlements` with five capabilities and the token value shape check; create `usage_quota_reservations` with FORCE RLS, no delete policy, forward-only state update policy, and the index; apply with `pnpm db:migrate`
    - _Requirements: 5.1, 7.1, 7.2_

- [x] 2. Backend services
  - [x] 2.1 Implement pure `period.ts` and `limit-state.ts` with property tests
    - **Property 1: Period boundaries are half-open and UTC**
    - **Validates: Requirements 1.3, 1.4**
    - **Property 2: Limit state is monotonic and exact**
    - **Validates: Requirements 3.1, 3.2, 3.3**
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 3.1, 3.2, 3.3_
  - [x] 2.2 Implement `UsageQueryService`, controllers and `UsageModule`
    - Customer `GET /usage/summary` and staff `GET /admin/usage` per design; per-item failure handling; unavailable dimensions; register `UsageModule` in `app.module.ts`
    - _Requirements: 1.1, 1.2, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 3.4, 4.1, 4.2, 4.3, 4.4, 7.3, 7.4, 7.5_
  - [x] 2.3 Implement `QuotaService` (reserve, settle, release)
    - Advisory lock, idempotent by request id, stale reservation window, ledger-based used sum, typed errors
    - _Requirements: 6.2, 6.3, 6.4, 6.6, 6.9, 6.10_
  - [x] 2.4 Integrate the quota into `AiRuntimeService`
    - Reserve before the gateway call when enforcement is on and the plan defines `ai.period_tokens`; settle with gateway total tokens; release on every failure path; `QUOTA_EXCEEDED` and `QUOTA_UNAVAILABLE` mapping; Phase 7 behaviour unchanged otherwise
    - _Requirements: 6.1, 6.5, 6.7, 6.8_

- [x] 3. Interfaces
  - [x] 3.1 Add the usage card to the customer dashboard
    - Server card using the summary endpoint through the web billing/session client conventions; units, period dates, limit state, `Not metered`, unavailable notice
    - _Requirements: 8.1, 8.2, 8.3, 8.5_
  - [x] 3.2 Add `/admin/usage` and a staff nav link
    - Tenant id input with workspace and date filters submitted as GET query; show the returned summary; add the link to `lib/portal-nav.ts` for roles with usage read
    - _Requirements: 8.4, 8.5_

- [x] 4. Focused tests
  - [x] 4.1 Write quota integration tests
    - **Property 3: Reservations never exceed the limit**
    - **Validates: Requirements 6.2, 6.3**
    - **Property 4: Reserve, settle and release are idempotent**
    - **Validates: Requirements 6.4, 6.6**
    - Cases: refuse before provider call, release on failure, fail closed on store error, flag off and no limit create no reservation, state change forward-only under the runtime role, no delete
    - _Requirements: 6.1, 6.3, 6.5, 6.7, 6.8, 7.2_
  - [x] 4.2 Write usage API integration tests
    - Cases: tenant totals match `ai_usage_events` once, other tenant excluded, workspace filter validated, unavailable dimensions have no quantity, admin route denies non-staff and allows staff, spoofed tenant parameter ignored, period uses the subscription period
    - _Requirements: 2.2, 2.4, 2.6, 2.7, 4.1, 4.3, 7.4_
  - [x] 4.3 Write web tests for the usage card and admin page
    - Cases: real values and units, unavailable shows `Not metered` and no zero, summary failure shows notice
    - _Requirements: 8.2, 8.3, 8.4_

- [x] 5. Checkpoint and handoff
  - Run api unit and integration suites, web tests, `tsc --noEmit` (api, web), lint, `pnpm test:repo`, `db:status`. Write a one-page `docs/phase-10/handoff.md` with dimensions and sources, blocked items, enforcement and failure policy, test counts, and status PARTIAL or PASS.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1"] },
    { "id": 2, "tasks": ["2.2", "2.3"] },
    { "id": 3, "tasks": ["2.4", "3.1", "3.2"] },
    { "id": 4, "tasks": ["4.1", "4.2", "4.3"] },
    { "id": 5, "tasks": ["5"] }
  ]
}
```
