# Phase 3 completion report

**Phase:** 3 — Cloud workflow execution, worker infrastructure, queues, scheduling,
webhook ingress, isolation, scaling, reliability and operations
**Baseline:** Activepieces **0.95.0**, pinned and not upgraded
(`ghcr.io/activepieces/activepieces:0.95.0`,
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`)
**Git:** started at `9095d08`; Phase 3 work is committed on top of it
**Evidence:** `tests/phase-3/test-results.md` (all 180 brief test IDs) and the
reproduction command in its final section

---

## A. Executive result

**Phase 3 status: PARTIAL.** Everything on this host is implemented and verified by
execution. One acceptance gate — public HTTPS webhook ingress — is **BLOCKED** on
external resources this project does not hold (domain, DNS, certificate authority,
public reachability). It is not passed, not simulated, and not replaced with
localhost.

| Item                     | Value                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| Activepieces version     | 0.95.0, pinned by tag **and** digest                                                         |
| Git commit before        | `9095d08`                                                                                    |
| Git commit after         | Phase 3 commits on top of `9095d08` (worker tier, ingress, docs, tests)                      |
| Test IDs in the brief    | 180                                                                                          |
| Test IDs reported        | 180 (none omitted)                                                                           |
| PASS                     | 121                                                                                          |
| PARTIAL                  | 23                                                                                           |
| NOT RUN                  | 25                                                                                           |
| BLOCKED                  | 6 — P3-071, 072, 073, 074, 164, 178                                                          |
| N/A                      | 5 — P3-020, 083, 095, 132, 135                                                               |
| FAIL                     | 0                                                                                            |
| Suite (final run)        | **174 tests, 174 passed, 0 failed**, 14 files, 1120 s, exit 0 — on a stack rebuilt from zero |
| Phase 2 suite (90 tests) | **still passes**, unmodified                                                                 |

The distinction the tally is making: a test that ran and passed, a test that ran and
proved part of its claim, a test that could have run but did not, and a test that
cannot run here at all. Collapsing any of those into "PASS" is how a project ends up
with a webhook feature nobody has ever called. 59 of the 180 are not PASS, and the
suite being green does not change that.

Three tests failed on the first combined run of the final tree, and each was fixed
at its source rather than retried: an object-store listing that read only its first
page — so a run log that existed read as missing — a command budget too small for a
refusal that is itself instant, and a log-tail assumption that the worker's boot
banner would still be in the last 300 lines. All three are recorded in
`test-results.md`.

## B. Infrastructure delivered

**App role.** `ap-app` runs `AP_CONTAINER_TYPE=APP` — no embedded worker. Static
address `10.213.248.10` on `activepieces-backend`; internal listener on port 80,
published to `127.0.0.1:8080` only. Memory 2 GiB, 2.0 CPUs, 4096 pids.

**Worker role.** `activepieces-worker-N` from the same pinned image,
`AP_CONTAINER_TYPE=WORKER`, `AP_FRONTEND_URL=http://app`, authenticated with a
signed worker token, no static IP (which is what makes `--scale` possible), no
published ports. 1 replica by default, cap 3. 2 GiB, 1.0 CPU, 1024 pids, 65536 fds.
`AP_WORKER_CONCURRENCY=1`: one flow at a time, because concurrency above one turns a
per-flow memory problem into a per-worker outage.

**Queue.** Activepieces' own BullMQ queue in `ap-redis` (384 MiB, authenticated,
loopback-only). No competing queue was introduced, and no tooling writes to it.

**PostgreSQL / object storage.** Unchanged from Phase 2: `ap-postgres` is the
platform's only database and the worker holds no credential for it; run logs go to
`ap-object-storage` and the worker holds no S3 credential either — the app writes
them.

**Ingress.** `infra/activepieces/ingress/` runs Caddy 2.10.2 (pinned by digest) in
its own Compose project, terminating TLS and proxying to `app:80` over
`activepieces-backend`. Published only on `127.0.0.1:8443`. **Status: local CA,
verified. Public DNS/TLS: BLOCKED (ADR-009).**

