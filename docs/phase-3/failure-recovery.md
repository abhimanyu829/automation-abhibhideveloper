# Failure recovery

Failure modes of the execution tier, what actually happens, and the procedure.
Every recovery claim marked **VERIFIED** was observed by killing something and
watching what came back — not by reading a restart policy.

Companion: `worker-topology.md` §6, `observability.md`, ADR-008.

---

## 1. Recovery matrix

| #   | Failure                                              | Detected by                                      | Actual behaviour                                                                                                 | Status                                                                                                                         |
| --- | ---------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Worker process crashes                               | container exits non-zero, healthcheck fails      | `unless-stopped` restart policy brings it back; `RestartCount` increments; re-registers with the app             | **VERIFIED** (P3-050)                                                                                                          |
| 2   | Worker container stopped deliberately                | `docker stop`                                    | SIGTERM path runs, container exits, tier heals through Compose                                                   | **VERIFIED** (P3-045)                                                                                                          |
| 3   | Worker restarted in place                            | `docker restart`                                 | Rejoins registry, no manual data change                                                                          | **VERIFIED** (P3-047)                                                                                                          |
| 4   | Worker removed (scale down)                          | slot count drops                                 | Survivor serves the pool                                                                                         | **VERIFIED** (P3-044)                                                                                                          |
| 5   | App restarts                                         | app healthcheck                                  | Schedules resume dispatching; workers reconnect                                                                  | **VERIFIED** (P3-093)                                                                                                          |
| 6   | Worker started with no token                         | process throws at boot                           | Container exits non-zero; never registers                                                                        | **VERIFIED** (P3-017)                                                                                                          |
| 7   | Worker started with a malformed token                | handshake rejected                               | No authenticated session, never registers                                                                        | **VERIFIED** (P3-018)                                                                                                          |
| 8   | Worker started with a token signed by another secret | handshake rejected                               | No authenticated session, never registers                                                                        | **VERIFIED** (P3-019)                                                                                                          |
| 9   | Redis unavailable                                    | app errors, queue unavailable                    | Queue operations fail; runs are not accepted. Recovery requires Redis back; in-flight jobs are retried by BullMQ | **PARTIAL** — restart behaviour verified in Phase 2 recovery tests, not re-run under Phase 3 load                              |
| 10  | PostgreSQL unavailable                               | app errors on read/write                         | App becomes unavailable; worker keeps its connection to the app but has nothing to execute                       | **PARTIAL** — see row 9                                                                                                        |
| 11  | Flow exceeds its timeout                             | run marked failed                                | Run recorded as failed with a timeout; slot released                                                             | **NOT RUN as a Phase 3 fault injection** — the sandbox and timeout limits are configured, the injected-timeout test is pending |
| 12  | Worker OOM-killed under memory pressure              | container exits 137                              | Restart policy brings it back; the run in flight is lost and recorded as failed                                  | **NOT RUN** — deliberately not forced, because forcing a host-wide OOM risks unrelated stacks                                  |
| 13  | Sandbox memory limit exceeded by a flow              | sandbox terminates                               | The _flow_ fails; the worker survives, because the limit is per sandbox                                          | **NOT RUN** — pending                                                                                                          |
| 14  | Queue depth grows without bound                      | queue counters                                   | Backpressure: webhook requests still return `200` and runs queue                                                 | **VERIFIED at small scale** (P3-084, 6 requests)                                                                               |
| 15  | SSRF allow-list misconfigured under `STRICT`         | every run `INTERNAL_ERROR` while health is green | The signature Phase 2 failure; see §3                                                                            | **KNOWN FAILURE MODE**                                                                                                         |

## 2. What "recovered" means

A restart that produces a running container is not recovery. The conditions used
in this suite:

1. The container reports `(healthy)`, **and**
2. the worker appears in `GET /worker-machines` (which requires a completed,
   authenticated socket handshake), **and**
3. for schedule/ingress tests, a _new_ run settles successfully afterwards.

