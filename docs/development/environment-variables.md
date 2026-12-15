# Environment variables

Every variable below is read by the API (`apps/api/src/config/parse-env.ts`), by the local
infrastructure (`compose.yaml`), by the backup/restore scripts, or by the web application
(`apps/web/lib/env.ts`).

Local development values live in a git-ignored `.env` (created from `.env.example` by
`pnpm setup:env`) and a git-ignored `apps/web/.env.local`. Staging and production supply their own
values from an approved secret store — see `docs/architecture/environment-matrix.md`.

**Rules**

- A variable that configuration validation requires must be present. Missing or malformed values fail
  startup with a message that names the variable and never echoes the value.
- Nothing in `NEXT_PUBLIC_*` is private. Those values are compiled into the browser bundle.
- No value in this document may be a real credential. Anything that looks like one is a disposable
  local example.

---

## API runtime

| Variable              | Required                 | Default                                       | Description                                                                                                                                                                                                         |
| --------------------- | ------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`            | yes                      | —                                             | `development`, `test`, `staging`, or `production`. Any other value is rejected. Drives documentation/diagnostics defaults and the production migration guard.                                                       |
| `SERVICE_NAME`        | no                       | `saas-api`                                    | Logical service name in logs, health responses, and the OpenAPI document.                                                                                                                                           |
| `APP_VERSION`         | no                       | `0.1.0`                                       | Version reported by `/api/v1/health/live` and `/api/v1/docs-json`. Set from the release tag in a real deployment.                                                                                                   |
| `API_PORT`            | no                       | `3001`                                        | TCP port the API listens on. 1–65535.                                                                                                                                                                               |
| `API_PUBLIC_BASE_URL` | outside development/test | —                                             | Absolute `http(s)` URL the API is reached at. Required in staging/production so a deployment cannot advertise a loopback address. Must not embed credentials, a query, or a fragment.                               |
| `WEB_ALLOWED_ORIGINS` | outside development/test | `http://127.0.0.1:3000,http://localhost:3000` | Comma-separated CORS allowlist of browser origins. Wildcards are rejected outside development/test. An origin that is not listed receives no CORS headers.                                                          |
| `LOG_LEVEL`           | no                       | `info`                                        | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`.                                                                                                                                                    |
| `ENABLE_DIAGNOSTICS`  | no                       | `false`                                       | Serves `GET /api/v1/health/diagnostics` (sanitized internals: config posture, metric counters). `true` is rejected in production.                                                                                   |
| `ENABLE_API_DOCS`     | no                       | `true` in development/test, `false` otherwise | Serves the OpenAPI JSON document (`/api/v1/docs-json`) and Swagger UI (`/api/v1/docs`). `true` is rejected in staging/production: a public API description belongs behind the edge, not on the internet by default. |

## SaaS PostgreSQL

| Variable                        | Required       | Default                                       | Description                                                                                                                                                                                                                   |
| ------------------------------- | -------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | yes            | —                                             | Runtime connection string for the least-privilege role (`saas_app`): DML only, no DDL. Must be a `postgres://` URL that includes a database name; an administrative/superuser role name is rejected outside development/test. |
| `MIGRATION_DATABASE_URL`        | for migrations | —                                             | Connection string for the schema-owning role (`saas_migrator`), used only by `pnpm db:migrate` / `pnpm db:status`. The API never reads it at runtime.                                                                         |
| `DATABASE_POOL_MAX`             | no             | `10`                                          | Maximum pool connections (1–100).                                                                                                                                                                                             |
| `DATABASE_CONNECT_TIMEOUT_MS`   | no             | `5000`                                        | Connection timeout in milliseconds (500–120000).                                                                                                                                                                              |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no             | `5000`                                        | Per-statement timeout applied to the pool (100–300000), so a runaway query cannot hold a connection indefinitely.                                                                                                             |
| `DATABASE_SSL`                  | no             | `false` in development/test, `true` otherwise | Must be `true` for any remote database. Configuration validation rejects `false` outside development/test.                                                                                                                    |

## SaaS Redis

| Variable                   | Required | Default | Description                                                                                                                                         |
| -------------------------- | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_URL`                | yes      | —       | Redis URL, including the password. `redis://` or `rediss://`; TLS (`rediss://`) is required outside development/test.                               |
| `REDIS_KEY_PREFIX`         | no       | `saas:` | Namespace applied to every key. Keeps the platform's keys distinct from any other tenant of a shared host; must never match an Activepieces prefix. |
| `REDIS_CONNECT_TIMEOUT_MS` | no       | `3000`  | Connection timeout in milliseconds (500–60000).                                                                                                     |
| `REDIS_MAX_RETRIES`        | no       | `3`     | Bounded retry budget (0–10). Once exhausted, reconnection stops instead of retrying forever.                                                        |

## Private object storage

