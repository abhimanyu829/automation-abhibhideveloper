# Alert rules — Phase 3

**Status: rules implemented as checks, with no collector and no notification
destination.** Each rule below is a command that runs today and exits non-zero when
its condition holds. What is missing is something to run them on a schedule and
somewhere to send the result. That gap is reported as BLOCKED in
`docs/phase-3/test-results.md` (P3-068, P3-069, P3-161, P3-162, P3-164) instead of
being hidden behind a monitoring stack that does not exist.

Owner action to close it: name a destination (email, Slack, PagerDuty) and a runner
(systemd timer, CI schedule, any hosted checker). Nothing in the deployment needs to
change — that is why the checks are scripts and not code inside a monitoring agent.

## Rules

| ID                              | Severity           | Condition                                                             | Check                                                               | First response                                                                              |
| ------------------------------- | ------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `workers-none-with-queued-work` | critical           | No healthy worker registered **and** (waiting + delayed) > 0          | `pnpm ap:worker:health` then `pnpm ap:queue`                        | `failure-recovery.md` §3 — an SSRF dead-loop is the most likely cause                       |
| `worker-heartbeat-stale`        | critical           | Registry heartbeat older than 120 s                                   | `pnpm ap:worker:health`                                             | Check the worker's own `/api/v1/health`, then its logs                                      |
| `queue-backlog-age`             | warning → critical | Oldest parked job ≥ 60 s (warn) / ≥ 300 s (critical)                  | `pnpm ap:queue`                                                     | `failure-recovery.md` §2 — scale a worker or find the slow flow                             |
| `queue-backlog-growing`         | warning            | Depth increases across 5 consecutive checks while throughput does not | `pnpm ap:queue`                                                     | Identify the longest-running flow before adding capacity                                    |
| `worker-crash-loop`             | critical           | `RestartCount` rises by ≥ 2 within 10 minutes                         | `docker inspect --format '{{.RestartCount}}' activepieces-worker-1` | Worker logs; if OOM, the sandbox ceiling is the cost                                        |
| `worker-memory-pressure`        | warning            | Worker above 1.8 GiB of its 2 GiB limit                               | `docker stats --no-stream` on the worker                            | Confirm no run is stuck; check `AP_SANDBOX_MEMORY_LIMIT`                                    |
| `dependency-unavailable`        | critical           | App, PostgreSQL, Redis or object storage unhealthy                    | `pnpm ap:health`                                                    | `failure-recovery.md` §1                                                                    |
| `webhook-5xx-rate`              | warning            | Webhook smoke fails 3 times consecutively                             | `pnpm ap:webhook:smoke`                                             | Check the ingress tier, then the app's callback path                                        |
| `schedule-dispatch-lag`         | warning            | A scheduled flow has not fired within 3× its interval                 | `pnpm ap:schedule:smoke`                                            | `scheduling.md` §4 — the poller dispatches these, not a cron                                |
| `tls-expiry`                    | critical           | Ingress certificate under 14 days, or renewal failed                  | `node infra/activepieces/ingress/ingress.mjs status`                | **BLOCKED** — no public certificate exists yet (ADR-009)                                    |
| `ssrf-blocks-spike`             | warning            | More than 20 egress denials in 10 minutes                             | App logs, filtered for the guard's denial message                   | Either a probe or a workflow reaching where it should not — do **not** widen the allow-list |
| `disk-pressure`                 | critical           | Docker disk above 85%                                                 | `docker system df`                                                  | Prune dangling images only — never prune volumes                                            |

## Notes that matter more than the table

- **Alert on age, not depth.** Four waiting jobs that are 2 ms old is a healthy
  queue; one waiting job that is 40 minutes old is a broken one.
- **Do not alert on `bull:*:active`.** It counts jobs handed to a worker's socket,
  not flows executing (see `observability.md` §5).
- **No rule contains a payload or a secret.** Every check reads counters, statuses
  and health, so an alert can be forwarded without a redaction step.
- **The absence is deliberate.** There is no metrics endpoint, no scraping, no
  dashboard and no tracing; `observability.md` §7 lists each gap with what obtaining
  it would require. What is here is what can be delivered honestly today.
