# Monitoring and alerting

What to watch on the Activepieces deployment, what "healthy" means, and — because
this phase produced a failure that looked healthy from every obvious angle — what a
monitor must **not** rely on.

## The lesson that shapes this document

Strict egress with an empty SSRF allow-list produced this state:

- all five containers `running (healthy)`
- `GET /api/v1/health` → 200 `{"status":"Healthy"}`
- the web UI loaded, login worked, flows could be created
- **and every single flow run failed with `INTERNAL_ERROR`**

A page loading is not proof that workers work. Container health and the liveness
endpoint are necessary, and they are not sufficient. The signals below are ordered
by how much they actually tell you.

## Signal 1 — execution outcomes (the only signal that proves the system works)

Poll the API as the operator and count run outcomes. A deployment that serves pages
but never completes a run is broken.

```bash
# runs in a project (production runs; see the caveat below)
GET /api/v1/flow-runs?projectId=<id>&includeArchived=false&limit=20
```

Watch for:

| Symptom                                                     | Meaning                                                                                |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `INTERNAL_ERROR` on every run                               | Almost always the SSRF allow-list / private address problem, or Redis/app connectivity |
| Runs stuck in `QUEUED`                                      | The worker is not consuming — no worker registered, or Redis auth mismatch             |
| Runs stuck in `RUNNING` well past `AP_FLOW_TIMEOUT_SECONDS` | A wedged engine; check worker memory                                                   |
| `FAILED` with a tenant-authored message                     | Normal: the flow itself is wrong. Not an infrastructure alert                          |

A cheap synthetic check for a real monitor: run the execution probe
(`tests/activepieces/platform.test.ts > P2-FLW-011`) on a schedule and alert on
non-`SUCCEEDED`. It exercises app → Redis → worker → sandbox → storage → API.

## Signal 2 — worker registration

```bash
GET /api/v1/worker-machines        # requires an operator token
```

Expect one machine with a `workerId` matching `worker-*`, live
`cpuUsagePercentage`, and `diskInfo`. An **empty list means the worker is not
connected**, even if the container reports healthy — the worker process can be alive
while its socket to the app is broken.

## Signal 3 — liveness

```bash
GET /api/v1/health     # 200 {"status":"Healthy"}
docker compose -f infra/activepieces/compose.yaml ps
```

Both are wired into `pnpm ap:health`, which exits non-zero on any non-healthy
service **or** a non-200 health response, and additionally scans the health body for
leak patterns. Its healthcheck probes are real: the app container's healthcheck is a
`node fetch` that exits non-zero on failure — proven by pointing it at a closed port
(P2-APP-005).

## Signal 4 — the log lines that identify the failure modes

| Pattern                                                      | Where      | Meaning                                                                                 |
| ------------------------------------------------------------ | ---------- | --------------------------------------------------------------------------------------- |
| `SSRFBlockedError`                                           | worker     | Egress guard blocked something. If it repeats per run, the internal allow-list is wrong |
| `[Progress] Snapshot flush failed`                           | worker     | Consequence of the above                                                                |
| `status":"INTERNAL_ERROR","willRetry":true`                  | worker     | Runs are failing at the infrastructure layer, not in the flow                           |
| `Worker started, polling for jobs`                           | worker     | Startup anchor; absence after a restart means the worker never came up                  |
| `Connected to API server via Socket.IO`                      | worker     | Proves the worker↔app channel                                                           |
| `Worker settings loaded` with `executionMode`, `concurrency` | worker     | Confirms the effective security posture at runtime, not the intended one                |
| `NoSuchBucket`                                               | app        | The object bucket is missing; the app will exit                                         |
| `invalid command \getenv`                                    | postgres   | Init script ran against an incompatible `psql`                                          |
| `password authentication failed`                             | app        | Database credential drift (typically after `setup-env --force`)                         |
| `NOAUTH`                                                     | app/worker | Redis credential drift                                                                  |

## Signal 5 — resource and storage growth

| Metric                                   | Why it matters                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activepieces-postgres-data` volume size | Grows with flows and connections. A 395 MB `pg_dump` was observed on a platform that had synced the full piece catalog                                                          |
| `activepieces-object-data` volume size   | Execution data grows with run volume; retention is `AP_EXECUTION_DATA_RETENTION_DAYS=30`                                                                                        |
| `activepieces-cache` volume              | Piece bundles; safe to lose, will re-sync                                                                                                                                       |
| Redis memory                             | `maxmemory 256mb` with `noeviction`: reaching it makes queue writes **fail loudly** instead of dropping jobs. Alert on `OOM command not allowed when used memory > 'maxmemory'` |
| Worker CPU/memory                        | `AP_WORKER_CONCURRENCY=1` per 0.5 vCPU / 1 GB is the vendor's planning unit                                                                                                     |

## Suggested alert table

| Alert                | Condition                                                 | Severity                      |
| -------------------- | --------------------------------------------------------- | ----------------------------- |
| Runs failing         | synthetic execution != `SUCCEEDED` twice in a row         | critical                      |
| No worker registered | `/worker-machines` empty for 2 minutes                    | critical                      |
| App health           | `/api/v1/health` != 200 for 1 minute                      | critical                      |
| Container unhealthy  | any of the five not `healthy` after 5 minutes             | critical                      |
| Backlog              | runs `QUEUED` > 5 minutes with a registered worker        | high                          |
| Queue memory         | Redis `maxmemory` reached                                 | high                          |
| Disk                 | volume > 80 % of the host                                 | high                          |
| Backup age           | newest backup older than 24 h                             | high                          |
| Restore drill        | last verified restore older than 90 days                  | medium                        |
| Config drift         | `pnpm ap:validate` fails (e.g. someone set `UNSANDBOXED`) | high — fail the scheduled job |

## What this phase did **not** build

No Prometheus/Grafana wiring, no log shipping, no alerting integration, no SLO
definitions, no run-history dashboards. `docker logs` with bounded rotation
(`10m × 3` per service) is the log story; retention is local and short. A real
environment needs a log sink before it needs a dashboard — recorded in
[known-issues-and-deferred-items.md](known-issues-and-deferred-items.md).