A container that restarts but never re-registers looks identical to a healthy one
in `docker ps`. That is why registration is part of the definition.

## 3. The misconfiguration that looks like a healthy system

**Symptom:** every run fails with `INTERNAL_ERROR`. The worker is connected, the
containers are healthy, the health endpoint is green, the UI loads, and the queue
drains. Nothing in the dashboard suggests a configuration problem.

**Cause:** `AP_NETWORK_MODE=STRICT` with an `AP_SSRF_ALLOW_LIST` that does not
include the app's own address. The worker's progress flush to
`${AP_FRONTEND_URL}/api/` is blocked, so execution dies at the reporting step.

**Diagnosis order:**

1. Read the run's log artifact, not the dashboard — it shows the blocked URL.
2. `docker exec <worker> env | grep -e AP_NETWORK_MODE -e AP_SSRF_ALLOW_LIST`
   (names only; never print credentials).
3. Confirm `AP_FRONTEND_URL` resolves to the address in the allow-list.
4. Confirm the allow-list is exactly one host (`10.213.248.10`) and not empty.

**Fix:** correct the allow-list and restart the worker. **Never** fix it by
widening the entry to a subnet or by switching `AP_NETWORK_MODE` to a permissive
value — `validate-config.mjs` rejects both, deliberately.

## 4. Draining a worker without losing accepted work

```
pnpm ap:worker:scale          # current replicas and slots
docker stop activepieces-worker-2
```

The stop sends SIGTERM, the worker takes its own shutdown path, and the container
exits. In-flight work on that worker is returned to the queue by the app's
dispatcher (the pinned release returns orphaned jobs after
`WAITER_TIMEOUT_MS = 50_000`). Practically:

- Scale **down** by one, wait for slots to settle, then repeat.
- Avoid stopping a worker that is actively running a long flow unless necessary;
  the job is retried, but the retry queue depth is what a user feels.
- Compose does not restart a manually stopped container — that is correct, and it
  is the difference between a drain and a crash.

## 5. Diagnosis decision tree

```
A run did not happen
├── Is a run recorded at all?
│   ├── Yes, failed        → read its log artifact; step error or timeout
│   └── No
│       ├── Webhook flow?  → was the request accepted (2xx)? if 4xx, see webhook-ingress.md §3
│       ├── Schedule flow? → is the flow ENABLED? is run_on_weekends correct for today?
│       │                    then: is the app's poller alive (app healthy, no poll errors in log)?
│       └── Manual test?   → check /sample-data/test-step response, not the dashboard
└── Was there a free execution slot?
    ├── registry shows fewer workers than expected → scaling/registration problem (worker-topology §4)
    └── all slots busy                            → capacity (capacity-and-benchmark.md), not a bug
```

## 6. Timeouts and limits currently in force

| Limit                        | Value                     | Where                             |
| ---------------------------- | ------------------------- | --------------------------------- |
| Worker container memory      | 2 GiB                     | compose `mem_limit`               |
| Sandbox memory per execution | 1 GiB (KB-denominated)    | `AP_SANDBOX_MEMORY_LIMIT=1048576` |
| Worker CPUs                  | 1.0                       | compose `cpus`                    |
| Worker pids                  | 1024                      | compose `pids_limit`              |
| Open files                   | 65536                     | compose ulimit                    |
| Webhook payload              | 25 MB                     | `AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB`  |
| Flow timeout                 | `AP_FLOW_TIMEOUT_SECONDS` | app config                        |

An operator seeing a run die at exactly one of these numbers should treat it as a
limit, not a bug — `observability.md` §3 lists which log line each one leaves.

## 7. Restore path

If the execution tier itself is unrecoverable, the platform restore procedure in
`docs/phase-2/restore-verification.md` applies (database + object storage), and
`rollback-runbook.md` covers returning to the Phase 2 topology. A worker has no
state to restore — that is the payoff of ADR-007.
