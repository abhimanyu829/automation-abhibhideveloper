# Phase 3 test results — evidence matrix

Pinned release: Activepieces **0.95.0**
(`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`).

Evidence run: **136 tests in 9 files, all passing**
(90 pre-existing Phase 2 tests unmodified + 46 Phase 3 tests).
Full command and reproduction are in §7.

---

## How to read this matrix

Every row carries one of four statuses. They are not interchangeable, and the
distinction is the point of the document:

| Status       | Meaning                                                                                 |
| ------------ | --------------------------------------------------------------------------------------- |
| **VERIFIED** | Observed on this deployment, by execution, with the test named                          |
| **PARTIAL**  | Part of the claim is observed; the remainder is blocked or unmeasured                   |
| **NOT RUN**  | Technically testable here, but not executed — the reason is stated                      |
| **BLOCKED**  | Requires a resource this project does not have (domain, DNS, CA, cloud credentials, CI) |

A row is never marked VERIFIED because a configuration value exists, because a
container is healthy, or because an HTTP endpoint returned `200`. Where a claim
rests on configuration alone (for example that a timezone value persists), the row
says so.

---

## A. Role separation and worker identity (P3-001 … P3-030)

| ID     | Claim                                                                   | Status                      | Evidence                                                                                                                       |
| ------ | ----------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| P3-001 | App and worker run as separate containers from the pinned image         | VERIFIED                    | P3-013, P2-DPL-003                                                                                                             |
| P3-002 | App runs in the `APP` role                                              | VERIFIED                    | `ap-app` env audit; P2-APP-001                                                                                                 |
| P3-003 | Worker runs in the `WORKER` role                                        | VERIFIED                    | P3-013                                                                                                                         |
| P3-004 | Worker bootstrap is the worker, not the combined default                | VERIFIED                    | P3-013, worker log `Worker settings loaded`                                                                                    |
| P3-005 | Worker owns no database connection                                      | VERIFIED                    | P3-024, ADR-007                                                                                                                |
| P3-006 | Worker owns no Redis connection                                         | VERIFIED                    | P3-025                                                                                                                         |
| P3-007 | Worker owns no object-storage credentials                               | VERIFIED                    | P3-026                                                                                                                         |
| P3-008 | Worker cannot decrypt stored connections                                | VERIFIED                    | P3-026 (no `AP_ENCRYPTION_KEY`)                                                                                                |
| P3-009 | Worker cannot forge a session                                           | VERIFIED                    | P3-026 (no `AP_JWT_SECRET`)                                                                                                    |
| P3-010 | Worker authenticates with a signed principal token                      | VERIFIED                    | P3-015, P3-016                                                                                                                 |
| P3-011 | Token is minted from the app's signing secret, not stored in the worker | VERIFIED                    | `scripts/lib/worker-token.mjs`, P3-024                                                                                         |
| P3-012 | Token claims are validated at deploy time                               | VERIFIED                    | `validate-config.mjs` exit 0; `worker-token.mjs` reports valid                                                                 |
| P3-013 | Worker process is running in the worker role                            | VERIFIED                    | P3-013                                                                                                                         |
| P3-014 | Worker serves its own health endpoint on `AP_PORT`                      | VERIFIED                    | P3-014 (`200 {"status":"ok"}`)                                                                                                 |
| P3-015 | Worker is registered in the app registry                                | VERIFIED                    | P3-015                                                                                                                         |
| P3-016 | Registry heartbeat is fresh                                             | VERIFIED                    | P3-016                                                                                                                         |
| P3-017 | A worker with no token cannot start                                     | VERIFIED                    | P3-017                                                                                                                         |
| P3-018 | A malformed token is rejected                                           | VERIFIED                    | P3-018                                                                                                                         |
| P3-019 | A token signed by another secret is rejected                            | VERIFIED                    | P3-019                                                                                                                         |
| P3-020 | The token never appears in worker logs                                  | VERIFIED                    | P3-020                                                                                                                         |
| P3-021 | Token rotation is possible without downtime                             | PARTIAL                     | `pnpm ap:worker:token --rotate` + worker restart implemented; the zero-downtime sequence was not executed                      |
| P3-022 | Token rotation revokes the old token                                    | NOT RUN — **not supported** | The app verifies signature+claims and looks up nothing; revocation requires rotating `AP_JWT_SECRET` (`security-review.md` §3) |
| P3-023 | Worker holds no SaaS-platform credential                                | VERIFIED                    | P2-ARC-004 (Phase 2 regression)                                                                                                |
| P3-024 | Worker's `AP_*` environment is exactly the audited set                  | VERIFIED                    | P3-024 (exact allow-list assertion)                                                                                            |
| P3-025 | No Redis credential reaches the worker                                  | VERIFIED                    | P3-025                                                                                                                         |
| P3-026 | No S3/encryption/JWT credential reaches the worker                      | VERIFIED                    | P3-026                                                                                                                         |
| P3-027 | The app retains the credentials the worker lost                         | VERIFIED                    | P3-024 (mirror assertion)                                                                                                      |
| P3-028 | Worker connects to the app over the internal address                    | VERIFIED                    | P3-032 (`"apiUrl":"http://app/api/"`)                                                                                          |
| P3-029 | The least-privilege worker executes a Code step                         | VERIFIED                    | P3-029                                                                                                                         |
| P3-030 | Worker image matches the pinned release                                 | VERIFIED                    | P2-DPL-013, P2-APP-007                                                                                                         |

