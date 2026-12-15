# Architecture — two systems, one repository

## Shape

```
┌──────────────────────────── SaaS platform (Phase 1, unchanged) ────────────────────────────┐
│  web:3000   api:3001                                                                       │
│      │          │                                                                          │
│      └──────────┴──► compose project `saas-platform`, network `saas-platform-backend`       │
│                         postgres:55832 (db `saas`, roles saas_app / saas_migrator)          │
│                         redis:56379    (no persistence yet — holds no durable data)         │
│                         object-storage:59000 (bucket `saas-local-private`)                   │
└────────────────────────────────────────────────────────────────────────────────────────────┘
                     ▲
                     │  no shared network, credential, volume, bucket, port or image.
                     │  The only connection is the future SaaS adapter, over Activepieces'
                     │  HTTP API — and it does not exist yet (later phase).
                     ▼
┌──────────────────────── Activepieces (Phase 2, this phase) ────────────────────────────────┐
│  compose project `activepieces`, network `activepieces-backend` 10.213.248.0/24            │
│                                                                                            │
│   ap-app  10.213.248.10  :8080 → 80      Activepieces 0.95.0, APP mode, runs migrations     │
│     │                                                                                      │
│   ap-worker 10.213.248.14                Activepieces 0.95.0, WORKER mode, concurrency 1    │
│     │  AP_FRONTEND_URL=http://app       executes flows in a sandboxed engine                 │
│     │                                                                                      │
│   ap-postgres 10.213.248.12 :55833       pgvector/pgvector:0.8.0-pg14, db `activepieces`     │
│   ap-redis   10.213.248.13 :56380        redis:7.0.7, BullMQ queue, AOF, noeviction          │
│   ap-object-storage 10.213.248.11 :59001 versity/versitygw:v1.12.0, bucket                  │
│                                          `activepieces-local-private`                        │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

Everything in the lower box is a **separate system with its own lifecycle**. It
is deployed from its own Compose file, with its own secrets, its own data, and
its own backup procedure. Nothing in the SaaS application reads or writes its
database, queue, or bucket.

## Why the pieces are where they are

- **app and worker are separate containers** — the vendor's supported topology.
  The app serves the API and the UI and never executes user code; the worker
  executes flows. Separating them means a hostile or runaway flow cannot take the
  control plane down with it, and it is the only shape that scales out later
  (workers = peak concurrent flows).
- **The worker talks to the app, not to the browser** — `AP_FRONTEND_URL=http://app`
  inside the worker container. Left at the default the Workers page stays empty,
  because `http://localhost:8080` inside the worker container is the worker
  itself.
- **PostgreSQL requires pgvector** — 0.95.0 depends on the `vector` extension, so
  a vanilla PostgreSQL image fails its own migrations. The vendor ships
  `pgvector/pgvector:0.8.0-pg14` for this release.
- **Redis is the job queue, not a cache** — losing a queued job is a lost
  execution, so it runs with AOF persistence and `noeviction`. This is the one
  place Activepieces' Redis deliberately differs from Phase 1's.
- **S3-compatible storage is included** — the vendor documents S3 as required for
  real throughput, and an untested storage path is not a storage path. Run logs,
  step files and webhook payloads land there (verified in P2-FLW-024).
- **Static addresses on a dedicated /24** — see ADR-005. STRICT egress blocks
  private ranges, and the worker reaches the app over one; pinning the address
  lets the allow-list name a single host.
- **Postgres/Redis/storage ports are published to `127.0.0.1` only**, for
  operator access and tests. In staging and production these are not published at
  all.

## Resource separation, as asserted by tests

