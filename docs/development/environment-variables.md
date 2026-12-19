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

### Template packages (Phase 6)

| Variable                                  | Required | Default             | Notes                                                                                                                                                                                              |
| ----------------------------------------- | -------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEMPLATE_PACKAGE_MAX_BYTES`              | no       | `5242880` (5 MiB)   | Upload-body limit for `POST /api/v1/admin/templates/:id/versions`. The effective limit is the smaller of this value and `STORAGE_MAX_OBJECT_BYTES`, because the validated archive is stored whole. |
| `TEMPLATE_PACKAGE_MAX_UNCOMPRESSED_BYTES` | no       | `26214400` (25 MiB) | Total uncompressed size the in-memory reader will accept. Must be ≥ `TEMPLATE_PACKAGE_MAX_BYTES`.                                                                                                  |
| `TEMPLATE_PACKAGE_MAX_ENTRIES`            | no       | `200`               | Maximum archive entry count.                                                                                                                                                                       |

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

## Identity and sessions (Phase 4)

The session cookie carries an opaque 256-bit secret; the database stores only a SHA-256 of
it, so a database dump cannot be replayed as a live session. Settings below tune that
mechanism and the protection around it.

| Variable                                   | Required            | Default                                       | Description                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SESSION_COOKIE_NAME`                 | no                  | `saas_session`                                | Name of the session cookie. `HttpOnly`, `SameSite=Lax`, and `Secure` where the API is served over https.                                                                                                      |
| `AUTH_CSRF_COOKIE_NAME`                    | no                  | `saas_csrf`                                   | Name of the double-submit CSRF cookie. It is readable by script by design; it is not a credential on its own.                                                                                                 |
| `AUTH_SESSION_COOKIE_SECURE`               | no                  | `true` in staging/production, `false` locally | Marks the cookie `Secure`. The parser refuses the mismatched combination of `true` with a plain-`http` `API_PUBLIC_BASE_URL`, which would break every login silently.                                         |
| `AUTH_SESSION_IDLE_TIMEOUT_MINUTES`        | no                  | `60`                                          | Idle timeout. Each authenticated request slides this window forward, up to the absolute limit.                                                                                                                |
| `AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS`      | no                  | `720` (30 days)                               | Hard ceiling on a session's life, regardless of activity.                                                                                                                                                     |
| `AUTH_MFA_ENCRYPTION_KEY`                  | **yes, everywhere** | none                                          | Exactly 64 hex characters (a 32-byte AES-256-GCM key) protecting TOTP seeds at rest. There is no default: a built-in key would be indistinguishable from a real one.                                          |
| `AUTH_MFA_ENCRYPTION_KEY_ID`               | no                  | `v1`                                          | Identifier stored beside each sealed seed, so a rotation can decrypt old rows while writing new ones.                                                                                                         |
| `AUTH_TOTP_ISSUER`                         | no                  | `SERVICE_NAME`                                | Issuer shown in the authenticator app.                                                                                                                                                                        |
| `AUTH_EMAIL_LINK_BASE_URL`                 | in staging/prod     | first `WEB_ALLOWED_ORIGINS` entry             | Base URL for verification, reset and invitation links. Must point at the browser application, never at the API.                                                                                               |
| `AUTH_LOGIN_RATE_LIMIT_ATTEMPTS`           | no                  | `10`                                          | Failed logins allowed per email+IP inside the window before the attempt is refused. Distributed through Redis.                                                                                                |
| `AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS`     | no                  | `300`                                         | Window for the login limit.                                                                                                                                                                                   |
| `AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS`       | no                  | `5`                                           | Limit for token-bearing and step-up operations: verification resend, password reset, MFA verification, invitation acceptance.                                                                                 |
| `AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS` | no                  | `900`                                         | Window for the sensitive-operation limit.                                                                                                                                                                     |
| `INVITATION_RATE_LIMIT_ATTEMPTS`           | no                  | `30`                                          | Invitations a tenant admin may send inside the window before the send is refused with `429`. Separate from the sensitive bucket because inviting is a bulk admin action, not a per-user credential operation. |
| `INVITATION_RATE_LIMIT_WINDOW_SECONDS`     | no                  | `3600`                                        | Window for the invitation limit.                                                                                                                                                                              |

## Mail delivery (Phase 4)