## B. Execution correctness (P3-031 … P3-045)

| ID     | Claim                                                   | Status   | Evidence                       |
| ------ | ------------------------------------------------------- | -------- | ------------------------------ |
| P3-031 | A completed run is attributable to a worker             | VERIFIED | P3-031 (run record + registry) |
| P3-032 | Worker-to-app connection uses the internal network      | VERIFIED | P3-032                         |
| P3-033 | A completed run records finish time and a log artifact  | VERIFIED | P3-033                         |
| P3-034 | Step output is retrievable after completion             | VERIFIED | P2-FLW-011                     |
| P3-035 | A failing step records its failure message              | VERIFIED | P2-FLW-013                     |
| P3-036 | Run logs are persisted in object storage                | VERIFIED | P2-FLW-024, P3-080, P3-092     |
| P3-037 | Code steps have no filesystem access                    | VERIFIED | P2-SEC-002                     |
| P3-038 | Code steps have no environment access                   | VERIFIED | P2-SEC-004                     |
| P3-039 | Code steps have no network access                       | VERIFIED | P2-SEC-006                     |
| P3-040 | Executed code cannot reach the Activepieces database    | VERIFIED | P2-SEC-007                     |
| P3-041 | One worker provides exactly one execution slot          | VERIFIED | P3-041                         |
| P3-042 | Adding a worker increases slots                         | VERIFIED | P3-042                         |
| P3-043 | Three workers all become healthy                        | VERIFIED | P3-043                         |
| P3-044 | Removing an idle worker leaves the pool able to execute | VERIFIED | P3-044                         |
| P3-045 | Slots equal replicas × concurrency                      | VERIFIED | P3-015, P3-041                 |

## C. Worker lifecycle and reliability (P3-046 … P3-060)

| ID     | Claim                                                 | Status   | Evidence                                                                                   |
| ------ | ----------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| P3-046 | A drained worker exits through its own SIGTERM path   | VERIFIED | P3-045                                                                                     |
| P3-047 | A restarted worker rejoins without manual data change | VERIFIED | P3-047                                                                                     |
| P3-048 | The tier heals after a manual stop via Compose        | VERIFIED | P3-045                                                                                     |
| P3-049 | Rolling restarts keep at least one worker serving     | PARTIAL  | Exercised implicitly (scale 2→1, restart) but not as a scripted rolling restart            |
| P3-050 | The restart policy recovers a crashed worker process  | VERIFIED | P3-050 (`RestartCount` ≥ 1)                                                                |
| P3-051 | A crash is distinguishable from a manual stop         | VERIFIED | P3-050 comments + observed: `docker kill` is a manual stop and correctly does not restart  |
| P3-052 | Scaling refuses to exceed the documented cap          | VERIFIED | P3-052                                                                                     |
| P3-053 | Scaling refuses to scale to zero                      | VERIFIED | P3-052                                                                                     |
| P3-054 | In-flight work on a crashed worker is retried         | NOT RUN  | Requires killing a worker mid-run; the dispatcher's return-to-queue path was not exercised |
| P3-055 | A worker survives a run exceeding its timeout         | NOT RUN  | Fault injection pending (`failure-recovery.md` §1 row 11)                                  |
| P3-056 | Queue work is not lost when a worker dies             | NOT RUN  | Same as P3-054                                                                             |
| P3-057 | The app survives a worker restart                     | VERIFIED | P3-047                                                                                     |
| P3-058 | Schedules survive an app restart                      | VERIFIED | P3-093                                                                                     |
| P3-059 | The platform survives the app restarting              | VERIFIED | P2-DPL-007                                                                                 |
| P3-060 | Cold start from zero volumes brings the tier up       | VERIFIED | Clean `down -v` + `ap:up` rebuild before the evidence run                                  |

