# Scheduling

Scheduled triggers in this deployment use **Activepieces' own scheduler**. No
parallel cron, no external scheduler, no `setInterval` of our own — a second
scheduler would eventually double-fire flows and there would be no single place to
look when a run is missing.

Pinned release: **0.95.0**. Piece: `@activepieces/piece-schedule@0.1.28`.

---

## 1. Mechanism

The schedule piece's triggers are **POLLING** type, not `WEBHOOK`:

| Trigger           | Key properties                                                                     | Type    |
| ----------------- | ---------------------------------------------------------------------------------- | ------- |
| `every_x_minutes` | `minutes` (static dropdown, 1–59), default `1`                                     | POLLING |
| `every_hour`      | `run_on_weekends`                                                                  | POLLING |
| `every_day`       | `hour_of_the_day` (0–23), `timezone` (IANA list, default `UTC`), `run_on_weekends` | POLLING |
| `every_week`      | day/hour, timezone                                                                 | POLLING |
| `every_month`     | day/hour, timezone                                                                 | POLLING |

Because they are POLLING triggers, the **app's poller** decides when to dispatch
them, on `AP_TRIGGER_DEFAULT_POLL_INTERVAL` (5 seconds here). Consequences an
operator must internalize:

- The smallest useful interval is one minute, and dispatch granularity is the poll
  interval — a one-minute schedule is not "fires at :00", it is "fires within a
  poll tick of being due".
- A run is created by the app and executed by a worker, so a scheduled run needs a
  healthy worker, not just an enabled flow.
- If the app is down at the due moment, dispatch happens when it returns; the
  schedule is platform state, not in-memory state (§4).

## 2. What is verified here

| Claim                                                                    | Status                                                     | Evidence   |
| ------------------------------------------------------------------------ | ---------------------------------------------------------- | ---------- |
| A published one-minute schedule produces a run without any HTTP request  | **VERIFIED** — measured 73 s from publish to settled run   | P3-089     |
| That run is executed by a worker                                         | **VERIFIED** — step `SUCCEEDED` with output                | P3-090/091 |
| The run's log artifact is persisted                                      | **VERIFIED** — read back from object storage               | P3-092     |
| The run appears in production history as a trigger-created run           | **VERIFIED**                                               | P3-090     |
| Disabling a flow stops dispatch                                          | **VERIFIED** — run count unchanged across >1 poll interval | P3-101     |
| Re-enabling resumes dispatch                                             | **VERIFIED**                                               | P3-101     |
| A schedule survives an app restart                                       | **VERIFIED** — run count increases after restart           | P3-093     |
| The `timezone` property accepts `UTC` and a non-UTC zone and persists it | **VERIFIED** at configuration level                        | P3-096/097 |
| An `every_day` trigger fires at a specific local hour                    | **NOT RUN** — requires waiting for a wall-clock hour       | §5         |
| DST transition behaviour (spring-forward / fall-back)                    | **NOT RUN** — requires a controlled clock in the app       | §5         |
| Missed-run catch-up after a multi-day outage                             | **NOT RUN** — requires a multi-day outage                  | §5         |

The distinction matters: "the timezone value persists" and "the trigger fires at
09:00 Asia/Kolkata" are different claims, and only the first is proven here.

## 3. Interval selection guidance

| Need               | Use                                      | Note                                                                         |
| ------------------ | ---------------------------------------- | ---------------------------------------------------------------------------- |
| Sub-minute latency | **Not possible** with a schedule trigger | Use a webhook, not a faster poll                                             |
| Every minute       | `every_x_minutes` with `minutes: 1`      | Minimum; costs one dispatch check per poll tick                              |
| Hourly / daily     | `every_hour` / `every_day`               | Set `timezone` explicitly; the default `UTC` is rarely what the author wants |
| Business days only | `run_on_weekends: false`                 | Weekend decisions use the trigger's timezone                                 |

`run_on_weekends` defaults to `false`. An author who wants a daily job to run on
Saturday must set it — this is a real source of "it stopped running" reports.

## 4. Durability across restarts

Verified by P3-093: publish a one-minute schedule, observe a run, restart the app
container only, then observe another run. Dispatch resumes with no manual
intervention.

This works because the schedule is stored as flow version state in PostgreSQL and
the poller is re-established on boot; nothing about a schedule lives in the app's
memory. It also means:

- Restarting the app does **not** require re-publishing flows.
- Clearing the database **does** lose schedules (that is a restore, not a restart).
- A worker restart is irrelevant to dispatch timing: the app decides _when_, the
  worker only _executes_.

## 5. Deliberately not verified, and why

- **A specific local firing hour.** `every_day` fires at a wall-clock hour; testing
  it honestly means waiting for that hour (up to 24 h). The configuration path is
  verified; the timing claim is marked NOT RUN in `test-results.md` rather than
  inferred from the configuration.
- **DST transitions.** Verifying spring-forward/fall-back requires a controlled
  clock inside the app container (libfaketime or equivalent), which is a harness
  this project does not have. Marked NOT RUN, with the reasoning recorded, not
  assumed correct.
- **Missed-run catch-up across a multi-day outage.** Requires leaving the platform
  down for days. The behaviour is a property of the release's poller, not of this
  deployment's configuration, so it is documented as unknown rather than asserted.

If any of these become release-blocking, the honest way to obtain them is a
staging environment with a controllable clock — see `test-plan.md` §Deferred.

## 6. Operating a schedule

```
pnpm ap:schedule:smoke     # publish a 1-minute schedule, wait for a real run,
                           # assert it executed, then disable the flow
```

Rules for operators:

1. Always set `timezone` explicitly on daily/weekly/monthly triggers.
2. Every smoke test that publishes a schedule must disable the flow afterwards —
   an abandoned one-minute flow is a permanent load source. The schedule suite
   disables what it creates in `afterAll`, and that behaviour was added because
   this exact mistake was made and observed during Phase 3.
3. A scheduled flow that stops producing runs is a scheduling question
   (`failure-recovery.md` §5), not an execution question.
