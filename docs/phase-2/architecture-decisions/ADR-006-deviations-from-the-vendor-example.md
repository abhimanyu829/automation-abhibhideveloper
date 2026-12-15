# ADR-006 — Deliberate deviations from the vendor's example deployment

- **Status:** accepted
- **Date:** Phase 2
- **Supersedes:** none

## Context

Activepieces 0.95.0 ships a `docker-compose.yaml` in its self-hosting guide. That
example is the supported **topology** — app, worker, PostgreSQL, Redis — and this
phase follows it. Six of its details were not usable as-is on a single shared
development host, or were weaker than this repository's own baseline. Every
deviation is listed here so a reviewer can see exactly where this deployment
differs from the vendor's example, and why.

## Decision — the deviations

### 1. Worker replicas: 1, not 5

The vendor example sets `deploy.replicas: 5` and `stop_grace_period: 705s`.

`deploy.replicas` is ignored by `docker compose up` outside Swarm, so the example's
five workers do not actually materialise on a single host — and if they did, each
0.5 vCPU/1 GB worker with 5 concurrency would over-commit the machine. This phase
runs **one worker at `AP_WORKER_CONCURRENCY=1`**: enough to prove execution
end-to-end, honest about capacity, and cheap.

`stop_grace_period: 705s` is kept (`AP_FLOW_TIMEOUT_SECONDS` 600 + 105 s
overhead), because a stopping worker must finish the flow it is running.

Scaling is a later-phase decision with a target environment, using the vendor's
own sizing rule (workers = peak concurrent flows, apps = ⌈workers/10⌉), and
optionally the separate-workers shape with `AP_WORKER_TOKEN` so workers hold no
database or Redis credentials.

### 2. The application does not connect as the PostgreSQL superuser

The example passes the superuser credentials to the app. This phase creates a
non-superuser role that owns its own database and schema, because Activepieces
migrates at boot (ADR-003), and keeps the superuser for provisioning and restores
only. The app/worker receive an explicit environment map instead of
`env_file: .env`, so the superuser password cannot reach them.

### 3. Redis has a password, AOF, and `noeviction`

The example runs Redis without authentication and without persistence. Redis here
holds the **BullMQ job queue** — durable work that has not run yet — so:

- `--requirepass` (generated, 64 hex chars),
- `--appendonly yes --appendfsync everysec` (a restart must not lose queued jobs),
- `--maxmemory 256mb --maxmemory-policy noeviction` (an unbounded queue becomes a
  loud write failure instead of silent job loss).

Note this deliberately diverges from the SaaS stack's Redis, which runs with
`appendonly no` because it currently holds no durable data. The two are separate
instances precisely so they can have different durability semantics.

### 4. Every published port is bound to `127.0.0.1`

The example publishes the app on `0.0.0.0:8080`, which exposes a freshly
bootstrapped platform to the local network before an operator has set a password.
All four ports here are loopback-bound, and staging/production will not publish
PostgreSQL, Redis, or the object store at all.

### 5. An S3-compatible server is included, and the bucket is provisioned first

The example ignores `AP_FILE_STORAGE_LOCATION`, i.e. it runs with execution data in
PostgreSQL. This deployment uses S3 (ADR-004) with a local
`versity/versitygw:v1.12.0` server, because an untested storage path is not a
storage path.

Because Activepieces validates the bucket at boot and does not create it, the
bucket is provisioned by a separate step **before** the app starts. Without that,
`up -d --wait` fails with `NoSuchBucket` and the app never becomes healthy.

### 6. A dedicated subnet with static addresses, and one pinned SSRF exemption

The example runs `AP_NETWORK_MODE=UNRESTRICTED`, so nothing in a flow is stopped
from reaching the cloud metadata service or the database. This deployment uses
`STRICT` (ADR-005), which requires pinning the app's address so the allow-list can
name exactly one host instead of a private range.

## Consequences

**Positive**

- Every deviation is a strengthening except worker count, which is an honest
  capacity statement rather than a claim.
- The deployment cannot start in an unsafe shape: invalid values, unsafe egress,
  unsafe sandbox modes, and SaaS resource reuse all fail the pre-flight validator.

**Negative / accepted**

- This is **not** byte-for-byte the vendor example, so a support request starts
  from "here is what we changed and why" rather than "we run your file".
- Static addressing adds a coupling: the exemption value in `.env` must match the
  compose subnet. If one changes without the other, runs fail with
  `INTERNAL_ERROR`. Documented, validated, and covered by a test that refuses the
  empty-allow-list variant.
- One worker is a functional baseline, not a capacity plan.

## Verification

- P2-DPL-003/013 — the pinned images (this one is _not_ deviated: the release and
  digest are the vendor's).
- P2-RED-006 — AOF directory exists, `noeviction` and `256mb` on the command line.
- P2-RED-001/002 — authentication required; a wrong password is refused.
- P2-DPL-010 — all published ports loopback-bound.
- P2-DPL-001 — five services reach a healthy state through the bucket-first order.
- P2-ARC-004 — the superuser password never reaches app/worker.
- P2-OPS-002 — the worker reports `SANDBOX_CODE_ONLY`, `concurrency: 1`.
