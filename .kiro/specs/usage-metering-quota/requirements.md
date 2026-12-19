# Requirements Document

## Introduction

Phase 10 adds usage visibility and one hard quota to the existing platform. The preflight below was measured from the repository, and it narrows the scope on purpose.

| Dimension                                        | Authoritative source                                                                                     | Label                          |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------ |
| AI input and output tokens                       | `ai_usage_events.prompt_tokens` and `completion_tokens` (Phase 7), written from gateway-reported usage   | ALREADY_METERED_REUSE          |
| AI cost                                          | `ai_usage_events.cost_minor` and `cost_currency` (Phase 7)                                               | ALREADY_METERED_REUSE          |
| Workspace count                                  | Live count of non-archived rows in `workspaces`, limit `workspace.max_count` already enforced in Phase 8 | IMPLEMENT_NOW (reporting only) |
| Workflow executions, worker runtime, concurrency | Activepieces runs are blocked by Phase 5 licensing and Phase 3 ingress                                   | BLOCKED_SOURCE_NOT_AVAILABLE   |
| Object storage bytes                             | The only storage writes are platform template packages. No tenant-owned objects exist                    | BLOCKED_SOURCE_NOT_AVAILABLE   |
| API requests                                     | No per-tenant request meter exists and none is needed                                                    | OUT_OF_SCOPE                   |

Consequences:

- No new canonical usage ledger table is created. Only AI has a producer, and a second ledger would duplicate `ai_usage_events`. A generic ledger with no producer would contradict "meter only real sources". It is deferred until a second source exists.
- One new capability is added to the Phase 8 entitlement set: `ai.period_tokens`, a hard cap on AI tokens per billing period. It is the only new hard quota, because AI is the only path with a safe reserve, settle and release lifecycle.
- No background job, scheduler, queue, notification or overage billing is added. Notification delivery is BLOCKED (no working channel exists), so thresholds are returned by the API only.
- Phase 10 status is expected to be PARTIAL: AI tokens and workspace count are operational and the other dimensions are explicitly blocked.

## Glossary

- **Usage_Query_Service**: Backend service that builds usage summaries from existing sources.
- **Quota_Service**: Backend service that reserves, settles and releases `ai_tokens` quota.
- **Billing_Period**: The subscription's `current_period_start` to `current_period_end` in UTC, or the UTC calendar month when no subscription period exists.
- **Limit_State**: One of `not_configured`, `within_limit`, `near_limit`, `limit_reached`, `not_supported`.
- **Near_Limit**: Usage at or above 80 percent of the limit.
- **Enforcement_Flag**: `BILLING_ENFORCEMENT` from Phase 8.
- **AI_Runtime**: The Phase 7 completion path (`AiRuntimeService`).
- **Reservation**: A row in `usage_quota_reservations` holding quota set aside for one request.

## Requirements

### Requirement 1: Billing period

**User Story:** As a customer, I want usage counted over my real billing period, so that limits match what I pay for.

#### Acceptance Criteria

1. WHEN a Tenant has a Subscription with a stored period, THE Usage_Query_Service SHALL use its `current_period_start` and `current_period_end` as the Billing_Period.
2. WHEN a Tenant has no Subscription period, THE Usage_Query_Service SHALL use the UTC calendar month and SHALL report the period source as `calendar_month`.
3. THE Usage_Query_Service SHALL compute all period boundaries in UTC and SHALL ignore any client-supplied timestamp for the customer endpoint.
4. WHEN an event timestamp equals the period start, THE Usage_Query_Service SHALL include it, and WHEN it equals the period end, THE Usage_Query_Service SHALL exclude it.

### Requirement 2: Customer usage summary

**User Story:** As a customer, I want to see my usage and limits, so that I know where I stand.

#### Acceptance Criteria

1. WHEN a Tenant member calls `GET /usage/summary`, THE Usage_Query_Service SHALL return the Billing_Period and one item for each of `ai_input_tokens`, `ai_output_tokens` and `workspaces`.
2. THE Usage_Query_Service SHALL compute AI token totals from `ai_usage_events` rows of the authenticated Tenant inside the Billing_Period, and SHALL count each request once.
3. THE Usage_Query_Service SHALL compute `workspaces` from the live count of non-archived workspaces of the Tenant.
4. THE Usage_Query_Service SHALL return `workflow_execution`, `worker_runtime_ms`, `storage_bytes` and `active_concurrency` as items with status `unavailable` and the reason `BLOCKED_SOURCE_NOT_AVAILABLE`, and no quantity.
5. IF a source query fails, THEN THE Usage_Query_Service SHALL mark only that item `unavailable` and SHALL NOT report zero.
6. THE Usage_Query_Service SHALL derive the Tenant from the verified membership and SHALL ignore any tenant identifier in the query or body.
7. WHERE a `workspaceId` query parameter is supplied, THE Usage_Query_Service SHALL verify that the workspace belongs to the Tenant and SHALL restrict the AI totals to it.
8. THE Usage_Query_Service SHALL include each item's limit and Limit_State taken from the Phase 8 Entitlement_Resolver, and SHALL define no plan limit of its own.

### Requirement 3: Limit state

**User Story:** As a customer, I want a clear state for each limit, so that I can act before I am blocked.

#### Acceptance Criteria

