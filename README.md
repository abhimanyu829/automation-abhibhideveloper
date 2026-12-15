# Automation platform — SaaS foundation

Multi-tenant automation SaaS control plane. The workflow engine will be **Activepieces**, which runs as
a **separate system** with its own repository, database, credentials, and release cycle. This
repository never contains, forks, or modifies Activepieces internals, and Phase 1 does not connect to
it.

> **Status: Phase 1 of 12 — foundation complete, product features not started.**
> There is no sign-in, no tenant, no workflow builder, no template marketplace, no AI console, and no
> billing in this repository. The landing page lists exactly what exists and what does not; nothing in
> it is a placeholder control.

## What runs today

| Component              | Technology                                       | Local address           |
| ---------------------- | ------------------------------------------------ | ----------------------- |
| Web application        | Next.js 16 App Router, React 19, Tailwind 4      | `http://127.0.0.1:3000` |
| API                    | NestJS 12 modular monolith, REST under `/api/v1` | `http://127.0.0.1:3001` |
| PostgreSQL             | `postgres:18.7-alpine3.25`                       | `127.0.0.1:55832`       |
| Redis                  | `redis:8.12.2-alpine3.23` (no durable data yet)  | `127.0.0.1:56379`       |
| Private object storage | `versity/versitygw:v1.12.0` (S3 API)             | `127.0.0.1:59000`       |

Implemented API surface (the only routes that exist):

| Route                                        | Purpose                                                                                                                       |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health/live`                    | Liveness. Never depends on a downstream service.                                                                              |
| `GET /api/v1/health/ready`                   | Readiness. Probes PostgreSQL, Redis, and object storage with bounded timeouts; `?deps=database\|redis\|storage` for a subset. |
| `GET /api/v1/health/diagnostics`             | Sanitized internals, only when `ENABLE_DIAGNOSTICS=true`.                                                                     |
| `GET /api/v1/docs` · `GET /api/v1/docs-json` | Swagger UI and the OpenAPI document generated from the real controllers (development/test only).                              |

## Prerequisites

| Requirement                                       | Version                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| Node.js                                           | **24.22.0** (pinned in `.node-version` and `.nvmrc`; `engines` enforced) |
| pnpm                                              | **11.7.0** (pinned in `package.json`)                                    |
| Docker Desktop (or Docker Engine) with Compose v2 | recent, and **not paused**                                               |
| Git                                               | current                                                                  |

## Quick start

```powershell
# 1. Toolchain
corepack enable
corepack prepare pnpm@11.7.0 --activate

# 2. Dependencies (deterministic, lockfile enforced)
pnpm install --frozen-lockfile

# 3. Local environment files (git-ignored; disposable local credentials)
pnpm setup:env

# 4. Local dependencies: PostgreSQL, Redis, private object storage
pnpm infra:up          # blocks until every health check passes

# 5. Database
pnpm db:migrate

# 6. Applications (two terminals)
pnpm dev:api           # http://127.0.0.1:3001
pnpm dev:web           # http://127.0.0.1:3000
```

Verify:

```powershell
Invoke-RestMethod http://127.0.0.1:3001/api/v1/health/live   # status: ok
Invoke-RestMethod http://127.0.0.1:3001/api/v1/health/ready  # status: ready, 3 dependencies ok
```

New to the project? `docs/development/local-setup.md` has the full procedure, the expected output at
each step, and a troubleshooting table.

## Commands

| Command                                          | What it does                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `pnpm infra:up` / `infra:down`                   | Start / stop the local dependency stack (`down` keeps data volumes)             |
| `pnpm infra:status` / `infra:logs`               | Inspect service health / tail service logs                                      |
| `pnpm infra:reset -- --yes`                      | Destroy containers **and** local data volumes (refuses without `--yes`)         |
| `pnpm dev:api` / `dev:web`                       | Run the applications in watch mode                                              |
| `pnpm build`                                     | Build contracts, API, and web for production                                    |
| `pnpm db:status` / `db:migrate`                  | Inspect / apply database migrations                                             |
| `pnpm db:backup` / `db:restore`                  | Create a verified backup / restore it into a fresh throwaway database           |
| `pnpm db:migrate:production`                     | Release only: migration guarded by `NODE_ENV=production` + `--allow-production` |
| `pnpm format:check` `pnpm lint` `pnpm typecheck` | Static quality gates                                                            |
| `pnpm test`                                      | Unit tests (API + web)                                                          |
| `pnpm test:repo`                                 | Repository, compose, CI, and documentation checks                               |
| `pnpm test:integration`                          | API integration tests against the live local stack                              |
| `pnpm test:runtime`                              | Infra, backup/restore proof, and container image checks                         |
| `pnpm test:all`                                  | All five suites                                                                 |
| `pnpm check`                                     | Format, lint, typecheck, unit tests, repository checks                          |
| `pnpm verify`                                    | Build, integration tests, runtime checks (needs the local stack)                |
| `pnpm images:build`                              | Build both container images (needs a working container engine)                  |

## Repository layout

```
apps/
  api/          NestJS API: config, logging, health, database, cache, storage, observability
  web/          Next.js app shell, landing surface, typed API client
