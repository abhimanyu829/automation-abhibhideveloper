# Phase 10 handoff: usage metering and quotas

**Status: PARTIAL.** AI tokens and workspace count are operational. The other dimensions are blocked on upstream phases. Phase 4 status is unchanged.

## Dimensions and authoritative source

| Dimension                                                       | State        | Source                                                          |
| --------------------------------------------------------------- | ------------ | --------------------------------------------------------------- |
| `ai_input_tokens`, `ai_output_tokens`                           | Operational  | Reused from `ai_usage_events` (Phase 7)                         |
| `workspaces` (gauge)                                            | Operational  | Live count from the `workspaces` table                          |
| `workflow_execution`, `worker_runtime_ms`, `active_concurrency` | BLOCKED      | Needs the Phase 5 licence and Phase 3 ingress to produce events |
| `storage_bytes`                                                 | BLOCKED      | No tenant-owned objects exist yet                               |
| API requests                                                    | Out of scope | Not metered in this phase                                       |

## Why there is no new canonical ledger table

Only AI has a producer today, and `ai_usage_events` already records it. A second ledger would duplicate it and could drift. Add a ledger when a second producer exists.

## What shipped

- Capability `ai.period_tokens` (plan-defined token limit per billing period).
- Migration `0017`, which adds `usage_quota_reservations`.
- `GET /usage/summary` (tenant) and `GET /admin/usage` (platform admin).

## Quota behaviour

Enforced only when `BILLING_ENFORCEMENT=on` **and** the tenant's plan defines `ai.period_tokens`.

1. Before the gateway call, reserve the request's maximum output tokens.
2. After the call, settle to actual usage.
3. On gateway failure, release the reservation.

Failure modes:

- `QUOTA_EXCEEDED`: HTTP 403.
- `QUOTA_UNAVAILABLE`: HTTP 503. The quota store failed, so the request fails closed and no gateway call is made.

Input tokens are known only after the call. In-flight overshoot is therefore bounded by the input tokens of concurrent requests. Reservations older than 15 minutes are treated as stale and ignored.

## Limitations

- If the limit is unknown, the summary shows `limitState: not_configured` with `status: unavailable`.
- No notifications: there is no working delivery channel.
- No overage billing.

## Verification (regression pass)

| Check                      | Result                                                                      |
| -------------------------- | --------------------------------------------------------------------------- |
| apps/api unit              | 43 files, 502 tests passed                                                  |
| apps/api integration       | 52 files, 513 tests passed (no flake, migration-lifecycle rerun not needed) |
| apps/web                   | 16 files, 164 tests passed                                                  |
| `pnpm test:repo`           | 9 files, 76 tests passed                                                    |
| `pnpm lint`                | clean                                                                       |
| `tsc --noEmit` api and web | clean                                                                       |
| `pnpm db:status`           | 17 applied, 0 pending                                                       |

Two integration expectations were updated for Phase 10, with no source changes. `deployment-config.test.ts` now expects migration `0017`. `database.test.ts` (P1-DB-004) now allowlists `usage_quota_reservations`.
