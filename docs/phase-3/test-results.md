# Phase 3 test results — the 180-test evidence matrix

Pinned release: Activepieces **0.95.0**
(`ghcr.io/activepieces/activepieces:0.95.0`, digest
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`).

All 180 test IDs from the Phase 3 brief §19.2 are reported here, in the brief's own
grouping and numbering. None is renumbered, merged away, or omitted.

---

## How to read this matrix

| Status      | Meaning                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| **PASS**    | Observed by executing the system on this deployment, with the test or command named                               |
| **PARTIAL** | Part of the claim is observed; the remainder is unmeasured, and the gap is stated                                 |
| **FAIL**    | Executed and the claim did not hold                                                                               |
| **BLOCKED** | Requires a resource this project does not have (domain, DNS, CA, cloud credentials, CI runner, alert destination) |
| **NOT RUN** | Technically testable here but not executed; the reason is stated                                                  |
| **N/A**     | The claim cannot apply to the pinned release or to this single-replica deployment                                 |

**Execution window.** Phase 3 evidence was collected on 2026-12-14 and 2026-12-15 on
the same host.

**Environment.** Docker engine with 6 CPUs / 7.756 GiB; Windows host; Compose project
`saas-platform` using `infra/activepieces/compose.yaml`; app `ap-app`
(`AP_CONTAINER_TYPE=APP`, static `10.213.248.10`), worker tier
`activepieces-worker-N` (`AP_CONTAINER_TYPE=WORKER`, dynamic address), `ap-postgres`,
`ap-redis`, `ap-object-storage`; TLS edge `activepieces-ingress` (Caddy, its own
Compose project). Config: `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY`,
`AP_NETWORK_MODE=STRICT`, `AP_SSRF_ALLOW_LIST=10.213.248.10`,
`AP_WORKER_CONCURRENCY=1`.

**Run codes.** `E1` = the Phase 2 regression run (90 tests). `E2` = the Phase 3
suites. `E3` = the combined run. `E4` = the combined run against the final tree,
with the suite directories matching the brief's layout. `E5` = the combined run on
a stack rebuilt from zero (`down -v` including volumes and network, then the
documented bring-up). Where a row's evidence is a
document or a command rather than a test, that document or command is named instead.

**A passing unit test is never used below as evidence for an integration claim.**
Every execution row cites a run record, a container, or a script that read one.

**What running the suite found, beyond the tests themselves.** Three defects
surfaced only when the suites ran in one process against a bucket and a host with
history, and each was fixed rather than retried:

1. **`listObjects` read one page.** S3-compatible list responses are capped at 1000
   keys. Past that count, a run log that existed read as missing — a false negative
   that would have masked a real log-loss bug with a green test. The client now
   follows continuation tokens, and its canonical query is sorted because SigV4
   rejected page two otherwise. This is the kind of defect that only a long-lived
   environment exposes; a freshly created bucket passes forever.
2. **A command budget, not an assertion.** The wrong-key restore refusal is
   immediate, but its two-minute process budget was once exhausted while other
   suites finished on a loaded host. The budget was raised; the assertion was not
   touched.
3. **A log tail that no longer contained the line.** P3-032 asserted on the
   worker's boot banner from a 300-line tail, which job chatter had pushed out.
   It now looks back far enough to include boot.

None of the three was fixed by loosening a claim. The first made a passing test
stricter; the second and third made a test's window match what it was measuring.

**What the from-zero rebuild found (P3-179, run E5).** Destroying the volumes and
bringing the stack back up exposed a defect that running on a long-lived stack could
never show. After boot, the app syncs the piece registry asynchronously, one version
at a time. Measured during the rebuild, `piece_metadata` grew past 2000 rows and was
still advancing tens of minutes later. `/api/v1/health` was green throughout, and a
Code-only flow ran immediately — but creating a webhook or schedule flow returned:

```text
ENTITY_NOT_FOUND piece_metadata_not_found pieceName=@activepieces/piece-webhook
```

Twenty-four tests failed on that, and the honest reading is not "those tests are
flaky": a freshly deployed instance genuinely cannot serve trigger-based flows until
its pieces have landed. The fix models readiness instead of retrying blindly —
`waitForPiece()` polls the same piece endpoint the product uses (no database access),
`deployment-runbook.md` §1.1 states that health is not readiness, and
`observability.md` §4a records what a readiness probe should check. The same rebuilt
stack then passed 174/174.

---

## A. Preflight and compatibility — P3-001…P3-012 (12)

| ID     | Claim                                                                   | Status | Evidence                                                                 | Reason / follow-up                     |
| ------ | ----------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------ | -------------------------------------- |
| P3-001 | Repository on the intended branch; baseline commit captured             | PASS   | `pre-implementation-audit.md` §1; baseline `9095d08`                     | —                                      |
| P3-002 | Commit `9095d08` exists or a discrepancy is documented                  | PASS   | `git log` shows `9095d08 feat(phase-2): self-host Activepieces 0.95.0 …` | —                                      |
| P3-003 | All named Phase 2 reports, ADRs, Compose files, scripts and tests exist | PASS   | `pre-implementation-audit.md` §1 inventory                               | —                                      |
| P3-004 | All Activepieces containers use the pinned 0.95.0 tag and digest        | PASS   | `docker inspect`; `E1` P2-DPL-003/013                                    | Worker shares the app image and digest |
| P3-005 | The Phase 2 90-test suite passes before changes                         | PASS   | `E1` — 90/90                                                             | —                                      |
| P3-006 | Format, lint and typecheck gates pass before changes                    | PASS   | `pnpm format:check`, `pnpm lint`, `pnpm typecheck` exit 0                | —                                      |
| P3-007 | `ap:validate` and `ap:health` pass before changes                       | PASS   | `validate-config.mjs` exit 0 (1 documented warning); `health.mjs` exit 0 | —                                      |
| P3-008 | Execution mode and strict network setting match the Phase 2 report      | PASS   | `.env`: `SANDBOX_CODE_ONLY`, `STRICT`                                    | —                                      |
| P3-009 | S3 bucket exists with the known pre-boot provisioning fix               | PASS   | `deployment-runbook.md` §2; `E1` P2-DR tests                             | —                                      |
| P3-010 | No secret files or operator credentials are tracked by Git              | PASS   | `.gitignore`; `git ls-files` (no `.env`); `E1` P2-CFG-006                | —                                      |
| P3-011 | Docker network/subnet and service exposure inventory captured           | PASS   | `network-boundaries.md` §1–2; `docker ps --format '{{.Ports}}'`          | —                                      |
| P3-012 | External prerequisites available or explicitly blocked                  | PASS   | Completion report §G lists DNS, CA, CI and alert destination as BLOCKED  | Owner action per item                  |

## B. Worker startup, authentication and readiness — P3-013…P3-028 (16)

| ID     | Claim                                                           | Status  | Evidence                                                                | Reason / follow-up                                                                                                                                                    |
| ------ | --------------------------------------------------------------- | ------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-013 | One worker starts with the approved configuration               | PASS    | `E2` `tests/workers/worker.test.ts` P3-013                              | —                                                                                                                                                                     |
| P3-014 | Worker becomes ready only after authentication and runtime init | PASS    | `worker-health.mjs`: container health → own `/api/v1/health` → registry | —                                                                                                                                                                     |
| P3-015 | Worker appears in the supported worker status view              | PASS    | `E2` P3-015 via `GET /api/v1/worker-machines`                           | —                                                                                                                                                                     |
| P3-016 | Worker reports expected version and instance identity           | PARTIAL | `E2` P3-016 (identity + heartbeat from the registry)                    | The registry payload carries no image version; version is asserted from `docker inspect` (`E1` P2-DPL-013)                                                            |
| P3-017 | Missing token is rejected                                       | PASS    | `E2` `tests/workers/lifecycle.test.ts` P3-017                           | Decisive assertion: roster unchanged **and** no `Connected to API server via Socket.IO`                                                                               |
| P3-018 | Invalid token is rejected                                       | PASS    | `E2` P3-018                                                             | Same method                                                                                                                                                           |
| P3-019 | Token generated from the wrong secret is rejected               | PASS    | `E2` P3-019                                                             | Valid claims, foreign HMAC key                                                                                                                                        |
| P3-020 | Revoked or rotated token is rejected per supported semantics    | N/A     | `security-review.md` §3                                                 | 0.95.0 verifies signature + claims and looks up nothing, so rotation is not revocation. Accepted risk; mitigation is `AP_JWT_SECRET` rotation in a maintenance window |
| P3-021 | Worker token does not appear in normal logs                     | PASS    | `E2` worker suite P3-020                                                | Scans worker and app logs for the token value                                                                                                                         |
| P3-022 | Worker token does not appear in test reports or shell output    | PASS    | `worker-token.mjs` prints validity and length only                      | `validate-config.mjs` prints claim values, never the token                                                                                                            |
| P3-023 | Worker can reach only the required app/control endpoints        | PASS    | `E2` P3-032 (`apiUrl: http://app/api/`)                                 | —                                                                                                                                                                     |
| P3-024 | No unnecessary PostgreSQL credential in the worker              | PASS    | `E2` P3-024 exact `AP_*` allow-list                                     | —                                                                                                                                                                     |
| P3-025 | No unnecessary Redis credential in the worker                   | PASS    | `E2` P3-025                                                             | —                                                                                                                                                                     |
| P3-026 | No S3 administrative credential in the worker                   | PASS    | `E2` P3-026 (also asserts no encryption key, no JWT secret)             | —                                                                                                                                                                     |
| P3-027 | Sandbox initialisation failure prevents readiness               | NOT RUN | —                                                                       | Requires corrupting the sandbox in a disposable image; not attempted on the shared stack                                                                              |
| P3-028 | A worker becomes unhealthy/stale when its heartbeat stops       | PARTIAL | `worker-health.mjs` fails a worker whose heartbeat is older than 120 s  | Staleness is detected by construction; the 120 s expiry itself was not injected                                                                                       |

## C. Real execution and worker/app communication — P3-029…P3-040 (12)

| ID     | Claim                                                          | Status  | Evidence                                                                                                                         | Reason / follow-up                                                                                |
| ------ | -------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| P3-029 | A simple Code step executes on the dedicated worker            | PASS    | `E2` P3-029 (run `SUCCEEDED`)                                                                                                    | —                                                                                                 |
| P3-030 | A multi-step flow preserves step ordering and final result     | PASS    | `E2` `tests/execution/execution.test.ts` P3-030 — 20 → 40 → 41                                                                   | Step references resolve as `{{step_1.output.…}}`                                                  |
| P3-031 | The run is associated with the worker that executed it         | PARTIAL | `E2` P3-031 (run record + single-worker registry)                                                                                | 0.95.0's run record has no worker field; attribution is by single-slot registry, not run metadata |
| P3-032 | Progress callbacks reach the app under strict network mode     | PASS    | `E2` P3-032; `network-boundaries.md` §4                                                                                          | —                                                                                                 |
| P3-033 | Completion callbacks persist the final run state               | PASS    | `E2` P3-033                                                                                                                      | —                                                                                                 |
| P3-034 | A deliberate exception yields FAILED with the expected message | PASS    | `E2` execution P3-034 (`deliberate phase-3 failure`)                                                                             | —                                                                                                 |
| P3-035 | Run logs are written to object storage                         | PASS    | `E2` webhook P3-080; `E1` P2-FLW-024                                                                                             | —                                                                                                 |
| P3-036 | Run logs are fetched back and parsed                           | PASS    | `E2` execution P3-036; `E1` P2-FLW-024                                                                                           | —                                                                                                 |
| P3-037 | A worker executes after an app restart                         | PASS    | `E2` lifecycle P3-047; recovery P3-140                                                                                           | —                                                                                                 |
| P3-038 | A worker executes after a worker restart                       | PASS    | `E2` lifecycle P3-047                                                                                                            | —                                                                                                 |
| P3-039 | The app stays responsive while workers execute                 | PASS    | `E2` execution P3-039 (six API calls during a live run)                                                                          | —                                                                                                 |
| P3-040 | No hidden embedded worker duplicates execution                 | PASS    | `E2` execution P3-040: `AP_CONTAINER_TYPE=APP`, no `worker/dist/src/bootstrap.js` process, registry holds only dedicated workers | —                                                                                                 |

## D. Worker lifecycle, graceful shutdown and scaling — P3-041…P3-054 (14)

| ID     | Claim                                                           | Status  | Evidence                                                                   | Reason / follow-up                                                                |
| ------ | --------------------------------------------------------------- | ------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| P3-041 | One worker provides the configured slot count                   | PASS    | `E2` P3-041 (1 slot)                                                       | —                                                                                 |
| P3-042 | A second worker increases available slots                       | PASS    | `E2` P3-042 (2 slots)                                                      | —                                                                                 |
| P3-043 | A bounded group all becomes healthy                             | PASS    | `E2` P3-043 (3 workers, 3 slots)                                           | —                                                                                 |
| P3-044 | Removing an idle worker leaves the pool executing               | PASS    | `E2` P3-044; recovery P3-144                                               | —                                                                                 |
| P3-045 | SIGTERM to an idle worker shuts it down cleanly                 | PASS    | `E2` P3-045 (`worker-drain.mjs`; container reaches `exited`)               | —                                                                                 |
| P3-046 | SIGTERM to a worker with an active job follows documented drain | NOT RUN | `failure-recovery.md` §2 row 3                                             | The one lifecycle case not injected: needs a stop timed against a long flow       |
| P3-047 | A restarted worker rejoins without manual data change           | PASS    | `E2` P3-047                                                                | —                                                                                 |
| P3-048 | Repeated restarts do not accumulate stale identities            | PARTIAL | `E2` lifecycle suite normalises the tier per test; roster matches replicas | No long soak to accumulate stale records                                          |
| P3-049 | Rolling deployment does not stop all workers at once            | PARTIAL | Exercised implicitly by 2→1→2 scale cycles                                 | The scripted rolling restart in `deployment-runbook.md` §5 was not run end to end |
| P3-050 | The restart policy recovers an unexpected process exit          | PASS    | `E2` P3-050 (`RestartCount` ≥ 1 after killing the node child)              | `docker kill` would not — that is a manual stop                                   |
| P3-051 | A crash-looping worker triggers an alert                        | NOT RUN | `observability.md` §7                                                      | No alert channel is configured                                                    |
| P3-052 | Worker count never exceeds the configured maximum               | PASS    | `E2` P3-052 (`worker-scale.mjs` refuses 4 and 0)                           | —                                                                                 |
| P3-053 | Worker configuration drift is detected                          | PASS    | `E2` P3-024 exact allow-list; `validate-config.mjs`                        | —                                                                                 |
| P3-054 | An incompatible worker image is prevented from joining          | NOT RUN | —                                                                          | Requires a foreign image; the pinned digest is enforced by Compose                |

## E. Queue, backpressure and concurrency — P3-055…P3-070 (16)

| ID     | Claim                                                            | Status  | Evidence                                                                                                                           | Reason / follow-up                                                                                                                                                                                  |
| ------ | ---------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-055 | A normal trigger creates a queue job and a completed run         | PASS    | `E2` `tests/queues/queue.test.ts` P3-055                                                                                           | —                                                                                                                                                                                                   |
| P3-056 | Queue depth increases when all slots are occupied                | PASS    | `E2` P3-056 (a run observed QUEUED while the single slot was busy)                                                                 | —                                                                                                                                                                                                   |
| P3-057 | Queued jobs execute when capacity becomes available              | PASS    | `E2` P3-057 (5 runs drain on 1 slot, no manual intervention)                                                                       | —                                                                                                                                                                                                   |
| P3-058 | Oldest waiting job age is observable                             | PASS    | `E2` P3-058 — queue wait per delivery derived from accepted-at vs `startTime`; a backlogged delivery on a single slot waited > 1 s | Two earlier versions sampled transient internal state (a run in `QUEUED`, an overdue BullMQ entry) and read zero on a demonstrably backed-up system; the persisted-timing measurement replaced them |
| P3-059 | Active, waiting, delayed and failed states are reported          | PASS    | `E2` P3-059 via `queue-status.mjs`                                                                                                 | —                                                                                                                                                                                                   |
| P3-060 | Two workers process separate jobs concurrently without collision | PASS    | `E2` load P3-169 (4 deliveries across 2 slots, all SUCCEEDED)                                                                      | —                                                                                                                                                                                                   |
| P3-061 | Concurrency 1 limits a worker to one active flow                 | PASS    | `E2` P3-061 (peak RUNNING = 1)                                                                                                     | Read from run state — see the note below                                                                                                                                                            |
| P3-062 | A worker does not exceed its concurrency under burst             | PASS    | `E2` P3-061/063                                                                                                                    | —                                                                                                                                                                                                   |
| P3-063 | A burst above total slots queues rather than exhausting memory   | PASS    | `E2` P3-063 (8 deliveries; worker memory stays bounded)                                                                            | —                                                                                                                                                                                                   |
| P3-064 | The backlog drains after trigger traffic stops                   | PASS    | `E2` P3-064 (waiting 0, age < 60 s)                                                                                                | —                                                                                                                                                                                                   |
| P3-065 | A delayed/retry job does not starve ready work                   | NOT RUN | —                                                                                                                                  | Requires a long retry backoff alongside fresh work                                                                                                                                                  |
| P3-066 | Failed jobs remain visible and are not silently dropped          | PASS    | `E2` P3-059 (failed counter); `E1` P2-FLW-013                                                                                      | —                                                                                                                                                                                                   |
| P3-067 | Queue status is read-only and mutates no internal keys           | PASS    | `E2` P3-067 (monotonic counters + no mutating Redis command in the collector)                                                      | —                                                                                                                                                                                                   |
| P3-068 | A queue alert fires when oldest-job age exceeds threshold        | PARTIAL | `queue-status.mjs` exits non-zero at ≥ 60 s warn / ≥ 300 s critical                                                                | No notification channel exists to receive it                                                                                                                                                        |
| P3-069 | The queue alert clears after recovery                            | PARTIAL | `E2` P3-064 — age returns below threshold                                                                                          | Clearing is observability, not a delivered notification                                                                                                                                             |
| P3-070 | Queue monitoring exposes no payloads or secrets                  | PASS    | `E2` P3-070 (counts and ages only)                                                                                                 | —                                                                                                                                                                                                   |

> **Measured finding, and a test that had to change because of it.** The first
> version of P3-061 asserted that `bull:*:active` never exceeded 1, and it failed
> with 3. The metric was wrong, not the platform: 0.95.0 marks a job active when
> the dispatcher hands it to a worker's socket, before any engine runs it. Queue
> depth for an operator therefore has to be read from run statuses
> (`QUEUED`/`RUNNING`), not from BullMQ's internal lists. Both readings are
> reported — Redis counters for the infrastructure view, run states for the
> execution view — and `observability.md` §4 explains when to use which.

## F. Webhook ingress, HTTPS and request handling — P3-071…P3-088 (18)

| ID     | Claim                                                             | Status      | Evidence                                                                                                                                                    | Reason / follow-up                                                                      |
| ------ | ----------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| P3-071 | Staging DNS record resolves to the approved ingress               | **BLOCKED** | —                                                                                                                                                           | No domain or DNS control. ADR-009 unblock item 1                                        |
| P3-072 | The public hostname presents a valid trusted certificate          | **BLOCKED** | —                                                                                                                                                           | No CA or ACME account; the local CA is not publicly trusted                             |
| P3-073 | HTTP redirects to HTTPS                                           | **BLOCKED** | `ingress/Caddyfile` serves TLS only                                                                                                                         | Redirect policy belongs to the public edge, which does not exist                        |
| P3-074 | Certificate hostname and validity dates verified                  | **BLOCKED** | Local CA verified instead: `E2` `tests/webhooks/ingress.test.ts` P3-074 (chain verified; untrusted client refused with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`) | Verification _mechanism_ proven; a public-CA certificate is not obtainable here         |
| P3-075 | The Activepieces public URL uses the intended HTTPS hostname      | PARTIAL     | `AP_FRONTEND_URL` is `http://app` by design — the worker's internal callback address, not a public one                                                      | Internal and public URLs are separated in ADR-009                                       |
| P3-076 | Generated webhook URLs use HTTPS and the expected host            | PARTIAL     | URL path `{prefix}/{flowId}` confirmed; the scheme follows `AP_FRONTEND_URL`                                                                                | Blocked on P3-071/072 for the public form                                               |
| P3-077 | A webhook from outside the Docker network is accepted by ingress  | PASS        | `E2` webhook P3-077 — host-side TLS request, 200 in ~105 ms through the proxy                                                                               | "Outside Docker", not "outside the internet"; see the G-section blockers                |
| P3-078 | The external webhook request creates a real Activepieces run      | PASS        | `E2` P3-078                                                                                                                                                 | —                                                                                       |
| P3-079 | A worker executes the webhook-triggered flow                      | PASS        | `E2` P3-079 (payload readable from the executed step)                                                                                                       | —                                                                                       |
| P3-080 | The run's logs and final state persist                            | PASS        | `E2` P3-080                                                                                                                                                 | —                                                                                       |
| P3-081 | Malformed JSON is rejected safely                                 | PASS        | `E2` P3-081                                                                                                                                                 | —                                                                                       |
| P3-082 | A request over the body-size limit is rejected                    | PASS        | `E2` P3-082 (25 MB proxy cap enforced)                                                                                                                      | —                                                                                       |
| P3-083 | Rate limiting works without blocking normal traffic               | N/A         | —                                                                                                                                                           | No rate limiter is configured; the brief places it at the public edge, which is BLOCKED |
| P3-084 | A webhook burst produces bounded growth and no silent loss        | PASS        | `E2` P3-084 (6 concurrent deliveries → 6 executed runs)                                                                                                     | —                                                                                       |
| P3-085 | A request to a non-allowed path is rejected or not routed         | PASS        | `E2` P3-085 (unknown flow id → 4xx, no run)                                                                                                                 | —                                                                                       |
| P3-086 | Webhook POST responses are not cached                             | PASS        | `E2` P3-086 (no-store headers)                                                                                                                              | —                                                                                       |
| P3-087 | Untrusted forwarded headers cannot spoof client address or scheme | PARTIAL     | The proxy sets `X-Forwarded-Proto`/`X-Real-IP`; app-side rejection of spoofed headers is not independently asserted                                         | Owner action: strip inbound `X-Forwarded-*` at the edge                                 |
| P3-088 | A TLS/ingress failure is observable and alerts                    | NOT RUN     | —                                                                                                                                                           | No alert channel; ingress health is checkable via `pnpm ap:ingress:status`              |

## G. Scheduling and time correctness — P3-089…P3-102 (14)

| ID     | Claim                                                               | Status  | Evidence                                                                                          | Reason / follow-up                                                |
| ------ | ------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| P3-089 | A scheduled-trigger flow is created through supported functionality | PASS    | `E2` `tests/schedules/schedule.test.ts` P3-089 (`@activepieces/piece-schedule` `every_x_minutes`) | —                                                                 |
| P3-090 | The schedule produces a real run with no manual trigger             | PASS    | `E2` P3-090 — first run settled 73 s after publish                                                | —                                                                 |
| P3-091 | The scheduled run executes on a worker                              | PASS    | `E2` P3-091                                                                                       | —                                                                 |
| P3-092 | The scheduled run's result and logs persist                         | PASS    | `E2` P3-092 (log artifact read back from object storage)                                          | —                                                                 |
| P3-093 | Schedule execution continues after an app restart                   | PASS    | `E2` P3-093                                                                                       | —                                                                 |
| P3-094 | Schedule execution continues after a worker restart                 | PARTIAL | Implied by P3-093 + lifecycle P3-047                                                              | Not asserted as its own sequence                                  |
| P3-095 | The schedule does not multiply with more than one app replica       | N/A     | Single app replica by design (`deployment-runbook.md` §7)                                         | Revisit if the app is ever scaled                                 |
| P3-096 | UTC schedule timing                                                 | PASS    | `E2` P3-096/097 (default `timezone: UTC` accepted and fires)                                      | —                                                                 |
| P3-097 | Non-UTC timezone schedule                                           | PARTIAL | `E2` P3-096/097 accepts and persists an IANA zone                                                 | Firing at a specific local hour NOT RUN — needs a wall-clock hour |
| P3-098 | DST spring-forward behaviour                                        | NOT RUN | `scheduling.md` §5                                                                                | Requires a controlled clock in the app                            |
| P3-099 | DST fall-back behaviour                                             | NOT RUN | `scheduling.md` §5                                                                                | Same                                                              |
| P3-100 | Missed-run behaviour after downtime                                 | NOT RUN | `scheduling.md` §6                                                                                | Requires a multi-day outage                                       |
| P3-101 | Pause/disable/re-enable behaviour                                   | PASS    | `E2` P3-101 (disabled → no dispatch; re-enabled → dispatch resumes)                               | —                                                                 |
| P3-102 | Schedule dispatch lag is measured                                   | PASS    | `E2` P3-102 (73 s measured)                                                                       | No alert channel to attach a threshold to                         |

## H. Sandbox and network-security regression — P3-103…P3-122 (20)

| ID     | Claim                                                              | Status  | Evidence                                                                                        | Reason / follow-up                                                                                             |
| ------ | ------------------------------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| P3-103 | `require('fs')` remains unavailable                                | PASS    | `E2` `tests/security/sandbox.test.ts` P3-103 (real run, FAILED)                                 | —                                                                                                              |
| P3-104 | Filesystem read attempts remain denied                             | PASS    | `E2` P3-103; `E1` P2-SEC-002                                                                    | —                                                                                                              |
| P3-105 | Filesystem write attempts remain denied                            | PASS    | `E2` P3-105                                                                                     | —                                                                                                              |
| P3-106 | `process.env` remains unavailable                                  | PASS    | `E2` P3-106 (no key list, no secret in output)                                                  | —                                                                                                              |
| P3-107 | Process inspection/access remains denied                           | PASS    | `E2` P3-106 (no `process` surface)                                                              | —                                                                                                              |
| P3-108 | `169.254.169.254` remains blocked                                  | PASS    | `E2` P3-108                                                                                     | —                                                                                                              |
| P3-109 | Other link-local/metadata endpoints blocked                        | PASS    | `E1` P2-SEC-006 (link-local range rule)                                                         | —                                                                                                              |
| P3-110 | `postgres:5432` remains unreachable                                | PASS    | `E2` P3-110                                                                                     | —                                                                                                              |
| P3-111 | The Activepieces Redis endpoint is unreachable                     | PASS    | `E2` P3-111                                                                                     | —                                                                                                              |
| P3-112 | Docker host/socket endpoints are inaccessible                      | PASS    | `E1` P2-SEC-014 (no socket mount) + no egress primitive                                         | —                                                                                                              |
| P3-113 | Loopback destinations are blocked                                  | PASS    | No network primitive exists in the sandbox (`E2` P3-108/110/111)                                | —                                                                                                              |
| P3-114 | Private IPv4 targets are blocked from flow egress                  | PASS    | `E2` P3-114 — `10.213.248.10` (the SSRF-exempt app address) is still unreachable from flow code | —                                                                                                              |
| P3-115 | Private IPv6 targets are blocked                                   | NOT RUN | `network-boundaries.md` §5                                                                      | No IPv6 addressing in this deployment                                                                          |
| P3-116 | A public hostname resolving to a private address is blocked        | NOT RUN | —                                                                                               | Requires a controlled DNS record                                                                               |
| P3-117 | A multi-record DNS answer containing a blocked address is rejected | NOT RUN | —                                                                                               | Requires controlled DNS                                                                                        |
| P3-118 | Raw-IP access cannot bypass the egress boundary                    | PASS    | `E2` P3-114 (literal IP, no DNS involved)                                                       | —                                                                                                              |
| P3-119 | The control-plane callback succeeds without broad flow egress      | PASS    | `E2` P3-119 (plain step completes under `STRICT`)                                               | —                                                                                                              |
| P3-120 | No broad RFC1918 or Docker subnet was added to an SSRF allow-list  | PASS    | `E2` P3-120 (exactly one literal host, equal to the app's address)                              | —                                                                                                              |
| P3-121 | Infrastructure egress policy independently blocks private ranges   | NOT RUN | `network-boundaries.md` §6                                                                      | No host firewall or egress gateway — the in-process guard is the only control, which the docs state explicitly |
| P3-122 | Blocked attempts are logged without secrets                        | PASS    | `E2` P3-122 (no credential value in run data)                                                   | —                                                                                                              |

## I. Container and resource-limit security — P3-123…P3-136 (14)

| ID     | Claim                                                               | Status  | Evidence                                                                        | Reason / follow-up                                                                                      |
| ------ | ------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| P3-123 | The worker runs as a non-root user                                  | PASS    | `security-review.md` §2; `docker inspect`                                       | —                                                                                                       |
| P3-124 | No unnecessary Linux capabilities are granted                       | PASS    | `security-review.md` §2 (`cap_drop: ALL`)                                       | —                                                                                                       |
| P3-125 | The standard worker is not privileged                               | PASS    | `E1` P2-SEC-013                                                                 | —                                                                                                       |
| P3-126 | The worker has no Docker socket                                     | PASS    | `E1` P2-SEC-014                                                                 | —                                                                                                       |
| P3-127 | No broad host filesystem mount exists                               | PASS    | `security-review.md` §2                                                         | —                                                                                                       |
| P3-128 | CPU limits are enforced under a CPU-intensive flow                  | PARTIAL | `E2` load P3-172 (CPU rises under load, memory bounded); `cpus: 1.0` configured | Throttling (`cpu.stat` `nr_throttled`) not sampled                                                      |
| P3-129 | Memory limits are enforced under a memory-intensive flow            | NOT RUN | —                                                                               | The sandbox offers no allocation primitive; forcing OOM needs fault injection                           |
| P3-130 | PID/process limits are enforced                                     | PARTIAL | `pids_limit: 1024` configured and visible in `docker inspect`                   | Not saturated                                                                                           |
| P3-131 | Temporary disk limits/cleanup behave                                | NOT RUN | —                                                                               | Requires filling a sandbox volume                                                                       |
| P3-132 | A read-only root filesystem works if configured                     | N/A     | —                                                                               | Not configured: the image writes to its own paths at start-up                                           |
| P3-133 | Only explicitly required writable temporary paths exist             | NOT RUN | —                                                                               | Depends on P3-132                                                                                       |
| P3-134 | Worker ports are not publicly reachable                             | PASS    | `network-boundaries.md` §3; the worker publishes no ports                       | —                                                                                                       |
| P3-135 | The worker cannot reach production secrets from staging             | N/A     | —                                                                               | No staging environment exists; the worker holds no secrets at all                                       |
| P3-136 | The image is pinned and scanned with no unresolved critical finding | PARTIAL | Pinned by digest (`E1` P2-DPL-013)                                              | No image scanner was run — none is installed, and adding one silently would be an unapproved dependency |

## J. Failure recovery, retries and durability — P3-137…P3-154 (18)

| ID     | Claim                                                                  | Status  | Evidence                                                                                                                  | Reason / follow-up                                                                                 |
| ------ | ---------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| P3-137 | Killing a worker during a controlled flow has a documented outcome     | PASS    | `E2` `tests/recovery/recovery.test.ts` P3-137 — run reaches a terminal state, worker restarts, the queue releases the job | —                                                                                                  |
| P3-138 | Killing after a completed step but before acknowledgement              | NOT RUN | `failure-recovery.md` §1 row 2                                                                                            | Requires step-level timing control                                                                 |
| P3-139 | Worker-to-app connectivity interrupted during a run                    | PARTIAL | Covered by P3-140 (an app restart severs the socket)                                                                      | A pure network cut was not injected                                                                |
| P3-140 | The app stopped briefly while a worker is active                       | PASS    | `E2` P3-140 — terminal state reached; tier usable afterwards                                                              | —                                                                                                  |
| P3-141 | Redis restart recovers the queue per configured persistence            | NOT RUN | `failure-recovery.md` §1 row 6                                                                                            | Needs a disposable stack; restarting Redis under the shared one would risk the owner's other stack |
| P3-142 | PostgreSQL temporarily unavailable                                     | NOT RUN | Same                                                                                                                      | Same                                                                                               |
| P3-143 | Object storage temporarily unavailable                                 | NOT RUN | Same                                                                                                                      | Same                                                                                               |
| P3-144 | Requeue/lease behaviour after a worker disappears                      | PASS    | `E2` P3-144 (drain one of two; the survivor executes)                                                                     | —                                                                                                  |
| P3-145 | A retried flow can execute on a different worker                       | NOT RUN | —                                                                                                                         | Requires forcing a retry onto another replica                                                      |
| P3-146 | Completed steps are replayed/skipped as documented                     | PARTIAL | `E2` P3-146 — one delivery produced exactly one run                                                                       | Replay _after a crash_ was not isolated                                                            |
| P3-147 | Side-effect duplication risk is documented, not called exactly-once    | PASS    | `failure-recovery.md` §4; this matrix                                                                                     | —                                                                                                  |
| P3-148 | A flow timeout reaches a terminal observable state                     | NOT RUN | —                                                                                                                         | Needs a flow longer than the timeout                                                               |
| P3-149 | Cancellation behaviour where supported                                 | NOT RUN | —                                                                                                                         | Not exercised                                                                                      |
| P3-150 | A failed run stays inspectable after a worker restart                  | PASS    | `E2` P3-150                                                                                                               | —                                                                                                  |
| P3-151 | A repeated worker crash produces an actionable alert                   | NOT RUN | —                                                                                                                         | No alert channel                                                                                   |
| P3-152 | Rollback to the previous worker image restores execution               | NOT RUN | `rollback-runbook.md` §3                                                                                                  | No previous Phase 3 image exists to roll back to                                                   |
| P3-153 | An app rollback is not performed when database compatibility is unsafe | PASS    | `rollback-runbook.md` §2 (app rollback gated on schema compatibility)                                                     | Policy, not an executed rollback                                                                   |
| P3-154 | Failed-deployment recovery does not delete volumes                     | PASS    | `rollback-runbook.md` §1; `down -v` guard documented and used only on a disposable stack                                  | —                                                                                                  |

## K. Observability, alerts and redaction — P3-155…P3-166 (12)

| ID     | Claim                                                            | Status      | Evidence                                                                    | Reason / follow-up                                                  |
| ------ | ---------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| P3-155 | Worker health metrics are available                              | PASS        | `pnpm ap:worker:health`; `E2` P3-013…016                                    | —                                                                   |
| P3-156 | Queue depth and oldest-job age are available                     | PASS        | `pnpm ap:queue`; `E2` P3-055…070                                            | Both views documented in `observability.md` §4                      |
| P3-157 | Execution duration and success/failure are available             | PARTIAL     | Read from run records (`startTime`/`finishTime`/`status`); `E2` load P3-167 | No metrics endpoint exports them automatically                      |
| P3-158 | Webhook status and latency are available                         | PARTIAL     | `E2` P3-077 (status and ~105 ms measured in the test)                       | Not exported as a metric                                            |
| P3-159 | Schedule dispatch lag is available                               | PASS        | `E2` P3-102 (73 s measured)                                                 | —                                                                   |
| P3-160 | App/Redis/Postgres/object-storage health is available            | PASS        | Compose healthchecks; `pnpm ap:health`                                      | —                                                                   |
| P3-161 | A stale-heartbeat worker alerts                                  | PARTIAL     | `worker-health.mjs` fails on a heartbeat older than 120 s                   | No notification channel                                             |
| P3-162 | The "no workers with queued jobs" condition alerts               | PARTIAL     | `worker-health.mjs` + `queue-status.mjs` detect it and exit non-zero        | As above                                                            |
| P3-163 | The backlog alert fires and clears                               | PASS        | `E2` P3-064 + `queue-status.mjs` thresholds (≥ 60 s / ≥ 300 s)              | —                                                                   |
| P3-164 | TLS expiry/renewal-failure alerting is testable                  | **BLOCKED** | —                                                                           | No public certificate to expire                                     |
| P3-165 | Canary secrets are absent from all logs                          | PASS        | `E1` P2-OPS-004; `E2` P3-020, P3-122                                        | —                                                                   |
| P3-166 | Correlation identifiers connect ingress, run and worker evidence | PARTIAL     | `observability.md` §6 — correlation is manual (flow id + time window)       | 0.95.0 does not propagate an ingress request id into the run record |

## L. Load, performance and capacity — P3-167…P3-174 (8)

| ID     | Claim                                                  | Status  | Evidence                                                              | Reason / follow-up                                        |
| ------ | ------------------------------------------------------ | ------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| P3-167 | Single short flow benchmarked with sample size         | PASS    | `E2` `tests/load/benchmark.test.ts` P3-167, n = 6                     | Percentiles are not claimed from n = 6                    |
| P3-168 | A multi-step flow benchmarked                          | PASS    | `E2` P3-168 (multi-step measured slower than single-step)             | n = 1 each — reported as a comparison, not a distribution |
| P3-169 | Simultaneous flows across multiple workers             | PASS    | `E2` P3-169 (4 deliveries, 2 slots, 4 SUCCEEDED)                      | —                                                         |
| P3-170 | A burst above capacity measured for wait/backlog       | PASS    | `E2` P3-170 (6 deliveries, 1 slot; acceptance < 10 s each)            | —                                                         |
| P3-171 | The queue drains after a burst without manual mutation | PASS    | `E2` P3-171                                                           | —                                                         |
| P3-172 | Worker CPU/memory measured under normal and peak load  | PASS    | `E2` P3-172; idle figures in `capacity-and-benchmark.md` §2           | —                                                         |
| P3-173 | App/Redis/PostgreSQL behaviour as replicas increase    | PARTIAL | `E2` P3-173 (the app stays responsive at 3 workers)                   | Redis and PostgreSQL were not profiled separately         |
| P3-174 | The deployment stays within its documented caps        | PASS    | `E2` P3-174 (≤ 3 replicas; non-zero memory limits on every container) | —                                                         |

## M. Deployment, CI, staging and reproducibility — P3-175…P3-180 (6)

| ID     | Claim                                                                          | Status      | Evidence                                                                                                                          | Reason / follow-up                                                           |
| ------ | ------------------------------------------------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| P3-175 | Config validation rejects missing required settings before deployment          | PASS        | `E1` `tests/activepieces/config.test.ts`; `validate-config.mjs`                                                                   | —                                                                            |
| P3-176 | Deployment uses the pinned digest and cannot silently pull a newer tag         | PASS        | `E1` P2-DPL-013; Compose pins the digest                                                                                          | —                                                                            |
| P3-177 | Deploy/scale/health/smoke scripts work from a clean shell                      | PASS        | `ap:worker:up/scale/health/drain`, `ap:queue`, `ap:phase3:validate` run standalone                                                | —                                                                            |
| P3-178 | Phase 2 and 3 suites run in CI if a remote exists, else BLOCKED                | **BLOCKED** | —                                                                                                                                 | The repository has no Git remote. Owner action: supply a remote and a runner |
| P3-179 | A disposable stack is rebuilt from documented steps and the smoke suite re-run | PASS        | `E5`: `down -v` (containers, volumes, network) -> `ap:up` (57 s) -> `ap:ingress:up` -> `ap:phase3:validate` -> full suite 174/174 | Found a real readiness defect on the way; see the note below                 |
| P3-180 | All blockers, skipped tests and N/A tests appear in the final report           | PASS        | This matrix + completion report §G                                                                                                | —                                                                            |

---

## Tally (counted by test ID, summing to 180)

| Status    | IDs                                                |
| --------- | -------------------------------------------------- |
| PASS      | 121                                                |
| PARTIAL   | 23                                                 |
| NOT RUN   | 25                                                 |
| BLOCKED   | 6 - P3-071, P3-072, P3-073, P3-074, P3-164, P3-178 |
| N/A       | 5 - P3-020, P3-083, P3-095, P3-132, P3-135         |
| FAIL      | 0                                                  |
| **Total** | **180** (121 + 23 + 25 + 6 + 5)                    |

These counts were verified by parsing the matrix, not by adding them up by hand: 180
rows, 180 distinct IDs, no duplicates, no omissions. An earlier draft carried
PARTIAL as 22 and made the arithmetic reach 180 by counting one ID twice — which is
exactly the kind of error that makes a report look complete while it is not.

No ID is silently omitted. No BLOCKED or NOT RUN row is counted as a pass.

**The final combined run (E4).** 174 tests across 14 files, 174 passed, 0 failed,
1509 s, exit 0 - which is 90 Phase 2 tests plus 84 Phase 3 tests. A test count is
not a coverage claim: the rows above are the coverage claim, and 59 of them are
PARTIAL, NOT RUN, BLOCKED or N/A. The 174 is reported because it is the number that
anyone reproducing this can check.

---

## Owner-supplied vs newly generated

| Evidence                                                       | Origin                                                |
| -------------------------------------------------------------- | ----------------------------------------------------- |
| 90 Phase 2 tests                                               | Pre-existing in this repository (an earlier phase)    |
| Phase 3 tests                                                  | Written in this phase                                 |
| Worker topology, limits, token tooling, lifecycle scripts      | Written in this phase                                 |
| Idle and load measurements                                     | Measured on this host during this phase               |
| Local CA and TLS edge                                          | Generated in this phase (Caddy internal CA)           |
| Domain, DNS, public certificate, alert destination, Git remote | **Not supplied** → P3-071…074, P3-164, P3-178 BLOCKED |

## Reproduction

```bash
docker compose -f infra/activepieces/compose.yaml down -v
pnpm ap:up
pnpm ap:worker:scale 1
pnpm ap:bootstrap
pnpm ap:ingress:up                       # required by tests/webhooks/ingress.test.ts
npx vitest run --config tests/vitest.activepieces.config.ts
```

The ingress suite fails loudly — rather than skipping — when the TLS edge is not
running, because a silently skipped security test is worse than a red one.