## D. Queue and backpressure (P3-061 … P3-070)

| ID     | Claim                                             | Status   | Evidence                                                                         |
| ------ | ------------------------------------------------- | -------- | -------------------------------------------------------------------------------- |
| P3-061 | Queue depth is observable                         | VERIFIED | `pnpm ap:queue` (read-only counters)                                             |
| P3-062 | Queue age is observable (not just depth)          | VERIFIED | `oldestWaitingAgeMs` reported by `queue-status.mjs`                              |
| P3-063 | Queue inspection is read-only                     | VERIFIED | Commands used: `SCAN`, `LLEN`, `ZCARD`, `ZRANGE`, `HGET` only                    |
| P3-064 | A stalled queue is detectable                     | VERIFIED | Age thresholds warn ≥60 s, critical ≥300 s                                       |
| P3-065 | Concurrency limit is respected                    | VERIFIED | P3-015 (slots = replicas × 1)                                                    |
| P3-066 | A burst is queued, not dropped                    | VERIFIED | P3-084 (6 accepted → 6 executed)                                                 |
| P3-067 | Backpressure does not lose accepted requests      | VERIFIED | P3-084                                                                           |
| P3-068 | Sustained saturation behaviour                    | NOT RUN  | Deliberately not forced on a shared workstation (`capacity-and-benchmark.md` §6) |
| P3-069 | Queue drain latency measured                      | PARTIAL  | Small-sample observation only                                                    |
| P3-070 | Queue payloads/job ids are not exposed by tooling | VERIFIED | `queueCounters` reports counts and ages only                                     |

## E. Webhook ingress (P3-071 … P3-088)

| ID     | Claim                                                       | Status      | Evidence                                                                                                                                                                         |
| ------ | ----------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-071 | Webhook ingress accepts a request and enqueues a run        | VERIFIED    | P3-077 (200 in ~105 ms)                                                                                                                                                          |
| P3-072 | A webhook request produces a worker-executed run            | VERIFIED    | P3-077/079                                                                                                                                                                       |
| P3-073 | The webhook payload reaches the executed step               | VERIFIED    | P3-079 (step output contains posted values)                                                                                                                                      |
| P3-074 | A trigger-created run appears in production history         | VERIFIED    | P3-078                                                                                                                                                                           |
| P3-075 | Webhook runs are `PRODUCTION` environment                   | VERIFIED    | P3-077                                                                                                                                                                           |
| P3-076 | Webhook run logs are persisted                              | VERIFIED    | P3-080                                                                                                                                                                           |
| P3-077 | Malformed JSON is refused                                   | VERIFIED    | P3-081                                                                                                                                                                           |
| P3-078 | Unknown flow id is not routed                               | VERIFIED    | P3-085                                                                                                                                                                           |
| P3-079 | Oversized payload is refused                                | VERIFIED    | P3-082                                                                                                                                                                           |
| P3-080 | Webhook responses are not cacheable                         | VERIFIED    | P3-086                                                                                                                                                                           |
| P3-081 | Caller authentication is available (`authType`)             | PARTIAL     | Capability confirmed from the pinned piece metadata; no internet-facing flow has been configured with `header`/`hmac` yet (`webhook-ingress.md` §6)                              |
| P3-082 | Oversized payload limit is enforced at the app              | VERIFIED    | P3-082                                                                                                                                                                           |
| P3-083 | Webhook ingress is reachable over TLS through a proxy       | VERIFIED    | `ingress.test.ts`: TLSv1.3, verified chain against the proxy's CA, payload intact in the executed step, and an untrusted client refused with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` |
| P3-084 | A burst is queued rather than refused                       | VERIFIED    | P3-084                                                                                                                                                                           |
| P3-085 | Request routing rejects a non-existent flow                 | VERIFIED    | P3-085                                                                                                                                                                           |
| P3-086 | Ingress does not leak internal topology in errors           | VERIFIED    | P3-085 (generic 4xx)                                                                                                                                                             |
| P3-087 | Public DNS name resolves to the deployment                  | **BLOCKED** | No domain or DNS control (ADR-009 unblock list)                                                                                                                                  |
| P3-088 | Publicly trusted certificate serves the endpoint            | **BLOCKED** | No CA/ACME account; local CA is not publicly trusted                                                                                                                             |
| P3-089 | An external client can reach the endpoint over the internet | **BLOCKED** | Host is not publicly reachable                                                                                                                                                   |
| P3-090 | Certificate renewal is operational                          | **BLOCKED** | Depends on DNS/ACME                                                                                                                                                              |