1. THE Usage_Query_Service SHALL report `not_configured` when the plan defines no limit for the resource.
2. THE Usage_Query_Service SHALL report `within_limit` when usage is below 80 percent of the limit, `near_limit` when usage is at least 80 percent and below the limit, and `limit_reached` when usage is at or above the limit.
3. THE Usage_Query_Service SHALL report `not_supported` for dimensions that are not metered.
4. WHERE the Enforcement_Flag is `off`, THE Usage_Query_Service SHALL still report Limit_State from the stored plan limits and SHALL NOT block any action.

### Requirement 4: Staff usage lookup

**User Story:** As platform staff, I want to look up a tenant's usage, so that I can answer support questions.

#### Acceptance Criteria

1. WHEN platform staff with `platform.ai.usage.read` call `GET /admin/usage` with a `tenantId`, THE Usage_Query_Service SHALL return the same summary shape for that Tenant.
2. WHERE `workspaceId`, `from` or `to` are supplied, THE Usage_Query_Service SHALL validate them, require the workspace to belong to the Tenant, and bound the range to 366 days.
3. IF the caller is not platform staff or lacks the permission, THEN THE Usage_Query_Service SHALL refuse the request with a forbidden error.
4. THE Usage_Query_Service SHALL read other tenants' rows only through the existing staff row-level security policy and SHALL add no bypass.

### Requirement 5: AI token quota capability

**User Story:** As Platform_Billing_Staff, I want a plan limit for AI tokens, so that plans can cap AI usage.

#### Acceptance Criteria

1. THE Plan_Catalog SHALL accept the capability `ai.period_tokens` as an integer from 1 to 1000000000000 in an Entitlement_Definition.
2. THE Entitlement_Resolver SHALL return `ai.period_tokens` as a numeric limit for a Tenant whose purchased Plan_Version defines it.
3. THE Admin_Billing_UI SHALL offer an input for `ai.period_tokens` in the plan editor.
4. THE Billing_System SHALL define no per-plan token quota value in code.

### Requirement 6: Quota reservation

**User Story:** As a platform operator, I want the token cap enforced before a request runs, so that a tenant cannot exceed its plan.

#### Acceptance Criteria

1. WHERE the Enforcement_Flag is `on` and the Tenant's plan defines `ai.period_tokens`, THE AI_Runtime SHALL call the Quota_Service to reserve tokens before calling the gateway.
2. THE Quota_Service SHALL reserve the request's maximum output tokens and SHALL take a transaction-scoped advisory lock keyed by tenant, resource and period so that concurrent reservations are serialized.
3. IF settled usage plus active reservations plus the requested reservation exceeds the limit, THEN THE Quota_Service SHALL refuse with the stable code `QUOTA_EXCEEDED` before any provider call.
4. WHEN the same request identifier reserves again, THE Quota_Service SHALL return the existing Reservation and SHALL NOT reserve twice.
5. WHEN a request finishes, THE AI_Runtime SHALL settle the Reservation with the actual total tokens reported by the gateway, and WHEN a request fails or is refused before completion, THE AI_Runtime SHALL release the Reservation.
6. WHEN settle or release is repeated for the same Reservation, THE Quota_Service SHALL change nothing.
7. IF the Quota_Service cannot read or write quota state while the plan defines a limit, THEN THE AI_Runtime SHALL refuse the request with `QUOTA_UNAVAILABLE` and SHALL NOT call the gateway.
8. WHERE the plan defines no `ai.period_tokens` or the Enforcement_Flag is `off`, THE AI_Runtime SHALL behave as in Phase 7 and SHALL create no Reservation.
9. THE Quota_Service SHALL count settled usage from `ai_usage_events` and SHALL NOT keep a second record of consumed tokens.
10. THE Quota_Service SHALL document that input tokens are known only after the call, so the cap can be exceeded by at most the input tokens of requests in flight.

### Requirement 7: Isolation and integrity

**User Story:** As a tenant owner, I want my usage kept private and tamper-proof, so that nobody can read or alter it.

#### Acceptance Criteria

1. THE Billing_System SHALL protect `usage_quota_reservations` with FORCE row-level security so that a Tenant can read only its own rows.
2. THE Billing_System SHALL grant no delete policy on `usage_quota_reservations` and SHALL permit state changes only from `reserved` to `settled` or `released`.
3. THE Billing_System SHALL expose no endpoint through which a customer submits a usage quantity.
4. IF a customer requests another Tenant's usage, THEN THE Usage_Query_Service SHALL respond as though the record does not exist.
5. THE Billing_System SHALL store no prompt, completion text, credential or payment data in usage records.

### Requirement 8: Usage interface

**User Story:** As a customer or staff member, I want a compact usage view, so that I can read limits and usage without charts.

#### Acceptance Criteria

1. THE Dashboard SHALL show a usage card with the Billing_Period dates and, for each item, its quantity, unit and Limit_State.
2. THE usage card SHALL show `Not metered` for every unavailable dimension and SHALL show no zero for them.
3. IF the summary request fails, THEN THE usage card SHALL show an unavailable notice and SHALL NOT show default values.
4. THE Staff_Panel SHALL provide `/admin/usage` with a tenant identifier input and optional workspace and date filters, and SHALL show the returned summary.
5. THE usage views SHALL contain no chart, forecast or invoice.
