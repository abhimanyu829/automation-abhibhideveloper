# System overview — Phase 1 foundation

**Last updated:** 2026-01-05 (Phase 1)
**Scope of this document:** the running system boundary and the components that exist in this
repository today. Everything described as "not built" is genuinely absent — there are no stubs,
feature flags, or placeholder modules for it.

## Purpose and product shape

This repository is the SaaS platform for a future multi-tenant automation product. It owns accounts,
tenancy, policy, commercial rules, and the product experience. The workflow engine will be
Activepieces, which is **a separate system** with its own database, queue/cache requirements, release
cycle, and upgrade path.

Phase 1 delivers the engineering foundation only: repository and tooling, the Next.js web surface,
the NestJS API, configuration validation, local Docker infrastructure, a migration pipeline,
logging/request correlation/health endpoints, CI, a security baseline, backup/restore, and this
documentation set. The decision record is
[ADR-0001](../adr/0001-application-architecture.md).

## Two systems, one hard boundary

| Aspect             | SaaS platform (this repository)                    | Activepieces (separate system)                                     |
| ------------------ | -------------------------------------------------- | ------------------------------------------------------------------ |
| Repository         | this monorepo                                      | its own repository; **no** submodule, fork, or vendored copy here  |
| PostgreSQL         | database `saas`, owned and migrated here           | separate database and credentials                                  |
| Redis              | SaaS-owned instance, keys under the `saas:` prefix | separate instance/credentials                                      |
| Object storage     | private bucket, server-side access only            | separate bucket(s)                                                 |
| Release cycle      | independent                                        | independent; an engine upgrade must not require a platform release |
| Phase 1 connection | none                                               | none — nothing in this repository calls it                         |

Integration is planned as **one adapter module** that talks to Activepieces exclusively through
supported APIs/SDKs (never its database, Redis keyspace, or bucket). That adapter does not exist in
Phase 1. Keeping it out is a project constraint rather than a pending decision
([ADR-0001](../adr/0001-application-architecture.md)); the edition/licensing and hosting choice for
Activepieces remains an owner decision for Phase 5.

## Phase 1 components

| Component              | Real path                                                                            | Technology                                            | Responsibility                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Web application        | `apps/web` (`@saas/web`)                                                             | Next.js 16.5.1 App Router, React 19.3.1               | Server-rendered shell, one live status surface, typed browser API client                                        |
| Platform API           | `apps/api` (`@saas/api`)                                                             | NestJS 12.6.3, Express 5.3.0, global prefix `/api/v1` | Configuration validation, health endpoints, infrastructure clients                                              |
| Shared contracts       | `packages/contracts` (`@saas/contracts`)                                             | zod 4.6.7                                             | Single source of truth for cross-boundary payload shapes; parsed by both apps                                   |
| Base TypeScript config | `packages/config/tsconfig.base.json`                                                 | tsconfig                                              | Strict compiler baseline extended by both apps                                                                  |
| API bootstrap          | `apps/api/src/bootstrap.ts`                                                          | —                                                     | `createApplication` / `startApplication` / `installShutdownHandlers`; middleware order, CORS, OpenAPI, timeouts |
| Configuration          | `apps/api/src/config/parse-env.ts`                                                   | hand-written validators                               | Validates every variable eagerly, reports all issues at once, never echoes values                               |
| Logging                | `apps/api/src/common/logging/`                                                       | pino 10.4.0                                           | Structured JSON logs, AsyncLocalStorage request ids, central redaction                                          |
| Errors                 | `apps/api/src/common/filters/`, `apps/api/src/common/errors/`                        | —                                                     | Single `{ error: { code, message, requestId, details? } }` envelope                                             |
| Health                 | `apps/api/src/health/`                                                               | —                                                     | Liveness, readiness (`?deps=`), sanitized diagnostics                                                           |
| Database               | `apps/api/src/database/`                                                             | pg 8.23.1                                             | Pool with explicit timeouts, `select 1` probe, no ORM                                                           |
| Migrations             | `apps/api/src/database/migrations/runner.ts`, `apps/api/src/database/cli/migrate.ts` | —                                                     | Plain `.sql` files, checksums, per-file transaction, advisory lock                                              |
| Cache                  | `apps/api/src/cache/`                                                                | ioredis 5.11.1                                        | Connectivity probe, bounded retry, key prefix                                                                   |
| Object storage         | `apps/api/src/storage/`                                                              | AWS SDK v3 S3 client                                  | Private-bucket access, namespace-validated keys, size/type limits                                               |
| Observability          | `apps/api/src/observability/`                                                        | —                                                     | In-process metrics sink and the extension point for a future exporter                                           |
| Local infrastructure   | `compose.yaml`, `infra/docker/postgres/init/01-init-roles.sh`                        | Docker Compose                                        | PostgreSQL, Redis, S3-compatible storage; least-privilege DB roles                                              |
| CI                     | `.github/workflows/ci.yml`                                                           | GitHub Actions                                        | Formatting, lint, types, tests, builds, real-service integration, image and secret scans                        |