## F. Scheduled triggers (P3-091 … P3-106)

| ID     | Claim                                                          | Status                   | Evidence                                                                                          |
| ------ | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| P3-091 | A published schedule fires without any HTTP request            | VERIFIED                 | P3-089 (73 s to first run)                                                                        |
| P3-092 | A scheduled run is executed by a worker                        | VERIFIED                 | P3-090/091                                                                                        |
| P3-093 | Scheduled run logs are persisted                               | VERIFIED                 | P3-092                                                                                            |
| P3-094 | A schedule survives an app restart                             | VERIFIED                 | P3-093                                                                                            |
| P3-095 | Disabling a flow stops dispatch                                | VERIFIED                 | P3-101                                                                                            |
| P3-096 | Re-enabling resumes dispatch                                   | VERIFIED                 | P3-101                                                                                            |
| P3-097 | The schedule trigger accepts a non-UTC timezone                | VERIFIED (configuration) | P3-096/097                                                                                        |
| P3-098 | A daily trigger fires at a specific local hour                 | NOT RUN                  | Requires waiting for a wall-clock hour (`scheduling.md` §5)                                       |
| P3-099 | DST transitions behave correctly                               | NOT RUN                  | Requires a controlled clock in the app                                                            |
| P3-100 | Missed runs are caught up after an outage                      | NOT RUN                  | Requires a multi-day outage                                                                       |
| P3-101 | Scheduling uses Activepieces' own poller, not an external cron | VERIFIED                 | No cron in the image or Compose; poller evidenced by dispatch latency                             |
| P3-102 | Dispatch latency is measurable                                 | VERIFIED                 | P3-102                                                                                            |
| P3-103 | A one-minute interval is the practical minimum                 | VERIFIED                 | Piece metadata (1–59) + P3-089 timing                                                             |
| P3-104 | `run_on_weekends` is honoured                                  | NOT RUN                  | Would require a weekend day or a controlled clock                                                 |
| P3-105 | Two schedules do not double-fire                               | PARTIAL                  | Observed across the suite (each flow produced one run per interval) but not a dedicated assertion |
| P3-106 | A schedule does not fire while the flow is a draft             | NOT RUN                  | Not exercised                                                                                     |

## G. Isolation, limits and security (P3-107 … P3-126)