Email verification, password reset and invitations are the only things this platform mails.
If delivery is not configured, the API reports `MAIL_UNAVAILABLE` and does **not** claim a
message was sent � the caller sees a safe operational error instead of a false success.

| Variable             | Required        | Default            | Description                                                                                                                                                                                        |
| -------------------- | --------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAIL_DRIVER`        | in staging/prod | `disabled`         | `disabled` sends nothing and reports failure; `capture` writes messages to `MAIL_CAPTURE_DIR` for inspection (development only); `smtp` delivers for real. Staging and production must use `smtp`. |
| `MAIL_FROM_ADDRESS`  | with `smtp`     | none               | Envelope sender. Must be an address the SMTP relay is authorised to send for.                                                                                                                      |
| `MAIL_CAPTURE_DIR`   | no              | `./artifacts/mail` | Directory the `capture` driver writes one file per message into. Local, gitignored, and never enabled in staging or production.                                                                    |
| `MAIL_SMTP_HOST`     | with `smtp`     | none               | SMTP relay hostname.                                                                                                                                                                               |
| `MAIL_SMTP_PORT`     | no              | `587`              | Relay port.                                                                                                                                                                                        |
| `MAIL_SMTP_SECURE`   | no              | `false`            | Implicit TLS (port 465 style). Leave `false` for STARTTLS on 587.                                                                                                                                  |
| `MAIL_SMTP_USER`     | with `smtp`     | none               | Relay username. When set, `MAIL_SMTP_PASSWORD` becomes required.                                                                                                                                   |
| `MAIL_SMTP_PASSWORD` | with `smtp`     | none               | Relay password. Supply from a secret manager; never commit it.                                                                                                                                     |

## AI gateway (Phase 7)

The platform routes every AI request through one internal gateway. These four settings are how this API
reaches it. `AI_GATEWAY_BASE_URL` and `AI_GATEWAY_MASTER_KEY` are set **together or not at all**: a URL
without a key would call an unauthenticated gateway, and a key without a URL would silently do nothing,
so the parser refuses both halves rather than guessing. When they are absent the API still starts and the
AI administration screens still work, but `POST /v1/ai/chat/completions` answers `AI_GATEWAY_UNAVAILABLE`
and `GET /v1/admin/ai/providers` reports `gatewayConfigured: false`.

No provider API key is ever read by this API. A provider row stores a credential **reference**
(`env:OPENAI_API_KEY`) that the gateway process resolves from its own environment, so provider secrets do
not enter this database, this API's responses, or its logs.

| Variable                | Required | Default | Description                                                                                                                                                     |
| ----------------------- | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_GATEWAY_BASE_URL`   | no       | none    | Origin of the internal gateway, e.g. `http://llm-gateway:4000`. `http` or `https`, no path, no credentials. Paired with the master key.                         |
| `AI_GATEWAY_MASTER_KEY` | no       | none    | Gateway master key the API presents as `Authorization: Bearer …`. 16–512 characters, supplied from a secret manager, never committed. Paired with the base URL. |
| `AI_REQUEST_TIMEOUT_MS` | no       | `20000` | Per-request deadline (1000–120000). On expiry the request fails `AI_GATEWAY_UNAVAILABLE` and its budget reservation is released rather than left held.          |
| `AI_MAX_OUTPUT_TOKENS`  | no       | `4096`  | Deployment-wide ceiling on requested output tokens (1–200000). The effective cap is the smallest of the caller's request, the workspace policy, and this value. |

## Billing (subscriptions and payments)

The three `RAZORPAY_*` variables are set **together or not at all**. When absent the API still starts and
reports billing as unconfigured. The secrets must be at least 16 characters and come from a secret manager.
Configuration errors name the variable and never print its value.