## Request flow

The browser talks to the API **directly**. The Next.js server renders the shell but never proxies
API calls and never holds an infrastructure credential.

1. The browser loads the web app (Next.js dev server default port `3000`). `apps/web/app/layout.tsx`
   is a server component; it calls `readWebConfig()` (`apps/web/lib/env.ts`) for the environment
   label in the footer.
2. `apps/web/app/page.tsx` renders `PlatformStatusCard` — the only client component (`'use client'`)
   and the only interactive element in Phase 1.
3. The card creates a client with `createApiClient({ baseUrl, timeoutMs })` from
   `apps/web/lib/api-client.ts`. The base URL comes from `NEXT_PUBLIC_API_BASE_URL`
   (default `http://127.0.0.1:3001`), so the request is issued by the browser, not by Node.
4. The call is `GET {baseUrl}/api/v1/health/ready` with `accept: application/json`,
   `cache: 'no-store'`, and an `AbortController` timeout (default `8000` ms). The API's CORS
   allowlist (`WEB_ALLOWED_ORIGINS`, default `http://127.0.0.1:3000` and `http://localhost:3000`)
   authorises the origin.
5. Inside the API, middleware runs in the order registered in `apps/api/src/bootstrap.ts`: request-id
   resolution, security headers, JSON body parsing with the configured limit, body-parser error
   handling, CORS, then the global `/api/v1` prefix, the global exception filter, and the metrics
   interceptor.
6. `HealthController` (`apps/api/src/health/health.controller.ts`) parses the optional `?deps=` filter
   and calls `HealthService.readiness()`, which probes PostgreSQL (`select 1`), Redis (`PING`), and
   object storage (`HeadBucket`) in parallel, each bounded by
   `DEFAULT_PROBE_TIMEOUT_MS = 2000` (`apps/api/src/common/probe.ts`). The payload is validated
   against `readinessResponseSchema` from `@saas/contracts` before it is returned: `200` when every
   probed dependency is `ok`, `503` otherwise.
7. The browser client validates the response against the same schema and returns a value
   (`{ ok: true, data }` or `{ ok: false, error }`) instead of throwing; failures are typed as
   `INVALID_RESPONSE`, `TIMEOUT`, `NETWORK_ERROR`, or a documented API error code.
8. `apps/web/lib/platform-status.ts` reduces the readiness document to
   `operational | degraded | unreachable` plus healthy/total counts, so dependency names, latencies,
   and driver messages never reach the browser UI.
9. Any server-side failure is rendered by `AllExceptionsFilter` into the documented error envelope,
   logging the redacted detail with the same request id that is echoed in the response header.

## Phase 1 runtime

```mermaid
flowchart LR
  B["Browser"]
  W["apps/web<br/>Next.js 16.5.1 App Router"]
  C["packages/contracts<br/>zod schemas"]
  A["apps/api<br/>NestJS 12.6.3 · prefix /api/v1<br/>port 3001 (dev)"]
  P[("PostgreSQL 18.7<br/>database saas")]
  R[("Redis 8.12.2<br/>prefix saas:")]
  S[("VersityGW v1.12.0<br/>private bucket")]
  AP["Activepieces<br/>separate system — NOT connected"]

  B -->|"GET / (HTML shell)"| W
  B -->|"GET /api/v1/health/*<br/>CORS allowlist"| A
  W -.->|"response schemas"| C
  A -.->|"response schemas"| C
  A -->|"pg pool · select 1"| P
  A -->|"ioredis · PING"| R
  A -->|"S3 HeadBucket / object ops"| S
  A -.->|"future adapter only<br/>no code in Phase 1"| AP
```

Local infrastructure ports are published to loopback only (`127.0.0.1:55832` PostgreSQL,
`127.0.0.1:56379` Redis, `127.0.0.1:59000` object storage). The API process itself listens on
`0.0.0.0:${API_PORT}` (default `3001`); that is the application listener, not a Compose service.

## HTTP surface today