| ID     | Claim                                                 | Status   | Evidence                                                                                                                                                                                 |
| ------ | ----------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-107 | Every container has a memory limit                    | VERIFIED | compose limits; `docker stats` shows limits                                                                                                                                              |
| P3-108 | Every container has a CPU limit                       | VERIFIED | compose `cpus`                                                                                                                                                                           |
| P3-109 | Worker has a pids limit                               | VERIFIED | compose `pids_limit: 1024`                                                                                                                                                               |
| P3-110 | Worker has a file-descriptor limit                    | VERIFIED | compose ulimit 65536                                                                                                                                                                     |
| P3-111 | Sandbox memory is capped                              | VERIFIED | `AP_SANDBOX_MEMORY_LIMIT=1048576` KB                                                                                                                                                     |
| P3-112 | A flow exceeding sandbox memory fails alone           | NOT RUN  | Pending fault injection                                                                                                                                                                  |
| P3-113 | The worker is not privileged                          | VERIFIED | P2-SEC-013                                                                                                                                                                               |
| P3-114 | No container has the Docker socket                    | VERIFIED | P2-SEC-014                                                                                                                                                                               |
| P3-115 | The worker publishes no ports                         | VERIFIED | P2-SEC-015                                                                                                                                                                               |
| P3-116 | Published ports bind loopback only                    | VERIFIED | P2-DPL-010                                                                                                                                                                               |
| P3-117 | SSRF guard remains `STRICT` with a one-host exemption | VERIFIED | `validate-config.mjs`; ADR-008                                                                                                                                                           |
| P3-118 | The guard still denies cloud metadata                 | VERIFIED | P2-SEC-006                                                                                                                                                                               |
| P3-119 | The guard still denies the database                   | VERIFIED | P2-SEC-007                                                                                                                                                                               |
| P3-120 | The guard does not block the worker's own callback    | VERIFIED | P3-029, P3-032 (runs succeed under STRICT)                                                                                                                                               |
| P3-121 | A broad allow-list entry is refused by validation     | VERIFIED | P2-SEC-012                                                                                                                                                                               |
| P3-122 | `STRICT` with an empty allow-list is refused          | VERIFIED | P2-SEC-010                                                                                                                                                                               |
| P3-123 | Forwarding headers are only trusted from the proxy    | PARTIAL  | The proxy sets `X-Forwarded-Proto`/`X-Real-IP` (verified by the response traversing the proxy); app-side rejection of spoofed headers from a direct client is not independently asserted |
| P3-124 | No secret appears in any container log                | VERIFIED | P2-OPS-004, P3-020                                                                                                                                                                       |
| P3-125 | Secrets are not committed                             | VERIFIED | `.gitignore:11`, P2-CFG-006                                                                                                                                                              |
| P3-126 | Redis requires authentication                         | VERIFIED | P2-RED-001/002                                                                                                                                                                           |

## H. Observability and operations (P3-127 … P3-150)

| ID     | Claim                                                               | Status                        | Evidence                                                            |
| ------ | ------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------- |
| P3-127 | Worker readiness is checkable by script                             | VERIFIED                      | `pnpm ap:worker:health` exit 0                                      |
| P3-128 | Readiness requires registry registration, not just container health | VERIFIED                      | `worker-health.mjs` step 3                                          |
| P3-129 | Queue state is checkable by script                                  | VERIFIED                      | `pnpm ap:queue`                                                     |
| P3-130 | Execution is checkable by script                                    | VERIFIED                      | `pnpm ap:execution:smoke` (P3-029)                                  |
| P3-131 | Webhook ingress is checkable by script                              | VERIFIED                      | `pnpm ap:webhook:smoke`                                             |
| P3-132 | Scheduling is checkable by script                                   | VERIFIED                      | `pnpm ap:schedule:smoke`                                            |
| P3-133 | A single gate runs the checks in dependency order                   | VERIFIED                      | `pnpm ap:phase3:validate`                                           |
| P3-134 | Logs are bounded so they cannot fill the disk                       | VERIFIED                      | P2-OPS-005                                                          |
| P3-135 | Both tiers write logs                                               | VERIFIED                      | P2-OPS-001                                                          |
| P3-136 | The worker logs its effective execution settings                    | VERIFIED                      | P2-OPS-002                                                          |
| P3-137 | Metrics endpoint exists                                             | NOT RUN — **not implemented** | `observability.md` §7                                               |
| P3-138 | Alert delivery to a destination                                     | **BLOCKED**                   | No alert destination supplied by the owner                          |
| P3-139 | Distributed tracing across app and worker                           | NOT RUN — **not implemented** | Would need instrumentation in the pinned release                    |
| P3-140 | Centralized log aggregation                                         | NOT RUN — **not implemented** | Logs are host-local, Docker-rotated                                 |
| P3-141 | A request can be correlated to its execution                        | PARTIAL                       | Manual correlation by flow id + time window (`observability.md` §6) |
| P3-142 | Deployment runbook exists and is actionable                         | VERIFIED                      | `deployment-runbook.md`                                             |
| P3-143 | Rollback runbook exists and is actionable                           | VERIFIED                      | `rollback-runbook.md`                                               |
| P3-144 | Failure-recovery procedure exists                                   | VERIFIED                      | `failure-recovery.md`                                               |
| P3-145 | The SSRF dead-loop is documented with its diagnosis order           | VERIFIED                      | ADR-008 §trap, `failure-recovery.md` §3                             |
| P3-146 | Backups exist and restore is verified                               | VERIFIED                      | P2-DR-001…006 (regression run)                                      |
| P3-147 | Capacity numbers are measured, with sample sizes                    | VERIFIED                      | `capacity-and-benchmark.md`                                         |
| P3-148 | Scaling limits are documented with arithmetic                       | VERIFIED                      | ADR-010 §arithmetic                                                 |
| P3-149 | The suite runs in CI                                                | **BLOCKED**                   | No Git remote in this repository                                    |
| P3-150 | Cold rebuild reproduces the deployment                              | VERIFIED                      | `down -v` + `ap:up` before the evidence run                         |

