# Phase 5 — Stage 5.2: bounded client hardening

Three pieces that a vendor integration needs before it is allowed near production traffic: bounded
retry, bounded pagination, and instrumentation that keeps failure _families_ apart.

Depends on Stage 5.1 (`a69a916`).

## 1. Retry — only what is safe, only while it pays

`activepieces.retry.ts` exposes exactly one entry point, `withReadRetries`. There is no
`withRetries` for mutations, because a helper that _can_ retry an activation will eventually be used
to retry an activation.

| Decision          | Rule                                                                       | Why                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is retryable | Only `TIMEOUT`, `RATE_LIMITED`, `UNAVAILABLE` (via `isRetryable`)          | A `402`/`403`/`404`/`409` cannot be fixed by asking again, and asking again can duplicate a side effect                                                               |
| Backoff           | Exponential, **full jitter**: a uniform value in `[0, min(base·2^n, cap))` | When several calls fail together — what an outage looks like — fixed delays make them return together and hit the recovering vendor as a second, self-inflicted spike |
| Vendor hint       | Honoured when longer than our backoff, **capped** by `maxDelayMs`          | A vendor cannot make us stall for an unbounded period                                                                                                                 |
| Budget            | Total wall-clock `deadlineMs` across all attempts and sleeps               | "Retry" must never turn a 5 s timeout into an unbounded wait                                                                                                          |
| Defaults          | 3 attempts, 250 ms base, 2 s cap, 5 s deadline                             | Enough to ride out a restart, short enough that the caller's own timeout still dominates                                                                              |

Tests (`activepieces-resilience.test.ts`) prove: a timeout retried twice then succeeds; the three
non-retryable codes are attempted exactly once; the attempt limit stops and rethrows the last error;
a tight deadline is never exceeded by the sum of sleeps; and a 500 ms `Retry-After` is capped to
100 ms by a 100 ms `maxDelayMs`.

## 2. Pagination — bounds before callers

`activepieces.pagination.ts` is built now, with tests, because a pager written alongside its first
caller is shaped around that caller. It refuses four ways: a page size above 100 (clamped, request
still useful), a non-integer/zero page size (a bug, not a preference), more pages than `maxPages`
(5), and a repeated cursor (a vendor cycle that would otherwise become our infinite loop). It also
refuses a result set larger than `maxItems` (250). Defaults: 50 per page, 5 pages, 250 items — more
than a workspace list needs and far less than a caller could ask for.

## 3. Correlation IDs and metrics

- `normalizeCorrelationId` accepts an inbound value only if it matches `^[A-Za-z0-9._:-]{8,128}$` and
  mints a UUID otherwise. The value comes from a client, so it is validated rather than trusted
  (§P5-198); an unbounded header value is how a log line becomes a log injection.
- `ActivepiecesMetrics` wraps the **existing** Phase 1 `MetricSink` — no second metrics system.
  `recordCall(outcome, durationMs)` counts calls and observes latency; `recordRefusal(capability,
code)` records refusals that happen _before_ any network call, and routes a
  `FEATURE_NOT_LICENSED` refusal into its own counter rather than the call counter. That separation
  is the point: a licence denial is not a vendor outage, and the two numbers belong to two different
  teams (§P5-202).
- No metric label carries a tenant, workspace, flow or connection identifier. Unbounded label values
  are how a metrics backend falls over, and per-resource detail belongs in the audit log.

## 4. Evidence

| Check                             | Command                                                                                             | Result                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Stage 5.2 unit tests              | `pnpm --silent vitest run --config vitest.unit.config.ts test/unit/activepieces-resilience.test.ts` | **15 passed (15)**, exit 0                 |
| Stage 5.1 + 5.2 together          | `… test/unit/activepieces-{config,transport,adapter,resilience}.test.ts`                            | 54 passing                                 |
| Real instance (unchanged, re-run) | `… --config vitest.integration.config.ts test/integration/activepieces-adapter.test.ts`             | **8 passed (8)**                           |
| Full unit suite                   | `… --config vitest.unit.config.ts`                                                                  | **397 passed (397) over 28 files**, exit 0 |
| Phase 4 boundary guard            | `… test/integration/automation-boundary.test.ts`                                                    | **7 passed (7)**                           |
| Typecheck / lint                  | `tsc --noEmit`, `eslint`                                                                            | both exit 0                                |

## 5. A cross-phase catch worth recording

The Phase 4 boundary suite failed `APB-234` ("no cross-project or platform API key is read anywhere
in Phase 4") _after_ Stage 5.1 landed. The cause was not a credential: my comment in
`activepieces.capabilities.ts` said flows are listed "across projects", and `across projects`
contains the substring `cross project`, which the Phase 4 scanner greps for.

Two ways to fix it — widen the guard, or reword the comment. The brief is explicit that earlier-phase
guards are not to be weakened to accommodate new work, so the comment changed: "in other projects".
The guard is untouched and green. This is recorded because it is exactly the kind of quiet
guard-loosening that a later reader would not notice.

## 6. Not done here

- No route, no wiring into `AppModule`: diagnostics endpoints are Stage 5.8 and must be
  operator-authorized (`P5-204`).
- No vendor operation beyond health and flags.
- Retries are not applied to any mutation because no mutation exists yet; when one does, it must call
  the transport directly, not this helper.

## 7. Blockers unchanged

Licence (embed, flows, runs, connections, provisioning) and Phase 3 Gate E (activation family).
Phase 4 remains **NOT COMPLETE**; `RLS-187`/`RLS-188` remain deferred.

## 8. Stage 5.3 (next)

Workspace/user identity mapping: extend the Phase 4 binding contract (never duplicate it) with
external project/user identifiers that are opaque, server-generated, unique per workspace and
tenant-scoped; a lifecycle (`not_provisioned` → `provisioning_blocked` with a reason → future
`provisioned`); idempotency and concurrency protection; role mapping onto the vendor's three-role
vocabulary with SaaS keeping the finer distinctions; and real `saas_app` isolation tests.