| Variable                      | Required | Default | Description                                                                            |
| ----------------------------- | -------- | ------- | -------------------------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`             | no       | none    | Razorpay API key id. Paired with the other two Razorpay variables.                     |
| `RAZORPAY_KEY_SECRET`         | no       | none    | Razorpay API key secret (16+ characters). Never committed.                             |
| `RAZORPAY_WEBHOOK_SECRET`     | no       | none    | Secret used to verify webhook signatures (16+ characters). Never committed.            |
| `BILLING_ENFORCEMENT`         | no       | `off`   | `off` or `on`. Entitlement limits are enforced only when `on`.                         |
| `BILLING_PAST_DUE_GRACE_DAYS` | no       | `3`     | Days of access kept after a failed payment (0–30).                                     |
| `BILLING_PROVIDER_TIMEOUT_MS` | no       | `10000` | Deadline for one provider call (1000–30000).                                           |
| `BILLING_RETURN_URL`          | no       | none    | Absolute `http`/`https` URL the hosted checkout returns to. No credentials in the URL. |

## Alerting

| Variable                 | Required | Default | Description                                                                                                                                                                                                                                  |
| ------------------------ | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALERT_WEBHOOK_URL`      | no       | none    | `https` URL that receives alert JSON (`code`, `severity`, `component`, `correlationId`, `timestamp`, `environment`). No credentials in the URL. Never logged or returned. When unset, alerts are logged as `ALERT_DESTINATION_UNCONFIGURED`. |
| `ALERT_COOLDOWN_SECONDS` | no       | `300`   | Seconds before the same alert code and component is sent again (10–86400).                                                                                                                                                                   |

## Backup and restore

| Variable                 | Required | Default                                            | Description                                                                                                                           |
| ------------------------ | -------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_DIR`             | no       | `./artifacts/backups`                              | Local directory for backup artifacts and their manifests. Git-ignored.                                                                |
| `BACKUP_DATABASE`        | no       | `saas`                                             | Database name `db:backup` dumps.                                                                                                      |
| `BACKUP_ROLE`            | no       | `RESTORE_ADMIN_ROLE`                               | Recovery role used by `db:backup`. Production must set a dedicated role.                                                              |
| `BACKUP_LABEL`           | no       | `remote` (`production` when `NODE_ENV=production`) | Label for a remote-URL backup.                                                                                                        |
| `BACKUP_DATABASE_URL`    | no       | none                                               | Connection string for the remote-URL backup script and a last-resort source for the object integrity check. Secret.                   |
| `BACKUP_ARTIFACTS_ROOT`  | no       | `./artifacts`                                      | Root directory that `ops:backup-status` reads.                                                                                        |
| `INTEGRITY_DATABASE_URL` | no       | none                                               | Recovery-role connection string for `ops:verify-objects`. Falls back to `MIGRATION_DATABASE_URL`, then `BACKUP_DATABASE_URL`. Secret. |
| `PGSSLMODE`              | no       | none                                               | libpq SSL mode passed to the remote-URL backup when the URL has no `sslmode`.                                                         |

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

| Variable                       | Required                 | Default                 | Description                                                                                                                                                                                      |
| ------------------------------ | ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEXT_PUBLIC_API_BASE_URL`     | outside development/test | `http://127.0.0.1:3001` | Absolute API base URL, no trailing slash, no credentials, no query. A production build **fails** without it rather than shipping a localhost build.                                              |
| `NEXT_PUBLIC_APP_ENV`          | no                       | `development`           | Cosmetic environment label rendered in the UI footer. Not a security boundary.                                                                                                                   |
| `NEXT_PUBLIC_API_TIMEOUT_MS`   | no                       | `8000`                  | Browser request timeout in milliseconds (250–60000).                                                                                                                                             |
| `NEXT_PUBLIC_CSRF_COOKIE_NAME` | no                       | `saas_csrf`             | Name of the double-submit CSRF cookie the browser reads. Public by design: the cookie is readable by script and is not a credential on its own (the matching server-side secret is the session). |
| `NEXT_PUBLIC_CSRF_HEADER_NAME` | no                       | `x-csrf-token`          | Header the browser echoes the CSRF cookie in. Must match `AUTH_CSRF_HEADER_NAME` on the API or every mutation fails `403`.                                                                       |
| `NODE_ENV`                     | set by the framework     | —                       | `production` for a production build; `readWebConfig()` refuses a production build without an API base URL.                                                                                       |

## Adding a variable

1. Add the read to `apps/api/src/config/parse-env.ts` (or `apps/web/lib/env.ts`) with a validation
   rule and a hardened default.
2. Add it to `.env.example` (or `apps/web/.env.example`) with a comment explaining the failure mode.
3. Add a row to this document.
4. Run `pnpm test` and `pnpm test:repo` — the repository suite checks that the parser, `.env.example`,
   and this document agree.