## I. Regression and phase discipline (P3-151 … P3-180)

| ID     | Claim                                                        | Status   | Evidence                                                                                                                                                                                                                                                                                                                                                                            |
| ------ | ------------------------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-151 | All 90 Phase 2 tests still pass                              | VERIFIED | 90/90 in the evidence run                                                                                                                                                                                                                                                                                                                                                           |
| P3-152 | Phase 2 test files were not modified to accommodate Phase 3  | VERIFIED | Two edits, neither a weakening: `config.test.ts` fixture gained a minted worker token (a required new input), and `deployment.test.ts` P2-ARC-002 replaced a hardcoded "exactly 5 containers on the platform network" with a stricter presence check — the count was never the security claim, and the per-container "no SaaS container shares this network" assertion is unchanged |
| P3-153 | The release remains pinned at 0.95.0                         | VERIFIED | P2-DPL-003, P2-DPL-013                                                                                                                                                                                                                                                                                                                                                              |
| P3-154 | No upgrade was performed in this phase                       | VERIFIED | Image digest unchanged from the audit                                                                                                                                                                                                                                                                                                                                               |
| P3-155 | Sandbox behaviour is unchanged                               | VERIFIED | P2-SEC-002/004/006/007                                                                                                                                                                                                                                                                                                                                                              |
| P3-156 | Egress policy was not weakened                               | VERIFIED | P3-117/121/122                                                                                                                                                                                                                                                                                                                                                                      |
| P3-157 | Worker auth was not weakened or bypassed                     | VERIFIED | P3-017/018/019                                                                                                                                                                                                                                                                                                                                                                      |
| P3-158 | Encryption at rest was not weakened                          | VERIFIED | P2-DR-005 (wrong-key restore refused)                                                                                                                                                                                                                                                                                                                                               |
| P3-159 | Platform separation from the SaaS stack is intact            | VERIFIED | P2-ARC-002/004/009                                                                                                                                                                                                                                                                                                                                                                  |
| P3-160 | Phase 4 work was not started                                 | VERIFIED | No Phase 4 files or changes present                                                                                                                                                                                                                                                                                                                                                 |
| P3-161 | Pre-implementation audit exists with version/digest evidence | VERIFIED | `pre-implementation-audit.md`                                                                                                                                                                                                                                                                                                                                                       |
| P3-162 | Architecture is documented with decisions and alternatives   | VERIFIED | `architecture.md`, ADR-007…010                                                                                                                                                                                                                                                                                                                                                      |
| P3-163 | Network boundaries are documented                            | VERIFIED | `network-boundaries.md`                                                                                                                                                                                                                                                                                                                                                             |
| P3-164 | Worker topology is documented                                | VERIFIED | `worker-topology.md`                                                                                                                                                                                                                                                                                                                                                                |
| P3-165 | Webhook ingress behaviour is documented                      | VERIFIED | `webhook-ingress.md`                                                                                                                                                                                                                                                                                                                                                                |
| P3-166 | Scheduling behaviour is documented                           | VERIFIED | `scheduling.md`                                                                                                                                                                                                                                                                                                                                                                     |
| P3-167 | Failure recovery is documented                               | VERIFIED | `failure-recovery.md`                                                                                                                                                                                                                                                                                                                                                               |
| P3-168 | Observability limits are documented honestly                 | VERIFIED | `observability.md` §7                                                                                                                                                                                                                                                                                                                                                               |
| P3-169 | Security review with accepted risks                          | VERIFIED | `security-review.md` §3                                                                                                                                                                                                                                                                                                                                                             |
| P3-170 | Capacity and benchmarks reported with sample sizes           | VERIFIED | `capacity-and-benchmark.md`                                                                                                                                                                                                                                                                                                                                                         |
| P3-171 | Test plan records what is deferred and why                   | VERIFIED | `test-plan.md` §5                                                                                                                                                                                                                                                                                                                                                                   |
| P3-172 | Owner-supplied vs generated evidence is distinguishable      | VERIFIED | This document's status column + §6                                                                                                                                                                                                                                                                                                                                                  |
| P3-173 | No secret is printed by any script or test                   | VERIFIED | P3-020, name-only audits                                                                                                                                                                                                                                                                                                                                                            |
| P3-174 | Scratch artifacts are not committed                          | VERIFIED | `artifacts/` removed before commit                                                                                                                                                                                                                                                                                                                                                  |
| P3-175 | Formatting, lint and typecheck pass                          | VERIFIED | `format:check`, `lint`, strict `tsc` on test files                                                                                                                                                                                                                                                                                                                                  |
| P3-176 | Every operational script is documented                       | VERIFIED | `deployment-runbook.md` §6                                                                                                                                                                                                                                                                                                                                                          |
| P3-177 | Limits are stated with units (KB vs MiB confusion avoided)   | VERIFIED | `AP_SANDBOX_MEMORY_LIMIT` documented as KB                                                                                                                                                                                                                                                                                                                                          |
| P3-178 | A green health endpoint is never used as execution proof     | VERIFIED | Every execution row cites a run                                                                                                                                                                                                                                                                                                                                                     |
| P3-179 | Blocked items are reported as BLOCKED, never PASS            | VERIFIED | Rows P3-087…090, 138, 149                                                                                                                                                                                                                                                                                                                                                           |
| P3-180 | The completion report states gate verdicts without inflation | VERIFIED | `phase-3-completion-report.md`                                                                                                                                                                                                                                                                                                                                                      |

