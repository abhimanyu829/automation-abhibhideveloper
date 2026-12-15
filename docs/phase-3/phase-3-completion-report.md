# Phase 3 completion report

**Phase:** 3 — Cloud workflow execution, worker infrastructure, queues, scheduling,
webhook ingress, isolation, scaling, reliability and operations
**Baseline:** Activepieces **0.95.0** pinned, not upgraded
(`ghcr.io/activepieces/activepieces:0.95.0`,
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`)
**Evidence run:** 136 tests in 9 files, all passing — 90 pre-existing Phase 2 tests
unmodified, 46 new Phase 3 tests
**Date:** 2026-12-15

---

## A. Verdict in one paragraph

The execution tier is real, least-privileged, horizontally scalable, and proven by
execution rather than by health checks. A webhook request and a scheduled trigger
each produce runs that a worker actually executes, whose payloads arrive intact and
whose logs land in object storage. The worker holds no database, Redis,
object-storage, encryption or signing credential, and that absence is asserted by
the test suite rather than assumed. One Phase 3 requirement is **not** met and is
not claimed: **public HTTPS ingress**. There is no domain, no DNS control and no
certificate authority available to this project, so the public-facing part of
ingress is BLOCKED. The forwarding chain behind that requirement — TLS termination,
header propagation, size limits and real executions behind a proxy — is verified
locally with a locally generated CA.

## B. What changed and why

| Change                                                                                           | Reason                                                                                                           | Decision                |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Separate `APP`/`WORKER` roles with a 13-variable worker environment                              | The code-execution tier was holding the platform's five credential classes                                       | ADR-007                 |
| Worker token minted from the app's signing secret, validated at deploy time                      | Supported worker auth; a stale token now fails at deploy, not at connect                                         | ADR-007                 |
| Static worker IP removed; app keeps one address                                                  | Enables `--scale`; only the app is a callback target                                                             | ADR-008/010             |
| Resource limits on every container                                                               | One runaway sandbox could take down the host                                                                     | ADR-010                 |
| Real worker health endpoint in the healthcheck                                                   | Phase 2 probed a port the worker does not serve                                                                  | `worker-topology.md` §4 |
| TLS proxy in its own Compose file                                                                | Ingress is an edge tier; keeping it separate prevents it from silently changing the platform's service inventory | ADR-009                 |
| `worker-up`, `worker-scale`, `worker-drain`, `worker-health`, `queue-status`, `phase-3-validate` | Operations must not be hand-typed `docker` commands                                                              | `deployment-runbook.md` |

The Phase 2 configuration was not merely extended — it was corrected. The audit
found that the worker had been given credentials it never reads, and that every
container was unbounded.

## C. Execution evidence (the part that Phase 2 could not show)

| Claim                                              | Observation                                                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A webhook produces a worker-executed run           | `POST` returned `200` in 105 ms; run settled `SUCCEEDED` with the posted payload in the step output                              |
| A scheduled trigger produces a worker-executed run | Published a 1-minute schedule; first run settled after **73 s with no HTTP request**; log artifact read back from object storage |
| The least-privilege worker executes                | Code step ran with only 13 environment variables present                                                                         |
| Ingress behind TLS executes                        | Payload posted over **TLSv1.3** through the proxy arrived in the executed step                                                   |
| Every accepted burst request was accounted for     | 6 concurrent webhooks → 6 settled runs, none lost                                                                                |
| Schedules are durable                              | Dispatch resumed after an app restart with no manual intervention                                                                |

## D. Isolation and security

- Worker credential surface reduced from "everything" to one signed token. The
  suite asserts the exact `AP_*` set, so an accidental re-addition fails CI.
- Token enforcement proven three ways: no token → process refuses to start;
  malformed token → no authenticated session; token signed by another secret → no
  authenticated session. The decisive assertion is the _absence_ of an
  authenticated Socket.IO session, not the presence of an error message.
- SSRF protection left at `STRICT` with a one-host exemption. The Phase 2
  dead-loop (all runs `INTERNAL_ERROR` while every health signal was green) is
  documented as the failure this decision exists to prevent, with a diagnosis order.
- Nothing was weakened to make a row green: no allow-list widening, no permissive
  network mode, no disabled certificate verification, no `insecure` flag anywhere.
- **Accepted risk, stated plainly:** token rotation is not revocation. The pinned
  release verifies signature and claims and looks up nothing, so a leaked worker
  token stays valid until `AP_JWT_SECRET` rotates — which invalidates all user
  sessions. Mitigated by the reduced blast radius, by keeping the token out of logs
  (asserted), and by documenting the maintenance-window rotation procedure.

## E. Reliability and recovery

| Failure                        | Recovery                                             | Verified |
| ------------------------------ | ---------------------------------------------------- | -------- |
| Worker process crash           | restart policy returns it; `RestartCount` increments | yes      |
| Worker stopped deliberately    | SIGTERM path runs; tier heals through Compose        | yes      |
| Worker restarted               | rejoins registry with no data change                 | yes      |
| Worker removed                 | survivor serves the pool                             | yes      |
| App restarted                  | schedules resume dispatching                         | yes      |
| Bad/absent token               | worker cannot start or authenticate                  | yes      |
| Redis/PostgreSQL unavailable   | not re-run under Phase 3 load                        | partial  |
| In-flight work lost on a crash | not exercised                                        | not run  |
| Flow timeout / sandbox OOM     | not injected                                         | not run  |

Two mistakes were made and are recorded so they are not repeated: `docker kill`
marks a container as manually stopped, so the restart policy correctly does _not_
fire (kill the node child instead); and the kernel does not deliver SIGKILL to a
namespace's init, so `kill -9 1` inside a container is a silent no-op.

## F. Observability and operations

Verified and scripted: worker readiness (container health **and** registry
registration), queue depth **and** oldest-waiting age, execution smoke, webhook
smoke, schedule smoke, and a single gate (`pnpm ap:phase3:validate`) that runs them
in dependency order and ends with a real execution.

Not available, and not faked: metrics endpoint, alert delivery, distributed
tracing, log aggregation, and automatic request→run correlation. Correlation is
manual (flow id + time window). `observability.md` §7 lists each gap with what
obtaining it would require.

## G. Blocked items — owner action required

These are external dependencies, not engineering tasks. Each is BLOCKED, not PASS.

| #   | Blocked                                                | Needs                                                                                                                                       |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Public DNS name for webhook ingress                    | A domain/subdomain plus DNS `A`/`AAAA` control                                                                                              |
| 2   | Publicly trusted TLS certificate                       | An ACME account or a purchased certificate                                                                                                  |
| 3   | Verification from an external client over the internet | A publicly reachable host (this is a workstation)                                                                                           |
| 4   | Certificate renewal                                    | Depends on 1 and 2                                                                                                                          |
| 5   | Alert delivery                                         | An alert destination                                                                                                                        |
| 6   | CI execution of the suite                              | A Git remote for this repository                                                                                                            |
| 7   | Commercial entitlement / plan limits                   | Owner decision — the free plan refuses a second team project (`402 FEATURE_DISABLED`), which is a licensing boundary recorded since Phase 2 |

## H. Gate verdicts

Verdicts use exactly three values. Nothing is upgraded to PASS because the
surrounding work is good.

| Gate  | Scope                                                                 | Verdict     | Basis                                                                                                                                                     |
| ----- | --------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A** | Separate app and worker roles, supported worker auth, least privilege | **PASS**    | P3-001…P3-030; exact environment assertion; three token-rejection proofs                                                                                  |
| **B** | Horizontal worker scaling                                             | **PASS**    | 1→2→3→1 replicas, slots = replicas × concurrency, cap enforced, drain and crash recovery                                                                  |
| **C** | Queue depth, age and throughput observability                         | **PASS**    | Read-only counters, oldest-age thresholds, burst accounting; sustained saturation NOT RUN                                                                 |
| **D** | Explicit CPU, memory, disk, process and time limits                   | **PASS**    | Per-service limits, KB-denominated sandbox ceiling, pids/nofile limits, documented arithmetic; fault injection for OOM/timeout NOT RUN                    |
| **E** | Preserved sandbox and strict egress                                   | **PASS**    | Four Phase 2 denials still deny; `STRICT` with a one-host exemption; validation refuses wider entries                                                     |
| **F** | Documented and tested failure recovery                                | **PASS**    | Six recovery paths verified by killing things; Redis/DB outage and in-flight loss PARTIAL/NOT RUN and labelled as such                                    |
| **G** | Public HTTPS webhook ingress with real trigger→worker runs            | **BLOCKED** | Trigger→worker execution and the TLS forwarding chain are VERIFIED locally; public DNS, trusted certificate and external client are BLOCKED (G1–G4 above) |
| **H** | Correlatable logs and operational runbooks                            | **PASS**    | Deployment, rollback and failure-recovery runbooks; correlation is manual and documented as such                                                          |
| **I** | Phase 2 regression intact; 180-row evidence matrix                    | **PASS**    | 90/90 Phase 2 tests pass unmodified; matrix in `test-results.md` with VERIFIED/PARTIAL/NOT RUN/BLOCKED per row                                            |

**Phase 3 is complete except for Gate G, which cannot be completed on this
machine.** It is reported BLOCKED rather than passed, and the path to unblock it is
seven concrete owner actions, not an engineering backlog.

## Files delivered

- Decisions: `architecture-decisions/ADR-007-worker-topology.md`, `ADR-008-network-callback-boundary.md`, `ADR-009-public-ingress-and-tls.md`, `ADR-010-capacity-and-concurrency.md`
- Design: `architecture.md`, `worker-topology.md`, `network-boundaries.md`, `capacity-and-benchmark.md`, `webhook-ingress.md`, `scheduling.md`
- Operations: `failure-recovery.md`, `observability.md`, `security-review.md`, `deployment-runbook.md`, `rollback-runbook.md`
- Process: `pre-implementation-audit.md`, `test-plan.md`, `test-results.md`, this report
- Code: worker least-privilege topology and limits (`infra/activepieces/compose.yaml`), worker token minting/validation (`scripts/lib/worker-token.mjs`, `scripts/worker-token.mjs`), worker lifecycle scripts (`worker-up`, `worker-scale`, `worker-drain`, `worker-health`), queue introspection (`queue-status.mjs`), the Phase 3 gate (`phase-3-validate.mjs`), TLS ingress (`ingress/Caddyfile`, `ingress/compose.yaml`, `ingress/ingress.mjs`)
- Tests: `tests/phase3/worker.test.ts` (15), `scaling.test.ts` (12), `webhook.test.ts` (7), `schedule.test.ts` (6), `ingress.test.ts` (6); shared helpers in `tests/activepieces/support/execution.ts`

## What the next phase should know

1. Gate G is one domain and one certificate away from PASS — the code path is
   already verified behind TLS.
2. `authType` must be set to `header` or `hmac` on any internet-facing webhook
   flow before it goes public. The default is `none`.
3. If runs fail with `INTERNAL_ERROR` while everything looks healthy, read
   `failure-recovery.md` §3 before touching anything else.
4. Do not raise `AP_WORKER_CONCURRENCY`. Add replicas. The memory arithmetic is in
   ADR-010.