| Method and path                             | Source                                     | Availability                                                                                                                |
| ------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health/live`                   | `apps/api/src/health/health.controller.ts` | always; never touches a dependency                                                                                          |
| `GET /api/v1/health/ready`                  | same                                       | always; optional `?deps=database,redis,storage` subset; `400` on an unknown name, `503` when not ready                      |
| `GET /api/v1/health/diagnostics`            | same                                       | only when `ENABLE_DIAGNOSTICS=true`; otherwise `404`; rejected in production by configuration validation                    |
| `GET /api/v1/docs`, `GET /api/v1/docs-json` | `apps/api/src/bootstrap.ts`                | only when `ENABLE_API_DOCS=true`; on by default outside staging/production, where configuration validation requires `false` |

There is no other endpoint. CORS exposes `x-request-id` so a user-reported failure can be correlated.

## Local dependencies provisioned by `compose.yaml`

| Service          | Image                       | Loopback port | Named volume                  |
| ---------------- | --------------------------- | ------------- | ----------------------------- |
| `postgres`       | `postgres:18.7-alpine3.25`  | `55832`       | `saas-platform-postgres-data` |
| `redis`          | `redis:8.12.2-alpine3.23`   | `56379`       | `saas-platform-redis-data`    |
| `object-storage` | `versity/versitygw:v1.12.0` | `59000`       | `saas-platform-object-data`   |

The Compose project name is `saas-platform`. `pnpm infra:down` keeps volumes; only
`pnpm infra:reset -- --yes` deletes data.

## What is NOT built yet

None of the following exists in this repository — not as a module, not as a route, not as a table.

- **Identity and accounts:** sign-up, sign-in, sessions, password recovery, MFA, API tokens.
- **Tenancy:** tenants, workspaces, memberships, invitations, role-based access control, row-level
  isolation.
- **Activepieces:** deployment, project provisioning, embedding, the adapter module, any credential.
- **Template marketplace:** catalogue, publishing, versioning, approval workflow.
- **Workflow execution:** runs, schedules, run history, retries, dead-letter handling.
- **Background jobs:** no queue, worker, or scheduler exists; Redis is connectivity-only.
- **AI provider governance:** provider registry, budgets, quotas, usage metering.
- **Billing:** plans, subscriptions, payments, invoices, entitlements.
- **Customer and admin portals:** only the single landing page exists.
- **Observability export:** no metrics/trace exporter ships; `OTEL_ENABLED` is validated but only
  records intent, because an exporter means an approved egress destination.
- **Deployment:** `deploy-staging.yml` and `deploy-production.yml` are committed but preregistered —
  they fail with a prerequisite checklist rather than reporting a deployment that did not happen.

## Intended tenant mapping (design target, not implemented)

The planned cardinality is one SaaS tenant to one or more SaaS workspaces, and each SaaS workspace
to exactly one Activepieces project, with the platform as the only component that holds Activepieces
credentials. This is the **target** model; no schema, table, route, or ID format exists for it yet.

| Layer                | Owner         | Purpose                                                                    | Status          |
| -------------------- | ------------- | -------------------------------------------------------------------------- | --------------- |
| SaaS Tenant          | this platform | customer organisation, commercial identity, plan                           | not implemented |
| SaaS Workspace       | this platform | collaboration/isolation unit inside a tenant; the unit that is provisioned | not implemented |
| Activepieces Project | Activepieces  | holds flows, connections, and run history for that workspace               | not implemented |

The binding rules — ID format, whether a tenant may have multiple workspaces in Phase 5, project
naming, and how a workspace maps to an Activepieces project at provisioning time — are open design
decisions that must be recorded before implementation.

## Open decisions

The cloud provider, region, container registry, public domain, secret manager, and the Activepieces
edition/hosting model have **not** been selected. They are tracked in
[ADR-0004](../adr/0004-deployment-provider-and-environments.md); no configuration in this repository
guesses at them.

## Related documents

- [ADR-0001 — application architecture](../adr/0001-application-architecture.md)
- [ADR-0002 — data and storage boundaries](../adr/0002-data-and-storage-boundaries.md)
- [ADR-0003 — local development infrastructure](../adr/0003-local-development-infrastructure.md)
- [ADR-0004 — deployment provider and environments](../adr/0004-deployment-provider-and-environments.md)
- [ADR-0005 — configuration validation and migrations](../adr/0005-configuration-validation-and-migrations.md)
- [ADR-0006 — explicit dependency-injection tokens](../adr/0006-explicit-dependency-injection-tokens.md)
- [Data boundaries](data-boundaries.md)
- [Repository structure](repository-structure.md)
- [Environment matrix](environment-matrix.md)
- [Environment variables](../development/environment-variables.md)