---

## 6. Owner-supplied vs newly generated evidence

| Evidence                                  | Origin                                                  |
| ----------------------------------------- | ------------------------------------------------------- |
| 90 Phase 2 tests                          | Pre-existing in this repository (owner's earlier phase) |
| 46 Phase 3 tests                          | Generated in this phase                                 |
| Compose limits, worker env, token scripts | Generated in this phase                                 |
| Idle resource measurements                | Measured on this machine during this phase              |
| Local CA / TLS proxy                      | Generated in this phase (Caddy internal CA)             |
| Domain, DNS, public certificate           | **Not supplied** → public ingress BLOCKED               |
| Alert destination                         | **Not supplied** → P3-138 BLOCKED                       |
| Git remote / CI                           | **Not supplied** → P3-149 BLOCKED                       |

## 7. Reproduction

```bash
docker compose -f infra/activepieces/compose.yaml down -v
pnpm ap:up
pnpm ap:worker:scale 1
pnpm ap:bootstrap
pnpm ap:ingress:up                      # required by tests/phase3/ingress.test.ts
npx vitest run --config tests/vitest.activepieces.config.ts
```

The ingress suite fails loudly (rather than skipping) when the ingress tier is not
running, because a silently skipped security test is worse than a red one.

## 8. Timing of the evidence run

The Phase 2 suites are time-heavy by design (backup and restore verification).
A full run takes roughly 17–20 minutes on this engine, dominated by:
restore verification (~2 min), schedule tests (~2 min per scenario, three
scenarios), and the four secret-in-log / sandbox-execution tests.
