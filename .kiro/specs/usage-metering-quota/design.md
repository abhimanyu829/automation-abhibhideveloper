# Design Document

## Overview

Phase 10 reuses `ai_usage_events` and the Phase 8 resolver. It adds a query layer, one quota reservation table, one new entitlement capability and two UI surfaces. No new infrastructure, ledger or job is introduced.

## Architecture

```mermaid
flowchart LR
  AIR[AiRuntimeService] -->|reserve / settle / release| Q[QuotaService]
  Q --> RT[(usage_quota_reservations)]
  Q --> U[(ai_usage_events)]
  Q --> ER[EntitlementResolver ai.period_tokens]
  UQ[UsageQueryService] --> U
  UQ --> W[(workspaces count)]
  UQ --> S[(billing_subscriptions period)]
  UQ --> ER
  C[GET /usage/summary] --> UQ
  A[GET /admin/usage] --> UQ
  D[dashboard usage card] --> C
  AP[/admin/usage page] --> A
```

Folder layout: `apps/api/src/usage/` (`period.ts`, `limit-state.ts`, `usage-query.service.ts`, `usage.controller.ts`, `quota.service.ts`, `quota.errors.ts`, `usage.module.ts`), migration `0017_usage_quota.sql`, contracts appended to `packages/contracts/src/billing.ts` (usage DTOs, capability, error codes).

## Components and Interfaces

**Period (pure).** `resolvePeriod(subscriptionPeriod | null, now)` returns `{ start, end, source: 'subscription' | 'calendar_month' }` in UTC with half-open `[start, end)`.

**Limit state (pure).** `limitState(used, limit | null, supported)` returns the five states. 80 percent uses integer arithmetic: `used * 5 >= limit * 4`. All values are `bigint`.

**UsageQueryService.** `getSummary({tenantId, userId, workspaceId?, period?})` runs inside `runScoped` for the caller (customer) or as staff (admin). Queries:

- `select coalesce(sum(prompt_tokens),0), coalesce(sum(completion_tokens),0) from ai_usage_events where tenant_id=$1 and created_at >= $2 and created_at < $3 [and workspace_id=$4]`. The existing index `(tenant_id, workspace_id, created_at desc)` serves it. Null token columns (refused or failed requests) count as 0 in a sum because no tokens were consumed; the result is `measured` since the source exists.
- `select count(*) from workspaces where tenant_id=$1 and status <> 'archived'`.
- Period from `billing_subscriptions` (newest live or active subscription of the tenant).
- Limits from `EntitlementResolver.resolve(tenantId, capability)` for `ai.period_tokens` (applies to input plus output) and `workspace.max_count`. Item limits: `ai_input_tokens` and `ai_output_tokens` show no limit of their own; a separate item `ai_tokens_total` carries the `ai.period_tokens` limit and state.
- Unmetered items are constants with status `unavailable`.

Each source is wrapped so one failure marks one item `unavailable`.

**Response DTO.**

```ts
interface UsageItem {
  resourceType:
    | 'ai_input_tokens'
    | 'ai_output_tokens'
    | 'ai_tokens_total'
    | 'workspaces'
    | 'workflow_execution'
    | 'worker_runtime_ms'
    | 'storage_bytes'
    | 'active_concurrency';
  unit: 'tokens' | 'count' | 'milliseconds' | 'bytes';
  status: 'measured' | 'unavailable';
  reason?: 'BLOCKED_SOURCE_NOT_AVAILABLE' | 'SOURCE_ERROR';
  quantity: string | null; // decimal string, never a float
  limit: string | null;
  limitState: LimitState;
}
interface UsageSummary {
  tenantId: string;
  workspaceId: string | null;
  period: { start: string; end: string; source: 'subscription' | 'calendar_month' };
  items: UsageItem[];
}
```

**Routes.** `GET /usage/summary?workspaceId=` (tenant guard, `tenant.read`; any member). `GET /admin/usage?tenantId=&workspaceId=&from=&to=` (`@PlatformStaff`, `platform.ai.usage.read`). The admin read uses a transaction scoped to the target tenant (`runScoped({userId: staffId, tenantId})`), the same pattern Phase 7 uses for staff policy writes, so the existing staff RLS policies apply and no bypass is added.

**QuotaService.**

```ts
reserve({ tenantId, workspaceId, userId, requestId, limit, periodStart, periodEnd, quantity }):
  Promise<{ reservationId: string; reused: boolean }>   // throws QUOTA_EXCEEDED
settle(reservationId, actualTokens: bigint)  // reserved -> settled, idempotent
release(reservationId, reason)               // reserved -> released, idempotent
```