| Resource            | SaaS platform                                         | Activepieces                                                  | Test                               |
| ------------------- | ----------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------- |
| Compose project     | `saas-platform`                                       | `activepieces`                                                | P2-ARC-002                         |
| Network             | `saas-platform-backend` (172.22.0.0/16)               | `activepieces-backend` (10.213.248.0/24)                      | P2-ARC-002                         |
| PostgreSQL          | `postgres:18.7-alpine3.25`, db `saas`, port 55832     | `pgvector/pgvector:0.8.0-pg14`, db `activepieces`, port 55833 | P2-DB-001, P2-DB-004               |
| DB roles            | `saas_app`, `saas_migrator`                           | `ap_app` only                                                 | P2-DB-002, P2-DB-003               |
| Redis               | `redis:8.12.2-alpine3.23`, port 56379, AOF off        | `redis:7.0.7`, port 56380, AOF on, `noeviction`               | P2-RED-004, P2-RED-006, P2-RED-012 |
| Object storage      | port 59000, bucket `saas-local-private`               | port 59001, bucket `activepieces-local-private`               | P2-STO-002, P2-STO-006, P2-STO-016 |
| Storage credentials | `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | `AP_S3_ACCESS_KEY_ID` / `AP_S3_SECRET_ACCESS_KEY`             | P2-STO-007                         |
| Volumes             | `saas-platform-*`                                     | `activepieces-*`                                              | P2-DPL-005                         |
| Container names     | `saas-*`                                              | `ap-*`, `activepieces-worker-1`                               | P2-ARC-002                         |
| Ports               | 3000, 3001, 55832, 56379, 59000                       | 8080, 55833, 56380, 59001                                     | P2-DPL-010, P2-ARC-002 (validator) |
| Secrets             | its own `.env`                                        | `infra/activepieces/.env` (git-ignored)                       | P2-CFG-009/010, P2-ARC-004         |
| Image               | `saas-api:local`, `saas-web:local`                    | `ghcr.io/activepieces/activepieces:0.95.0`                    | P2-ARC-009                         |

Two additional guards make the separation _mechanical_ rather than a convention:
`validate-config.mjs` refuses to start the stack if the Activepieces
configuration names a SaaS database, role, bucket prefix, port, or well-known
SaaS secret, and P2-ARC-004 asserts that no Activepieces container receives a
SaaS credential in its environment.

## Execution path (what "the worker works" means)

```
operator/API ──► app (Fastify API) ──► Redis queue (BullMQ) ──► worker
                                                                    │
                                                    engine (sandboxed) executes the step
                                                                    │
                                        result ◄───────────────────┘
     app ──► PostgreSQL (run record, step status)
         ──► S3 bucket (run log, zstd-compressed)
```

Every claim in this phase that touches execution is an observation of that loop
completing: [test results](test-results.md) record the run status, the step
output, and the stored log object.

## Failure containment

| Failure                                                                             | Blast radius                                                                                                                  |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A flow throws                                                                       | That run fails; the message is recorded; the worker keeps running (P2-FLW-013)                                                |
| A flow tries to read the filesystem, environment, metadata service, or the database | The sandbox denies it and the step fails (P2-SEC-002/004/006/007)                                                             |
| The worker dies                                                                     | Runs stay queued in Redis and are picked up after restart; nothing is lost because AOF is on                                  |
| The app dies                                                                        | The API is unavailable; queued work waits; nothing is corrupted (migrations run at boot)                                      |
| PostgreSQL is lost                                                                  | Only Activepieces data is affected; the SaaS database is a different instance                                                 |
| The bucket is lost                                                                  | Execution history and stored files are lost; the database is unaffected — which is exactly why both are in the backup runbook |

## What is deliberately not here

- No TLS termination, reverse proxy, or public hostname — local only (ADR-002).
- No worker autoscaling, worker groups, or dedicated worker tokens (ADR-006,
  deferred to the phase that needs throughput).
- No SaaS↔Activepieces adapter: no tenant mapping, no provisioning, no API keys.
  Its prerequisites are inventoried in
  [activepieces-integration-capability-inventory.md](activepieces-integration-capability-inventory.md).