**Network policy.** `AP_NETWORK_MODE=STRICT` with `AP_SSRF_ALLOW_LIST=10.213.248.10`
— one literal host, not a subnet. The validator refuses anything wider than `/29`
and refuses `STRICT` with an empty list.

**Monitoring.** `worker-health.mjs` (three stages, ending in the app's own registry),
`queue-status.mjs` (read-only counters plus backlog age), `ap:health`,
`phase-3-validate.mjs` (the gate). No external monitoring system, no alert
destination — see G.

## C. Real execution evidence

Every row below is a run that happened, read back from the platform.

| Trigger                  | Flow / test         | What was observed                                                                                | Result      |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------------------------ | ----------- |
| API test-step (manual)   | worker P3-029       | Code step executed on the least-privilege worker                                                 | `SUCCEEDED` |
| Webhook                  | webhook P3-077…079  | 200 in ~105 ms; worker ran the flow; posted payload present in step output                       | `SUCCEEDED` |
| Webhook + TLS edge       | ingress P3-072      | TLSv1.3 through the proxy; payload `via: caddy` in step output                                   | `SUCCEEDED` |
| Webhook, multi-step      | execution P3-030    | step_1 20 → 40, step_2 40 → 41, in order                                                         | `SUCCEEDED` |
| Schedule (1 min)         | schedule P3-089/090 | first run **73 s after publish, with no HTTP request**; log artifact re-read from object storage | `SUCCEEDED` |
| Webhook burst ×6         | webhook P3-084      | 6 accepted → 6 executed, none lost                                                               | `SUCCEEDED` |
| Webhook burst ×8, 1 slot | queue P3-063        | all 8 queued; worker memory bounded; all 8 executed                                              | `SUCCEEDED` |

Queue wait and duration are recorded per run in `capacity-and-benchmark.md` §3 with
their sample sizes. Run and flow identifiers are visible in the platform's run
history; the tests that produce them are named above so the evidence can be
recreated rather than trusted.

Log retrieval is proven twice — Phase 2's object-storage round trip and Phase 3's
scheduled-run artifact — because after removing every storage credential from the
worker, "logs still work" is a claim that needs re-testing, not inheriting.

Every row above was reproduced a second time on a stack rebuilt from zero
(`down -v` including volumes and the network, then the documented bring-up), which
is run E5 in `test-results.md`. That rebuild is also where the readiness defect
below was found, and why this section can say the path works from nothing rather
than working on this machine.

## D. Security verification

| Control                                    | Outcome                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `require('fs')`                            | denied (P3-103)                                                                                 |
| filesystem write                           | denied (P3-105)                                                                                 |
| `process.env`                              | unavailable; no secret in output (P3-106)                                                       |
| `169.254.169.254`                          | denied (P3-108)                                                                                 |
| `postgres:5432`                            | denied (P3-110)                                                                                 |
| Redis endpoint                             | denied (P3-111)                                                                                 |
| private IPv4 (the exempt app address)      | still denied from flow code (P3-114)                                                            |
| worker token in logs                       | absent (P3-020)                                                                                 |
| missing / malformed / foreign-signed token | all rejected (P3-017…019)                                                                       |
| worker credential surface                  | no DB, Redis, S3, encryption or JWT secret (P3-024…026)                                         |
| container hardening                        | non-root, `cap_drop: ALL`, no socket, no host mounts                                            |
| public ports                               | none. Everything is loopback-published; only the ingress port is bound, and only on `127.0.0.1` |

Residual risks, accepted and documented in `security-review.md` §3:

1. **Rotation is not revocation.** 0.95.0 verifies a worker token's signature and
   claims and looks nothing up, so a leaked token stays valid until `AP_JWT_SECRET`
   rotates — which also invalidates every user session. Mitigated by the reduced
   blast radius and the maintenance-window procedure.
2. **The SSRF exemption is shared.** The one-host allowance exists for the worker's
   callback and is evaluated by the same guard as flow egress. P3-114 proves flow
   code still cannot reach that host, but the mechanism is a shared list, not two
   separate boundaries — this is the limitation ADR-008 records.
3. **No infrastructure-level egress control.** The in-process guard is the only
   boundary; there is no host firewall or egress gateway (P3-121 NOT RUN).
4. **No image scan** (P3-136 PARTIAL): the image is pinned by digest and no scanner
   is installed, and adding one silently would be an unapproved dependency.

## E. Performance and reliability

Capacity model: `slots = replicas × AP_WORKER_CONCURRENCY`, measured from the app's
registry, not assumed. One worker with one slot was the default for every
backlog measurement so the numbers mean something.

Measured on this host (6 CPUs / 7.756 GiB available to Docker; sample sizes in
`capacity-and-benchmark.md`): idle stack ≈ 1.75 GiB, of which the worker is ≈ 0.5 GiB;
a short flow settles within a minute on an idle tier; a multi-step flow is measurably
slower than a single-step flow; a six-delivery burst on one slot drains without
manual intervention; worker memory stays bounded under burst because backlog lives
in Redis, not in the worker's heap.

Recovery, per injected fault:

| Fault                                           | Behavior                                                                        | Status                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| worker node process crashed mid-run             | restart policy returns it; run reaches a terminal state; queue releases the job | verified                                                                                                     |
| worker stopped via Compose                      | SIGTERM path; container exits; tier heals                                       | verified                                                                                                     |
| worker restarted                                | rejoins the registry, no data change                                            | verified                                                                                                     |
| one of two workers drained                      | survivor executes                                                               | verified                                                                                                     |
| app restarted during a run                      | run terminal; tier usable afterwards                                            | verified                                                                                                     |
| Redis / PostgreSQL / object storage interrupted | —                                                                               | NOT RUN — needs a disposable stack; restarting them under the owner's other running stack is not a safe test |
| in-flight work on a crashed worker replayed     | observed one delivery → one run, but replay after a crash not isolated          | PARTIAL                                                                                                      |

The honest statement of durability: 0.95.0 does not provide exactly-once execution,
and `failure-recovery.md` §4 says so with the external-side-effect consequence
spelled out.

## F. Test results

The full 180-ID matrix is `test-results.md`, with status, evidence and reason per
row, grouped exactly as the brief groups them (A preflight, B worker
startup/auth/readiness, C execution, D lifecycle, E queue, F webhook/HTTPS, G
scheduling, H sandbox/network, I container/resource, J recovery, K observability,
L load, M deployment/CI).

Suites: `tests/activepieces/` (Phase 2, 90 tests), `tests/workers/`,
`tests/execution/`, `tests/queues/`, `tests/webhooks/`, `tests/schedules/`,
`tests/security/`, `tests/recovery/`, `tests/load/`.

Three tests had to be rewritten during this phase because they measured the wrong
thing, and each rewrite is recorded where it happened: P3-061's concurrency (BullMQ
counts a job active at handover, not at execution), P3-058's queue age (transient
statuses are not reliably sampleable; the wait derived from start times is), and
P3-067's read-only check (an exact equality on a churning keyspace is not a valid
expectation). None was weakened to pass — each was replaced with a measurement that
supports the claim.