packages/
  contracts/    Runtime-validated shared schemas (zod) used by both applications
  config/       Shared TypeScript base configuration
infra/
  docker/       Pinned images: Dockerfiles + the PostgreSQL role bootstrap
  scripts/      Env setup, port checks, reset, backup, restore
docs/           Architecture, ADRs, development, operations, security, phase reports
tests/
  repo/         Checks over committed files, compose definition, CI, docs
  runtime/      Checks that need containers: readiness, persistence, restore, images
```

## Documentation

| Topic                                             | Document                                                                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| System boundary (SaaS vs Activepieces)            | [`docs/architecture/system-overview.md`](docs/architecture/system-overview.md)                                                                               |
| What Phase 1 includes / excludes                  | [`docs/architecture/phase-1-scope.md`](docs/architecture/phase-1-scope.md)                                                                                   |
| Repository structure                              | [`docs/architecture/repository-structure.md`](docs/architecture/repository-structure.md)                                                                     |
| Environments                                      | [`docs/architecture/environment-matrix.md`](docs/architecture/environment-matrix.md)                                                                         |
| Data boundaries                                   | [`docs/architecture/data-boundaries.md`](docs/architecture/data-boundaries.md)                                                                               |
| Diagrams (boundary, request path, local topology) | [`docs/architecture/diagrams/system-boundary.md`](docs/architecture/diagrams/system-boundary.md)                                                             |
| Edge, DNS, TLS, and network plan                  | [docs/architecture/edge-and-network.md](docs/architecture/edge-and-network.md)                                                                               |
| Decisions                                         | [`docs/adr/`](docs/adr) (0001–0006)                                                                                                                          |
| Local setup                                       | [`docs/development/local-setup.md`](docs/development/local-setup.md)                                                                                         |
| Environment variables                             | [`docs/development/environment-variables.md`](docs/development/environment-variables.md)                                                                     |
| Testing                                           | [`docs/development/testing-guide.md`](docs/development/testing-guide.md)                                                                                     |
| Coding standards                                  | [`docs/development/coding-standards.md`](docs/development/coding-standards.md)                                                                               |
| Start/stop, health, logs                          | [`docs/operations/service-start-stop.md`](docs/operations/service-start-stop.md), [`docs/operations/health-and-logs.md`](docs/operations/health-and-logs.md) |
| Migrations                                        | [`docs/operations/database-migrations.md`](docs/operations/database-migrations.md)                                                                           |
| Backup and restore                                | [`docs/operations/backup-and-restore.md`](docs/operations/backup-and-restore.md)                                                                             |
| Staging deployment, rollback                      | [`docs/operations/staging-deployment.md`](docs/operations/staging-deployment.md), [`docs/operations/rollback.md`](docs/operations/rollback.md)               |
| Secret rotation, dependency outages               | [`docs/operations/secret-rotation.md`](docs/operations/secret-rotation.md), [`docs/operations/dependency-outage.md`](docs/operations/dependency-outage.md)   |
| Security baseline                                 | [`docs/security/phase-1-security-baseline.md`](docs/security/phase-1-security-baseline.md)                                                                   |
| Phase 1 completion report                         | [`docs/phase-reports/phase-1-completion-report.md`](docs/phase-reports/phase-1-completion-report.md)                                                         |
| Contributing / reporting a vulnerability          | [`CONTRIBUTING.md`](CONTRIBUTING.md), [`SECURITY.md`](SECURITY.md)                                                                                           |

## Security posture (Phase 1)

- Configuration is validated at startup; failures name the variable and never print the value.
- The API runs as a least-privilege database role (`saas_app`): no DDL, no superuser. Migrations use a
  separate role (`saas_migrator`) and are an explicit release step, never a boot step.
- Local infrastructure binds to loopback only, uses pinned images, and has real health checks.
- Object storage is private; every key is namespace-validated; signed URLs are short-lived.
- Logs are structured JSON with centralized redaction; request ids propagate through logs and the
  `x-request-id` response header.
- CORS is an explicit allowlist; security headers are set by the API and by the web application's CSP.
- CI runs frozen-lockfile install, format, lint, typecheck, unit, repository, integration and build
  gates, plus dependency, secret, and container scanning — with **no** `continue-on-error`.

## Not implemented yet (by design)

Customer accounts and sessions, tenants/workspaces/RBAC, the Activepieces deployment and embedding, the
workflow builder and execution, the template marketplace, AI provider governance, subscriptions and
payments, and the customer/admin portals. Later phases own them; see
`docs/architecture/phase-1-scope.md`.

## License

UNLICENSED — proprietary. No licence to use, copy, or distribute is granted.
