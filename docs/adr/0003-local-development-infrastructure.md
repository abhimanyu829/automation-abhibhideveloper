# ADR-0003 — Local development infrastructure

- **Status:** Accepted (Phase 1)
- **Date:** 2026-01-05
- **Related:** ADR-0002, ADR-0004

## Context and problem

A new developer must be able to reproduce the whole dependency set with documented commands, on
Windows, without installing PostgreSQL, Redis, or an S3 server on the host and without undocumented
manual steps.

Requirements that shaped the decision:

- services must be **pinned** and identical for every developer and for CI,
- **ready** must mean ready: `infra:up` may not return while a database is still initialising,
- dependencies must not be published on all host interfaces,
- data must survive a normal stop and be destroyed only by an explicit command,
- the local S3 service must be one that is actually obtainable and licence-compatible,
- host-port collisions on a developer machine (other projects' PostgreSQL instances) must not
  require editing committed files.

## Decision

1. **Docker Compose** (`compose.yaml`, project name `saas-platform`) provisions exactly three
   services — PostgreSQL, Redis, and S3-compatible object storage. The two Node applications run on
   the host in development (`pnpm dev:api`, `pnpm dev:web`) for fast reload; their production
   images are built from `infra/docker/*.Dockerfile` (ADR-0004).
2. **Pinned images** (no `:latest` anywhere):
   - `postgres:18.7-alpine3.25`
   - `redis:8.12.2-alpine3.23`
   - `versity/versitygw:v1.12.0`
3. **Loopback-only publishing.** Every port mapping is `127.0.0.1:${VAR}:container`. Defaults are
   deliberately non-standard to avoid colliding with host software: PostgreSQL `55832`, Redis
   `56379`, object storage `59000`. The `*_HOST_PORT` variables override them, and
   `infra/scripts/check-ports.mjs` fails before `up` if a port is held by a process that is not this
   compose project.
4. **Readiness, not start order.** Each service declares a real health check (`pg_isready`;
   `redis-cli ping` with `REDISCLI_AUTH`; an S3 `GET /` that must answer `403 Forbidden` without
   credentials). `pnpm infra:up` runs `docker compose up -d --wait`, so the command blocks until
   every health check passes.
5. **Named volumes with stable data paths** (`saas-platform-postgres-data`, `-redis-data`,
   `-object-data`), and `PGDATA=/var/lib/postgresql/data/pgdata` so the data directory survives an
   image major upgrade. `pnpm infra:down` keeps volumes; only
   `pnpm infra:reset -- --yes` (which refuses to run without the flag and prints exactly what it
   will delete) removes them.
6. **Disposable local credentials** are defined in `.env.example` with a documented warning, injected
   into containers as environment variables, and never written to a file inside a container or an
   image. They are the _only_ credentials gitleaks is allowed to see (`.gitleaks.toml`).
7. **VersityGW instead of MinIO.** MinIO no longer publishes images to a public registry, and an S3
   mock would not exercise real authentication or access-control behaviour. VersityGW (`v1.12.0`,
   Apache-2.0) serves the real S3 API over a POSIX filesystem behind a mounted volume at `/data`.

## Alternatives considered

| Alternative                                             | Why rejected                                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Host-native PostgreSQL/Redis installs                   | Undocumented per-machine state, version drift, and no way to guarantee parity with CI.                                       |
| Testcontainers-only (no compose file)                   | Developers still need long-lived services while developing; Testcontainers is a test concern, not an environment definition. |
| MinIO                                                   | No publicly obtainable pinned image at decision time.                                                                        |
| `localstack` S3 emulation                               | Heavier, broader scope than needed, and its S3 behaviour is an emulation rather than a real S3 implementation.               |
| Public/localhost-default ports (`5432`, `6379`, `9000`) | Collide with existing host software and normalise publishing on all interfaces.                                              |
| Ad-hoc `docker run` one-liners in the README            | Not reproducible, no health gating, no volumes, no teardown story.                                                           |

## Consequences

- **Security:** services are reachable only from the developer's own machine; credentials are
  disposable and labelled; `no-new-privileges:true` on every service; no public bucket.
- **Operational:** `pnpm infra:up` is the single entry point; `pnpm infra:status` and
  `pnpm infra:logs` are the supported inspection commands; CI runs the same compose file, so local
  and CI behaviour cannot silently diverge. Known limitation: VersityGW runs as root inside its
  container and has no documented non-root switch; it is not exposed beyond loopback and holds only
  disposable local data.
- **Migration/reversal:** swapping the object-storage service is contained to `compose.yaml` plus the
  `STORAGE_*` variables, because the API talks to the S3 API rather than to a vendor SDK. Adding a
  service (for example a future queue) requires an ADR because it changes the local footprint and the
  environment matrix.