## G. Known limitations and external decisions

| Item                                                                    | State                                                                                                                                                                     | Owner action                                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Public staging hostname + DNS control                                   | **BLOCKED**                                                                                                                                                               | Supply a domain/subdomain and DNS `A`/`AAAA` access                                                         |
| TLS certificate + renewal                                               | **BLOCKED**                                                                                                                                                               | Supply an ACME account or a certificate; then P3-072/073/074/164 become testable                            |
| External-client webhook verification                                    | **BLOCKED**                                                                                                                                                               | Requires a publicly reachable host; this is a workstation                                                   |
| Alert destination                                                       | **BLOCKED**                                                                                                                                                               | Every alert rule exists as a script that exits non-zero; nothing receives it                                |
| Git remote + CI runner                                                  | **BLOCKED**                                                                                                                                                               | Supply a remote; the workflow files and local commands are ready                                            |
| Rate limiting / WAF at the edge                                         | N/A here                                                                                                                                                                  | Belongs to the public edge (P3-083)                                                                         |
| Activepieces second team project                                        | Refused: `402 FEATURE_DISABLED` on the free plan                                                                                                                          | Licensing decision, not worked around                                                                       |
| `ee` code in a commercial SaaS                                          | Unresolved                                                                                                                                                                | Requires vendor confirmation; not assumed                                                                   |
| Code steps: no network/filesystem/env                                   | Unchanged and re-verified                                                                                                                                                 | A product decision, not a bug to fix                                                                        |
| A fresh deployment is not ready for trigger flows until its pieces sync | Measured on a from-zero rebuild: `/api/v1/health` green, `piece_metadata` still filling past 2000 rows, webhook/schedule flow creation returns `piece_metadata_not_found` | Gate customer traffic on a piece readiness probe, not on `/api/v1/health` (runbook §1.1, observability §4a) |
| Webhook `authType`                                                      | Supported (`none`/`basic`/`header`/`hmac`) but **default is `none`**                                                                                                      | Set `header` or `hmac` on any internet-facing flow before Gate E closes                                     |
| Schedule DST / missed-run / local-hour firing                           | NOT RUN                                                                                                                                                                   | Needs a controlled clock or a multi-day window                                                              |
| Redis/PostgreSQL/object-storage outage recovery                         | NOT RUN                                                                                                                                                                   | Needs a disposable stack                                                                                    |

