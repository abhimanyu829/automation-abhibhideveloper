# Phase 3 test plan

How each Phase 3 requirement is verified, what counts as evidence, and what is
explicitly out of reach on this machine.

Companion: `test-results.md` (the 180-row matrix with outcomes),
`docs/phase-3/completion-report.md`.

---

## 1. Principles

1. **Execution is the unit of proof.** A run that settles with a step output is
   evidence. A healthy container, a green health endpoint, a loaded UI or a busy
   queue is not.
2. **Read state back through a different path than the one that set it.** If a
   script scaled the tier, the assertion reads the app's worker registry — not the
   script's exit code.
3. **Negative tests are part of the feature.** A token test that only checks a
   valid token works proves nothing about authentication.
4. **Blocked is a status.** When a requirement depends on a resource this project
   does not have (domain, certificate, cloud credentials, alert destination), the
   row is BLOCKED with the missing dependency named. It is never PASS, and never
   silently omitted.
5. **Never weaken a control to make a row green.** Specifically: no SSRF
   allow-list widening, no permissive network mode, no self-signed certificate
   presented as trusted, no `authType: none` on an internet-facing flow.

## 2. Suites

The directories follow the brief's §17 layout. Several concern-groups from the
brief's §19.2 share one file, because they share one setup cost — splitting a
fixture that restarts the app or creates a flow per case would multiply minutes
without adding coverage:

| Directory / file                    | Brief §19.2 group                   | IDs covered                   |
| ----------------------------------- | ----------------------------------- | ----------------------------- |
| `tests/workers/worker.test.ts`      | B, C, I (worker side)               | P3-013…016, 020…026, 029…033  |
| `tests/workers/lifecycle.test.ts`   | D                                   | P3-017…019, 041…052           |
| `tests/execution/execution.test.ts` | C                                   | P3-030, 034, 036, 039, 040    |
| `tests/queues/queue.test.ts`        | E                                   | P3-055…070                    |
| `tests/webhooks/webhook.test.ts`    | F (request handling)                | P3-077…086                    |
| `tests/webhooks/ingress.test.ts`    | F (TLS forwarding)                  | P3-074 verification mechanism |
| `tests/schedules/schedule.test.ts`  | G                                   | P3-089…102                    |
| `tests/security/sandbox.test.ts`    | H                                   | P3-103…122                    |
| `tests/recovery/recovery.test.ts`   | J                                   | P3-137, 140, 144, 146, 150    |
| `tests/load/benchmark.test.ts`      | L                                   | P3-167…174                    |
| `tests/activepieces/*.test.ts`      | A, I, M + everything Phase 2 proved | 90 pre-existing tests         |

Coverage that is deliberately thinner, and says so in `test-results.md`: group I
(resource enforcement beyond configuration) is mostly PARTIAL or NOT RUN because the
sandbox offers no way to allocate memory or fill a disk; group J (dependency
outages) is NOT RUN because restarting Redis or PostgreSQL under the owner's other
running stack is not a safe test; group F's public half is BLOCKED.

Run everything:

```bash
npx vitest run --config tests/vitest.activepieces.config.ts
```

Phase 3 suites are additive: the Phase 2 files are not edited to accommodate them
except where noted in `test-results.md` (P3-152), and their 90 tests remain the
regression gate.

## 3. Evidence rules

| Evidence type                              | Acceptable?                   | Note                            |
| ------------------------------------------ | ----------------------------- | ------------------------------- |
| Step output read from the run record       | **Yes**                       | The primary form                |
| S3 log artifact parsed                     | **Yes**                       | Second, independent path        |
| Worker registry entry with fresh heartbeat | **Yes**                       | Proves authenticated handshake  |
| Container `healthy` status                 | Only as a liveness claim      | Never as an execution claim     |
| HTTP `200` from a webhook                  | **No**                        | Enqueue, not execution          |
| Script exit code                           | **No**                        | Always re-read state            |
| A config value present in `.env`           | Only for configuration claims | Not for behaviour               |
| A screenshot of the UI                     | **No**                        | Not used anywhere in this phase |