`reserve` in one transaction: `pg_advisory_xact_lock(hashtextextended('usage-quota:'||tenant||':ai_tokens:'||period_start, 0))`; select existing row by `request_id` and return it; compute `used = sum(coalesce(prompt_tokens,0)+coalesce(completion_tokens,0))` from `ai_usage_events` in the period, plus `sum(reserved_qty)` of `state='reserved'` rows; if `used + active + quantity > limit` throw `QUOTA_EXCEEDED`; else insert. Settled usage is read from the ledger, so settle only marks the reservation `settled` with `final_qty` for traceability and frees the reserved amount.

Race between AI usage settle and quota settle: the AI runtime writes the usage event first, then calls `quotaService.settle`; both are idempotent. A crash between them leaves a `reserved` row that over-counts until it is released; reservations older than 15 minutes are ignored in the active sum (documented stale window, no job needed).

**AI integration.** In `AiRuntimeService`: after policy resolution and before the gateway call, if `config.billing.enforcement === 'on'` and `resolver.resolve(tenantId,'ai.period_tokens')` returns a numeric limit, call `reserve` with `quantity = effective max output tokens`; on gateway success call `settle(totalTokens)`; on any failure path call `release`. Quota refusal returns `QUOTA_EXCEEDED` (403), quota store failure returns `QUOTA_UNAVAILABLE` (503). Phase 7 budget reservation code is unchanged.

**Entitlement extension.** `ai.period_tokens` added to `CAPABILITIES`, the entitlement value schema (`int 1..1e12`), the validator, the plan editor fields, and the DB check constraint (migration 0017 drops and re-adds the 0013 constraint with five capabilities and the extra value-shape check).

## Data Models

`usage_quota_reservations`: `id uuid pk`, `tenant_id`, `workspace_id`, `request_id text unique` (pattern as AI request ids), `resource text check (resource = 'ai_tokens')`, `period_start timestamptz`, `period_end timestamptz`, `reserved_qty bigint check (>0)`, `final_qty bigint`, `state in (reserved, settled, released)`, `created_by_user_id`, `created_at`, `settled_at`. FORCE RLS: select and insert for `tenant_id = app_current_tenant_id()` or staff; update for the tenant only to move `reserved` to a final state (using `state='reserved'`, with check `state in ('settled','released')`); no delete policy. Index `(tenant_id, resource, period_start, state)`.

## Error Handling

| Condition                                | Result                                                  |
| ---------------------------------------- | ------------------------------------------------------- |
| Limit would be exceeded                  | 403 `QUOTA_EXCEEDED`, no gateway call, audited `denied` |
| Quota store failure with a limit defined | 503 `QUOTA_UNAVAILABLE`, no gateway call                |
| No limit or flag off                     | Phase 7 behaviour                                       |
| Summary source fails                     | Item `unavailable` with reason `SOURCE_ERROR`           |
| Foreign tenant or workspace              | 404                                                     |
| Non-staff on admin route                 | 403                                                     |

Both new codes are appended to `API_ERROR_CODES`.

## Testing Strategy

About 14 cases: pure properties with fast-check, DB integration for quota and summary, API checks for isolation and staff gating, and web tests. Existing Phase 7, 8 and 9 suites run once at the end.

## Correctness Properties

### Property 1: Period boundaries are half-open and UTC

_For any_ timestamp and period, an instant equal to the start is inside, an instant equal to the end is outside, and the result does not depend on the process timezone.

**Validates: Requirements 1.3, 1.4**

### Property 2: Limit state is monotonic and exact

_For any_ integer used, limit and supported flag, the state is `not_supported` when unsupported, `not_configured` when there is no limit, and otherwise `within_limit`, `near_limit` or `limit_reached` exactly at the 80 percent and 100 percent integer thresholds, and the state never improves as usage increases.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 3: Reservations never exceed the limit

_For any_ limit and any set of concurrent reserve requests with distinct request ids, the sum of accepted reservations plus existing usage never exceeds the limit.

**Validates: Requirements 6.2, 6.3**

### Property 4: Reserve, settle and release are idempotent

_For any_ request id and any number of repeated reserve, settle and release calls, the active reserved quantity equals that of a single call and a finished reservation never changes state again.

**Validates: Requirements 6.4, 6.6**