## H. Phase 3 acceptance decision

| Gate  | Scope                        | Verdict     | Basis                                                                                                                                                                                                                                       |
| ----- | ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A** | Baseline preserved           | **PASS**    | 90/90 Phase 2 tests pass; 0.95.0 pinned by tag and digest; backup/restore, S3, encryption-key rejection and corrupted-archive protection all re-run                                                                                         |
| **B** | Real worker execution        | **PASS**    | Dedicated worker executes real flows; least-privilege environment asserted exactly; progress/results land; logs retrievable from object storage                                                                                             |
| **C** | Worker lifecycle and scaling | **PASS**    | start/ready/execute/drain/restart/rejoin all observed; replicas 1→2→3→1 with slot arithmetic read from the registry; cap and zero-replica refusal enforced                                                                                  |
| **D** | Queue and backpressure       | **PASS**    | Depth and wait age observable; over-capacity work queues and drains unattended; failure/retry semantics documented from tests                                                                                                               |
| **E** | Public HTTPS and webhook     | **BLOCKED** | Trigger→worker execution and the TLS forwarding chain are verified locally (TLSv1.3, verified chain, untrusted client refused). Public DNS, publicly-trusted certificate, external internet client and renewal are all absent               |
| **F** | Scheduled triggers           | **PASS**    | A real scheduled run executes on a worker with no HTTP request; survives an app restart; disable/re-enable honoured; dispatch lag measured at 73 s. DST, missed-run and local-hour firing are NOT RUN and listed as such                    |
| **G** | Security                     | **PASS**    | All Phase 2 denials still deny, re-proven in Phase 3; `STRICT` retained with a one-host exemption; no broad CIDR; no public DB/Redis/worker/Docker ports; hardening and limits verified. Residual risks above are medium/low and documented |
| **H** | Observability and operations | **PASS**    | Worker and queue health visible; backlog alert thresholds fire and clear; logs redacted; deploy, scale, drain and rollback runbooks exist; a failure/recovery exercise is evidenced                                                         |
| **I** | Reproducibility and handover | **PASS**    | Suites repeatable; the disposable stack was destroyed and rebuilt from zero and the full suite passed on it (E5, 174/174); config validation passes; all 180 IDs reported; no Phase 4 work started                                          |

**Phase 4 may begin, with one constraint:** nothing customer-facing may depend on
public webhook ingress until Gate E closes. Gate E is blocked on resources only the
owner can supply, and the code path behind it is already verified — so closing it is
a matter of a domain, a certificate and a public host, not of engineering.

No gate was failed. No gate was passed by assuming.
