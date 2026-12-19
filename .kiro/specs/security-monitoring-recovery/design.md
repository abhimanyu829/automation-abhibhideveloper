# Design Document

## Overview

Small hardening changes plus fresh evidence. New code: an alert service, pool stats, log redaction additions, a backup-status script, and tests. Everything else is rerun.

## Architecture

```mermaid
flowchart LR
  H[HealthController ready] -->|dependency down, pool waiting| AL[AlertService]
  I[HttpMetricsInterceptor 5xx window] --> AL
  R[RateLimitService auth refusals] --> AL
  AL -->|HTTPS POST safe JSON| D[(ALERT_WEBHOOK_URL)]
  AL -->|no URL| LG[log ALERT_DESTINATION_UNCONFIGURED]
  DB[DatabaseService poolStats] --> H
  DG[/health/diagnostics/] --> AL
  DG --> DB
```

## Components

- `apps/api/src/observability/alert.service.ts` and `alert.module.ts` (global). `raise({code, severity, component, correlationId?})` returns `'delivered' | 'suppressed' | 'unconfigured' | 'failed'`. Cooldown map keyed `code:component` with the monotonic clock. Delivery uses `fetch` with `AbortSignal.timeout(3000)`, `redirect: 'error'`. The payload is built from a fixed allow-list. The URL is never logged. Exposes `configured` for diagnostics.
- `parse-env.ts`: `alerts: { webhookUrl: string | null, cooldownSeconds: number }` from `ALERT_WEBHOOK_URL` (https, no userinfo) and `ALERT_COOLDOWN_SECONDS` (10..86400, default 300). `.env.example` and the environment variable doc get the names.
- `DatabaseService.poolStats()` returns `{ total, idle, waiting }` from `pool.totalCount`, `idleCount`, `waitingCount`.
- `HealthController`: after computing readiness, a dependency not ok calls `raise(DEPENDENCY_DOWN)`; `waiting > 0` calls `raise(DB_POOL_SATURATED)`. Diagnostics adds `pool` and `alerting: { configured }`.
- `HttpMetricsInterceptor`: a 60-second ring counter of responses with status >= 500; at 10 it raises `API_ERROR_RATE`.
- `RateLimitService`: a 60-second counter of refusals on buckets whose key prefix is an auth bucket; at 10 it raises `AUTH_ABUSE`. Counters are per process, which is stated in the handoff.
- Logger redaction: add paths for `req.headers["x-razorpay-signature"]`, `*.razorpay*`, `*.webhookSecret`, `*.keySecret`, `*.gatewayMasterKey`, `*.masterKey` to the existing pino redact list, after reading `create-logger.ts`.
- `infra/scripts/backup-status.mjs` (`pnpm ops:backup-status`): reads manifests under `artifacts/` for both databases, prints age, exits 1 with `NO_BACKUP` when absent.

## Data Models

None.

## Error Handling

Alert failures never reach the caller. Invalid alert configuration fails startup with the variable name only. A missing destination is a visible log and diagnostics flag, not a pass.

## Testing Strategy

Fresh runs of existing suites are the main evidence. New tests, kept to about 14 cases:

- Unit: alert service (unconfigured status and log code, cooldown suppression with a fake clock, payload allow-list with a local HTTP receiver, timeout returns failed, no URL in logs), config validation, redaction output scan, 5xx and auth-refusal thresholds.
- Integration: readiness with a failing dependency raises `DEPENDENCY_DOWN` while liveness stays ok; diagnostics shows `alerting.configured` and pool counts and no secrets; security matrix gaps for Phase 8 to 10 routes (unauthenticated 401, customer on staff routes 403, foreign tenant id 404, credentialed CORS refused for an unapproved origin, CSRF refusal, error body has no stack or SQL).
- Runtime: SaaS restore into a throwaway database with runtime-role read and tenant isolation check; corrupted archive rejected before writes; backup-status exit codes.
- Repo: compose posture over all compose files.

## Correctness Properties

### Property 1: Alert payload is allow-listed

_For any_ alert input, including extra fields containing secret-like strings, the serialized payload contains only the six allowed keys and none of the input's extra values.

**Validates: Requirements 2.1**

### Property 2: Cooldown suppresses repeats

_For any_ sequence of alerts with the same code and component and timestamps, at most one is sent per cooldown window and the others return `suppressed`.

**Validates: Requirements 2.3**

### Property 3: Redaction removes secrets

_For any_ generated secret string placed under a redacted key, the serialized log line does not contain it.

**Validates: Requirements 4.1, 4.2**