| Variable                         | Required | Default                                       | Description                                                                                                                                                         |
| -------------------------------- | -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_ENDPOINT`               | yes      | —                                             | Absolute `http(s)` endpoint of the S3-compatible service.                                                                                                           |
| `STORAGE_REGION`                 | no       | `us-east-1`                                   | Signing region. Local S3 servers accept any value.                                                                                                                  |
| `STORAGE_BUCKET`                 | yes      | —                                             | Bucket name. One bucket per environment; never shared with Activepieces.                                                                                            |
| `STORAGE_ACCESS_KEY_ID`          | yes      | —                                             | Server-side access key. Never exposed to the browser.                                                                                                               |
| `STORAGE_SECRET_ACCESS_KEY`      | yes      | —                                             | Server-side secret key. Never logged, never in an image, never in a `.env.example` value intended for real use.                                                     |
| `STORAGE_FORCE_PATH_STYLE`       | no       | `true` in development/test, `false` otherwise | Path-style addressing is required by some local servers and rejected by some cloud providers. `true` is rejected outside development/test.                          |
| `STORAGE_MAX_OBJECT_BYTES`       | no       | `5242880` (5 MiB)                             | Maximum accepted object size (1024 bytes – the HTTP body limit).                                                                                                    |
| `STORAGE_SIGNED_URL_TTL_SECONDS` | no       | `60`                                          | Upper bound for signed-URL lifetime (15–3600); callers can request less, never more.                                                                                |
| `STORAGE_AUTO_CREATE_BUCKET`     | no       | `false` (`.env.example` sets `true` locally)  | Lets the API create the bucket when absent. Configuration validation **rejects** it in staging/production, where buckets are provisioned by infrastructure-as-code. |

## HTTP limits

| Variable                  | Required | Default | Description                                                                                                                  |
| ------------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `HTTP_BODY_LIMIT`         | no       | `1mb`   | Maximum accepted request body (`bytes`, `kb`, `mb`). Oversized requests get a `413` with the documented error envelope.      |
| `HTTP_REQUEST_TIMEOUT_MS` | no       | `15000` | Request timeout in milliseconds (1000–120000).                                                                               |
| `TRUST_PROXY`             | no       | `false` | Enables trusting `X-Forwarded-*` from a configured proxy. Never enable when the API is reachable directly from the internet. |

## Observability

| Variable                      | Required                 | Default | Description                                                                                                                                    |
| ----------------------------- | ------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_ENABLED`                | no                       | `false` | Reserved extension point. Phase 1 records metrics in-process; export requires the OpenTelemetry SDK to be added and is not enabled by default. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | when `OTEL_ENABLED=true` | —       | Collector endpoint. Must be an approved internal endpoint; telemetry is never sent to an unapproved service.                                   |
| `OTEL_TRACE_SAMPLE_RATIO`     | no                       | `0.1`   | Sampling ratio in `[0,1]`.                                                                                                                     |

## Backup and restore

| Variable     | Required | Default               | Description                                                            |
| ------------ | -------- | --------------------- | ---------------------------------------------------------------------- |
| `BACKUP_DIR` | no       | `./artifacts/backups` | Local directory for backup artifacts and their manifests. Git-ignored. |

| Variable             | Required | Default         | Description                                                                                                                                                                                                                                                                         |
| -------------------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RESTORE_ADMIN_ROLE` | no       | `POSTGRES_USER` | Role used **only** to create and drop the throwaway database during a restore proof. The migrator role is deliberately `nocreatedb`, so a separate recovery role performs that step. Staging and production must set a dedicated recovery role here; the application never uses it. |

## Local infrastructure (compose only, not read by the API)

| Variable                      | Required | Default              | Description                                                                                        |
| ----------------------------- | -------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| `POSTGRES_HOST_PORT`          | no       | `55832`              | Loopback port published for PostgreSQL. Non-default to avoid colliding with host software.         |
| `REDIS_HOST_PORT`             | no       | `56379`              | Loopback port published for Redis.                                                                 |
| `STORAGE_HOST_PORT`           | no       | `59000`              | Loopback port published for the S3-compatible service.                                             |
| `POSTGRES_SUPERUSER_PASSWORD` | **yes**  | none (compose fails) | Bootstrap superuser password for the local container only. Never used by the application.          |
| `SAAS_APP_PASSWORD`           | **yes**  | none (compose fails) | Password assigned to `saas_app` by the init script. Must match the password inside `DATABASE_URL`. |
| `SAAS_MIGRATOR_PASSWORD`      | **yes**  | none (compose fails) | Password assigned to `saas_migrator`. Must match `MIGRATION_DATABASE_URL`.                         |
| `SAAS_REDIS_PASSWORD`         | **yes**  | none (compose fails) | Password passed to `redis-server --requirepass`. Must match the password inside `REDIS_URL`.       |

These four have **no fallback in `compose.yaml`** (interpolation uses `${VAR:?…}`), so a missing value
fails the compose command with an instruction instead of silently starting the stack with a credential
that exists in a tracked file. `pnpm setup:env` populates them from `.env.example`.

Because the roles are created on **first** start of the data volume, changing one of these passwords
does not rotate an existing local database. Rotate locally with `ALTER ROLE` inside the container, or
reset the volume (`pnpm infra:reset -- --yes`) and re-run `pnpm infra:up && pnpm db:migrate`.

## Web application (`apps/web`)

| Variable                     | Required                 | Default                 | Description                                                                                                                                         |
| ---------------------------- | ------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_BASE_URL`   | outside development/test | `http://127.0.0.1:3001` | Absolute API base URL, no trailing slash, no credentials, no query. A production build **fails** without it rather than shipping a localhost build. |
| `NEXT_PUBLIC_APP_ENV`        | no                       | `development`           | Cosmetic environment label rendered in the UI footer. Not a security boundary.                                                                      |
| `NEXT_PUBLIC_API_TIMEOUT_MS` | no                       | `8000`                  | Browser request timeout in milliseconds (250–60000).                                                                                                |
| `NODE_ENV`                   | set by the framework     | —                       | `production` for a production build; `readWebConfig()` refuses a production build without an API base URL.                                          |

## Adding a variable

1. Add the read to `apps/api/src/config/parse-env.ts` (or `apps/web/lib/env.ts`) with a validation
   rule and a hardened default.
2. Add it to `.env.example` (or `apps/web/.env.example`) with a comment explaining the failure mode.
3. Add a row to this document.
4. Run `pnpm test` and `pnpm test:repo` — the repository suite checks that the parser, `.env.example`,
   and this document agree.
