# Phase 3 architecture — the execution tier

What Phase 3 is, what it changed, and why each change is where it is. Read with
ADR-007…ADR-010, which record the individual decisions and their alternatives.

Pinned release: Activepieces **0.95.0**
(`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`) — no
upgrade, deliberately. Everything below was verified against that digest's own
source, not against a later release's documentation.

---

## 1. Shape

```
                        ┌─────────────┐
   client ──HTTPS─────► │ reverse     │  TLS termination, header trust,
                         │ proxy       │  size + rate limits (ADR-009)
                         └──────┬──────┘
                                │ HTTP (internal)
                         ┌──────▼───────────────────────┐
                         │ app — control plane          │
                         │ · HTTP API, auth, flows      │
                         │ · BullMQ queue ownership     │
                         │ · webhook ingress            │
                         │ · trigger polling (schedules)│
                         │ · holds ALL credentials      │
                         └──┬────────┬────────┬─────────┘
                            │        │        │
              ┌─────────────▼──┐ ┌───▼─────┐ ┌▼──────────────┐
              │ postgres       │ │ redis   │ │ object storage│
              │ (state)        │ │ (queue) │ │ (run logs)    │
              └────────────────┘ └─────────┘ └───────────────┘

                         ┌──────────────────────────────┐
                         │ worker × N — execution plane │
                         │ · socket.io to the app       │
                         │ · NO db/redis/s3/keys        │
                         │ · sandbox per execution      │
                         └──────────────────────────────┘
```

The single most important line in that diagram is the absent arrow: **no worker
touches state**. The app owns state and pushes jobs; workers execute and report.

## 2. Phase 2 → Phase 3 changes

| Change                                                                        | Why                                                         | Decision                |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------- |
| Separate `APP` and `WORKER` roles from one image                              | Independent scaling; control plane survives a worker crash  | ADR-007                 |
| Worker reduced to 13 variables, all five credential classes removed           | The code-execution tier should not hold the platform's keys | ADR-007                 |
| `AP_WORKER_TOKEN` minted from `AP_JWT_SECRET` and validated at deploy time    | Supported worker auth; fails at deploy, not at connect      | ADR-007                 |
| Static worker IP removed; app keeps a static address                          | Workers must be scalable; only the app is a callback target | ADR-008, ADR-010        |
| Explicit CPU/memory/pids/nofile limits on every container                     | One runaway sandbox could take down the host                | ADR-010                 |
| Worker healthcheck pointed at the real endpoint (`/api/v1/health` on port 80) | The Phase 2 probe used a port the worker does not serve     | `worker-topology.md` §4 |
| `worker-scale` / `worker-token` scripts; queue + roster introspection helpers | Operations must not be hand-typed `docker` invocations      | §4                      |

## 3. Request and execution paths

**Webhook ingress**

```
client → proxy(TLS) → app POST /api/v1/webhooks/{flowId}
       → app validates trigger auth (authType) and payload size
       → app enqueues BullMQ job
       → app pushes job to a connected worker over socket.io
       → worker runs the flow in a sandbox, reporting progress to the app
       → app persists run + uploads log artifact to object storage
```

The client gets `200` at the enqueue step, not at completion. Everything a
verification does therefore has to look at the _run_, which is why
`webhook-ingress.md` §3 asserts step output rather than the status code.

**Scheduled trigger**

```
app poller (every AP_TRIGGER_DEFAULT_POLL_INTERVAL)
    → evaluates due POLLING triggers (schedule piece)
    → enqueues + dispatches exactly like a webhook run
```

There is no second scheduler. No cron runs outside Activepieces.

## 4. Operational surface added in Phase 3

| Script                            | Purpose                                  | Fails when                                                 |
| --------------------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| `scripts/worker-scale.mjs`        | report / set replicas, refuse overcommit | requested replicas exceed the cap, or health never arrives |
| `scripts/worker-token.mjs`        | verify or rotate the worker token        | claims/signature invalid                                   |
| `queueCounters()` (test support)  | read-only queue depth + oldest age       | reports `keysScanned: 0` instead of pretending idle        |
| `workerEnvAudit()` (test support) | environment variable _names_ per worker  | a forbidden credential appears                             |

All three treat "the command succeeded" as insufficient and re-read state.

## 5. Trust boundaries

Summarized here, detailed in `network-boundaries.md`:

1. **Internet → proxy**: TLS, size limits, rate limits.
2. **Proxy → app**: forwarding headers trusted only from the proxy.
3. **App → worker**: authenticated socket, one credential, no state access.
4. **Worker → sandbox**: no network, no filesystem, no environment.
5. **Executed code → internal services**: SSRF guard, one exempted callback host.

Boundary 5 is the one with an exemption, and it exists because the worker must
report progress. ADR-008 records what it still denies, and every one of those
denials is a regression test.

## 6. What Phase 3 does not include

- No upgrade of Activepieces (pinned; Phase 4 concern at the earliest).
- No metrics/tracing backend — `observability.md` §7 lists the gap honestly.
- No public DNS/TLS — blocked on owner-supplied domain and certificate (ADR-009).
- No multi-region, no HA database, no external queue.
- No billing, multi-tenant isolation work beyond what Phase 2 established.

## 7. Reading order for a new engineer

1. `pre-implementation-audit.md` — what existed before, with measurements.
2. ADR-007 → ADR-008 → ADR-010 → ADR-009 — the decisions and their costs.
3. `worker-topology.md` — how the worker is configured and operated.
4. `webhook-ingress.md` and `scheduling.md` — the two ways work arrives.
5. `failure-recovery.md` — what breaks and what to do.
6. `test-results.md` — what is actually proven, including what is not.