## 4. Coverage by requirement area

| Area               | How verified                                                                               | Notes                  |
| ------------------ | ------------------------------------------------------------------------------------------ | ---------------------- |
| Role separation    | Environment audit per container; role variable; execution through the tier                 | P3-013, P3-024         |
| Worker auth        | No token, malformed token, token signed by another secret — each must fail to authenticate | P3-017…019             |
| Horizontal scaling | Scale 1→2→3→1, slots = replicas × concurrency, survivors still registered                  | P3-041…044             |
| Lifecycle          | Drain via SIGTERM, restart, crash recovery through the restart policy                      | P3-045, 047, 050       |
| Capacity guards    | Script refuses >cap and 0                                                                  | P3-052                 |
| Webhook ingress    | Real POST → real run → payload present → log artifact                                      | P3-077…080             |
| Webhook refusals   | Malformed, unknown flow, oversized, cacheability                                           | P3-081, 082, 085, 086  |
| Backpressure       | Small burst: every accepted request produces a run                                         | P3-084                 |
| Scheduling         | Real 1-minute schedule fired with no HTTP request, executed by a worker                    | P3-089…092             |
| Schedule lifecycle | Disable stops, re-enable resumes, survives app restart                                     | P3-093, 101            |
| Sandbox regression | Phase 2 denials still deny                                                                 | P2-SEC-002/004/006/007 |
| Redaction          | Token absent from worker logs; payloads synthetic                                          | P3-020                 |

## 5. Deferred, and the honest reason

| Requirement                                      | Status      | Why / what would be needed                                                                        |
| ------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| Public HTTPS endpoint with a trusted certificate | **BLOCKED** | No domain, no DNS control, no CA/ACME account (ADR-009)                                           |
| External client over the public internet         | **BLOCKED** | Host is not publicly reachable                                                                    |
| Specific local firing hour for a daily schedule  | **NOT RUN** | Requires waiting for a wall-clock hour (≤24 h)                                                    |
| DST transition behaviour                         | **NOT RUN** | Requires a controlled clock inside the app container                                              |
| Multi-day outage catch-up                        | **NOT RUN** | Requires leaving the platform down for days                                                       |
| Forced worker OOM under load                     | **NOT RUN** | Forcing a host-wide OOM would jeopardise unrelated stacks on this machine                         |
| Sustained load benchmark at production scale     | **PARTIAL** | Host capacity caps the sample (ADR-010); numbers in `capacity-and-benchmark.md` with sample sizes |
| Alert delivery to a real destination             | **BLOCKED** | Owner-supplied destination                                                                        |
| CI execution of this suite                       | **BLOCKED** | No Git remote in this repository                                                                  |

Being explicit about these is the point: a suite that claims 100 % coverage of an
impossible requirement is less trustworthy than one that names its holes.

## 6. Reproducing the environment used for the evidence

```bash
docker compose -f infra/activepieces/compose.yaml down -v
pnpm ap:up
pnpm ap:worker:scale 1
pnpm ap:bootstrap
npx vitest run --config tests/vitest.activepieces.config.ts
```

A clean rebuild is part of the procedure, not an optional extra: it is what proves
the topology works from nothing rather than from a machine with pre-existing
volumes. All Phase 3 results in `test-results.md` were collected this way.

## 7. Full inventory: all 180 IDs

The brief requires every ID to appear with its expectation and its dependency. The
table below is generated from `test-results.md`, so it cannot drift from the
reported statuses; what it adds is the _location_ (which file actually exercises the
claim) and the _dependency_ (what would have to exist for it to be testable at all).

Read the "Depends on" column as the honest precondition:

| Code | Dependency                                                                          |
| ---- | ----------------------------------------------------------------------------------- |
| D1   | a running app + worker tier on this host                                            |
| D2   | a disposable stack, where Redis, PostgreSQL or object storage may be restarted      |
| D3   | public DNS, a publicly trusted certificate and a publicly reachable host            |
| D4   | a Git remote plus a CI runner                                                       |
| D6   | a controlled or fake clock                                                          |
| D7   | a multi-day window, or a multi-replica app deployment                               |
| D8   | an infrastructure-level egress firewall or egress gateway                           |
| D9   | a maintenance window that rotates the app signing secret, ending every user session |

Every row marked `no automated test` is a row whose claim could not be automated
here; its reason is in `test-results.md`, per ID, and it is not counted as a pass.

| ID     | What it must show                                                              | Runs in                                         | Depends on                                                                               | Status      |
| ------ | ------------------------------------------------------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------- |
| P3-001 | Repository on the intended branch; baseline commit captured                    | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-002 | Commit `9095d08` exists or a discrepancy is documented                         | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-003 | All named Phase 2 reports, ADRs, Compose files, scripts and tests exist        | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-004 | All Activepieces containers use the pinned 0.95.0 tag and digest               | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-005 | The Phase 2 90-test suite passes before changes                                | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-006 | Format, lint and typecheck gates pass before changes                           | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-007 | `ap:validate` and `ap:health` pass before changes                              | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-008 | Execution mode and strict network setting match the Phase 2 report             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-009 | S3 bucket exists with the known pre-boot provisioning fix                      | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-010 | No secret files or operator credentials are tracked by Git                     | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-011 | Docker network/subnet and service exposure inventory captured                  | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-012 | External prerequisites available or explicitly blocked                         | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-013 | One worker starts with the approved configuration                              | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-014 | Worker becomes ready only after authentication and runtime init                | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-015 | Worker appears in the supported worker status view                             | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-016 | Worker reports expected version and instance identity                          | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PARTIAL     |
| P3-017 | Missing token is rejected                                                      | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-018 | Invalid token is rejected                                                      | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-019 | Token generated from the wrong secret is rejected                              | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-020 | Revoked or rotated token is rejected per supported semantics                   | no automated test (see matrix)                  | a maintenance window that rotates the app signing secret (invalidates all user sessions) | N/A         |
| P3-021 | Worker token does not appear in normal logs                                    | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-022 | Worker token does not appear in test reports or shell output                   | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-023 | Worker can reach only the required app/control endpoints                       | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-024 | No unnecessary PostgreSQL credential in the worker                             | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-025 | No unnecessary Redis credential in the worker                                  | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-026 | No S3 administrative credential in the worker                                  | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-027 | Sandbox initialisation failure prevents readiness                              | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-028 | A worker becomes unhealthy/stale when its heartbeat stops                      | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-029 | A simple Code step executes on the dedicated worker                            | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-030 | A multi-step flow preserves step ordering and final result                     | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-031 | The run is associated with the worker that executed it                         | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PARTIAL     |
| P3-032 | Progress callbacks reach the app under strict network mode                     | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-033 | Completion callbacks persist the final run state                               | workers/worker.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-034 | A deliberate exception yields FAILED with the expected message                 | execution/execution.test.ts                     | running app + worker tier on this host                                                   | PASS        |
| P3-035 | Run logs are written to object storage                                         | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-036 | Run logs are fetched back and parsed                                           | execution/execution.test.ts                     | running app + worker tier on this host                                                   | PASS        |
| P3-037 | A worker executes after an app restart                                         | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-038 | A worker executes after a worker restart                                       | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-039 | The app stays responsive while workers execute                                 | execution/execution.test.ts                     | running app + worker tier on this host                                                   | PASS        |
| P3-040 | No hidden embedded worker duplicates execution                                 | execution/execution.test.ts                     | running app + worker tier on this host                                                   | PASS        |
| P3-041 | One worker provides the configured slot count                                  | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-042 | A second worker increases available slots                                      | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-043 | A bounded group all becomes healthy                                            | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-044 | Removing an idle worker leaves the pool executing                              | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-045 | SIGTERM to an idle worker shuts it down cleanly                                | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-046 | SIGTERM to a worker with an active job follows documented drain                | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-047 | A restarted worker rejoins without manual data change                          | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-048 | Repeated restarts do not accumulate stale identities                           | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PARTIAL     |
| P3-049 | Rolling deployment does not stop all workers at once                           | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PARTIAL     |
| P3-050 | The restart policy recovers an unexpected process exit                         | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-051 | A crash-looping worker triggers an alert                                       | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-052 | Worker count never exceeds the configured maximum                              | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-053 | Worker configuration drift is detected                                         | workers/lifecycle.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-054 | An incompatible worker image is prevented from joining                         | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-055 | A normal trigger creates a queue job and a completed run                       | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-056 | Queue depth increases when all slots are occupied                              | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-057 | Queued jobs execute when capacity becomes available                            | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-058 | Oldest waiting job age is observable                                           | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-059 | Active, waiting, delayed and failed states are reported                        | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-060 | Two workers process separate jobs concurrently without collision               | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-061 | Concurrency 1 limits a worker to one active flow                               | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-062 | A worker does not exceed its concurrency under burst                           | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-063 | A burst above total slots queues rather than exhausting memory                 | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-064 | The backlog drains after trigger traffic stops                                 | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-065 | A delayed/retry job does not starve ready work                                 | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-066 | Failed jobs remain visible and are not silently dropped                        | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-067 | Queue status is read-only and mutates no internal keys                         | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-068 | A queue alert fires when oldest-job age exceeds threshold                      | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PARTIAL     |
| P3-069 | The queue alert clears after recovery                                          | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PARTIAL     |
| P3-070 | Queue monitoring exposes no payloads or secrets                                | queues/queue.test.ts                            | running app + worker tier on this host                                                   | PASS        |
| P3-071 | Staging DNS record resolves to the approved ingress                            | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | **BLOCKED** |
| P3-072 | The public hostname presents a valid trusted certificate                       | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | **BLOCKED** |
| P3-073 | HTTP redirects to HTTPS                                                        | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | **BLOCKED** |
| P3-074 | Certificate hostname and validity dates verified                               | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | **BLOCKED** |
| P3-075 | The Activepieces public URL uses the intended HTTPS hostname                   | manual procedure (see test-results.md evidence) | public DNS, a publicly trusted certificate and a publicly reachable host                 | PARTIAL     |
| P3-076 | Generated webhook URLs use HTTPS and the expected host                         | manual procedure (see test-results.md evidence) | public DNS, a publicly trusted certificate and a publicly reachable host                 | PARTIAL     |
| P3-077 | A webhook from outside the Docker network is accepted by ingress               | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-078 | The external webhook request creates a real Activepieces run                   | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-079 | A worker executes the webhook-triggered flow                                   | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-080 | The run's logs and final state persist                                         | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-081 | Malformed JSON is rejected safely                                              | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-082 | A request over the body-size limit is rejected                                 | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-083 | Rate limiting works without blocking normal traffic                            | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | N/A         |
| P3-084 | A webhook burst produces bounded growth and no silent loss                     | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-085 | A request to a non-allowed path is rejected or not routed                      | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-086 | Webhook POST responses are not cached                                          | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PASS        |
| P3-087 | Untrusted forwarded headers cannot spoof client address or scheme              | webhooks/webhook.test.ts                        | public DNS, a publicly trusted certificate and a publicly reachable host                 | PARTIAL     |
| P3-088 | A TLS/ingress failure is observable and alerts                                 | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | NOT RUN     |
| P3-089 | A scheduled-trigger flow is created through supported functionality            | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-090 | The schedule produces a real run with no manual trigger                        | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-091 | The scheduled run executes on a worker                                         | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-092 | The scheduled run's result and logs persist                                    | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-093 | Schedule execution continues after an app restart                              | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-094 | Schedule execution continues after a worker restart                            | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PARTIAL     |
| P3-095 | The schedule does not multiply with more than one app replica                  | no automated test (see matrix)                  | a multi-day window or a multi-replica app deployment                                     | N/A         |
| P3-096 | UTC schedule timing                                                            | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-097 | Non-UTC timezone schedule                                                      | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PARTIAL     |
| P3-098 | DST spring-forward behaviour                                                   | no automated test (see matrix)                  | a controlled or fake clock                                                               | NOT RUN     |
| P3-099 | DST fall-back behaviour                                                        | no automated test (see matrix)                  | a controlled or fake clock                                                               | NOT RUN     |
| P3-100 | Missed-run behaviour after downtime                                            | no automated test (see matrix)                  | a multi-day window or a multi-replica app deployment                                     | NOT RUN     |
| P3-101 | Pause/disable/re-enable behaviour                                              | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-102 | Schedule dispatch lag is measured                                              | schedules/schedule.test.ts                      | running app + worker tier on this host                                                   | PASS        |
| P3-103 | `require('fs')` remains unavailable                                            | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-104 | Filesystem read attempts remain denied                                         | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-105 | Filesystem write attempts remain denied                                        | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-106 | `process.env` remains unavailable                                              | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-107 | Process inspection/access remains denied                                       | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-108 | `169.254.169.254` remains blocked                                              | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-109 | Other link-local/metadata endpoints blocked                                    | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-110 | `postgres:5432` remains unreachable                                            | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-111 | The Activepieces Redis endpoint is unreachable                                 | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-112 | Docker host/socket endpoints are inaccessible                                  | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-113 | Loopback destinations are blocked                                              | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-114 | Private IPv4 targets are blocked from flow egress                              | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-115 | Private IPv6 targets are blocked                                               | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-116 | A public hostname resolving to a private address is blocked                    | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-117 | A multi-record DNS answer containing a blocked address is rejected             | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-118 | Raw-IP access cannot bypass the egress boundary                                | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-119 | The control-plane callback succeeds without broad flow egress                  | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-120 | No broad RFC1918 or Docker subnet was added to an SSRF allow-list              | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-121 | Infrastructure egress policy independently blocks private ranges               | no automated test (see matrix)                  | an infrastructure-level egress firewall or egress gateway                                | NOT RUN     |
| P3-122 | Blocked attempts are logged without secrets                                    | security/sandbox.test.ts                        | running app + worker tier on this host                                                   | PASS        |
| P3-123 | The worker runs as a non-root user                                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-124 | No unnecessary Linux capabilities are granted                                  | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-125 | The standard worker is not privileged                                          | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-126 | The worker has no Docker socket                                                | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-127 | No broad host filesystem mount exists                                          | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-128 | CPU limits are enforced under a CPU-intensive flow                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-129 | Memory limits are enforced under a memory-intensive flow                       | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-130 | PID/process limits are enforced                                                | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-131 | Temporary disk limits/cleanup behave                                           | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-132 | A read-only root filesystem works if configured                                | no automated test (see matrix)                  | running app + worker tier on this host                                                   | N/A         |
| P3-133 | Only explicitly required writable temporary paths exist                        | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-134 | Worker ports are not publicly reachable                                        | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-135 | The worker cannot reach production secrets from staging                        | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | N/A         |
| P3-136 | The image is pinned and scanned with no unresolved critical finding            | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-137 | Killing a worker during a controlled flow has a documented outcome             | recovery/recovery.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-138 | Killing after a completed step but before acknowledgement                      | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-139 | Worker-to-app connectivity interrupted during a run                            | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-140 | The app stopped briefly while a worker is active                               | recovery/recovery.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-141 | Redis restart recovers the queue per configured persistence                    | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-142 | PostgreSQL temporarily unavailable                                             | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-143 | Object storage temporarily unavailable                                         | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-144 | Requeue/lease behaviour after a worker disappears                              | recovery/recovery.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-145 | A retried flow can execute on a different worker                               | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-146 | Completed steps are replayed/skipped as documented                             | recovery/recovery.test.ts                       | running app + worker tier on this host                                                   | PARTIAL     |
| P3-147 | Side-effect duplication risk is documented, not called exactly-once            | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-148 | A flow timeout reaches a terminal observable state                             | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-149 | Cancellation behaviour where supported                                         | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-150 | A failed run stays inspectable after a worker restart                          | recovery/recovery.test.ts                       | running app + worker tier on this host                                                   | PASS        |
| P3-151 | A repeated worker crash produces an actionable alert                           | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-152 | Rollback to the previous worker image restores execution                       | no automated test (see matrix)                  | running app + worker tier on this host                                                   | NOT RUN     |
| P3-153 | An app rollback is not performed when database compatibility is unsafe         | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-154 | Failed-deployment recovery does not delete volumes                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-155 | Worker health metrics are available                                            | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-156 | Queue depth and oldest-job age are available                                   | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-157 | Execution duration and success/failure are available                           | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-158 | Webhook status and latency are available                                       | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-159 | Schedule dispatch lag is available                                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-160 | App/Redis/Postgres/object-storage health is available                          | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-161 | A stale-heartbeat worker alerts                                                | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-162 | The "no workers with queued jobs" condition alerts                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-163 | The backlog alert fires and clears                                             | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-164 | TLS expiry/renewal-failure alerting is testable                                | no automated test (see matrix)                  | public DNS, a publicly trusted certificate and a publicly reachable host                 | **BLOCKED** |
| P3-165 | Canary secrets are absent from all logs                                        | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-166 | Correlation identifiers connect ingress, run and worker evidence               | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PARTIAL     |
| P3-167 | Single short flow benchmarked with sample size                                 | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-168 | A multi-step flow benchmarked                                                  | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-169 | Simultaneous flows across multiple workers                                     | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-170 | A burst above capacity measured for wait/backlog                               | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-171 | The queue drains after a burst without manual mutation                         | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-172 | Worker CPU/memory measured under normal and peak load                          | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-173 | App/Redis/PostgreSQL behaviour as replicas increase                            | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PARTIAL     |
| P3-174 | The deployment stays within its documented caps                                | load/benchmark.test.ts                          | running app + worker tier on this host                                                   | PASS        |
| P3-175 | Config validation rejects missing required settings before deployment          | tests/activepieces/deployment.test.ts           | running app + worker tier on this host                                                   | PASS        |
| P3-176 | Deployment uses the pinned digest and cannot silently pull a newer tag         | tests/activepieces/deployment.test.ts           | running app + worker tier on this host                                                   | PASS        |
| P3-177 | Deploy/scale/health/smoke scripts work from a clean shell                      | tests/activepieces/deployment.test.ts           | running app + worker tier on this host                                                   | PASS        |
| P3-178 | Phase 2 and 3 suites run in CI if a remote exists, else BLOCKED                | no automated test (see matrix)                  | a Git remote plus a CI runner                                                            | **BLOCKED** |
| P3-179 | A disposable stack is rebuilt from documented steps and the smoke suite re-run | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |
| P3-180 | All blockers, skipped tests and N/A tests appear in the final report           | manual procedure (see test-results.md evidence) | running app + worker tier on this host                                                   | PASS        |

## 8. Known flakiness sources (and how they are handled)

| Source                              | Handling                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Registry lag after scaling          | Poll until the expected slot count, with a bounded deadline                                                       |
| Healthcheck `start_period`          | Wait for `(healthy)` explicitly; never assume                                                                     |
| A previous test crashing a worker   | Each scaling test normalises the tier first                                                                       |
| Abandoned one-minute schedule flows | Suite disables what it creates in `afterAll`                                                                      |
| Manual Docker pause                 | Detected immediately; a paused engine is reported as an environment block, never as a test failure to work around |
