# Phase 1 security baseline

- **Last verified against the code:** 2026-12-15
- **Applies to:** `saas-platform` v0.1.0 — Phase 1 (infrastructure foundation only)
- **Verification method:** every statement below was read out of the committed source, configuration, and tests. Where the repository does not implement a control, this document says so and lists it in [Known gaps deferred to later phases](#known-gaps-deferred-to-later-phases) instead of describing it as done.

Phase 1 is a foundation, not a product surface. The API exposes only `GET /api/v1/health/live`, `GET /api/v1/health/ready`, and `GET /api/v1/health/diagnostics` (which is a `404` unless `ENABLE_DIAGNOSTICS=true`, and which validation refuses in `production`). `apps/api/src/app.module.ts` imports configuration, logging, observability, database, cache, storage, and health modules — there are no identity, tenant, workflow, billing, or AI modules, and no empty stubs for them. `apps/api/test/integration/http-hardening.test.ts` asserts that every path in the generated OpenAPI document starts with `/api/v1/health`.

## What this phase has to protect

| Asset                                                                              | Where it lives today                                                                                                      |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Credentials: `saas_app` and `saas_migrator` passwords, Redis password, S3 key pair | `.env` locally (ignored); the API process memory after startup; a secret store in staging/production (not configured yet) |
| Validated configuration (`AppConfig`)                                              | Parsed once in `createApplication` and injected as an immutable value; never re-read from `process.env`                   |
| SaaS PostgreSQL data                                                               | Only `schema_migrations` and `platform_metadata`; no customer data exists yet                                             |
| Private object-storage contents                                                    | Bucket `saas-local-private`, objects under the `platform/` namespace only                                                 |
| Redis state                                                                        | Nothing durable: persistence off, `noeviction`, 256 MB cap, namespace `saas:`                                             |
| Logs and metric counters                                                           | stdout (pino JSON) and the in-process `InMemoryMetricSink`; redaction applied before emission                             |
| Repository and pipeline integrity                                                  | `.github/workflows/**`, `pnpm-lock.yaml`, ignore files, `.gitleaks.toml`, ESLint and Prettier config                      |
| Build artifacts                                                                    | `infra/docker/api.Dockerfile` and `web.Dockerfile` images, built by CI and asserted to run as non-root                    |

## Trust boundaries

| Boundary                          | Assets behind it                                                            | What enforces the boundary today                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser → web app                 | Rendered UI, `NEXT_PUBLIC_*` values (public by definition)                  | CSP and hardening headers emitted by `apps/web/next.config.ts`; no auth cookies or tokens exist yet                                                        |
| Browser → API                     | Health/readiness payloads                                                   | CORS allowlist from `WEB_ALLOWED_ORIGINS`; body limit; request timeout; typed validation                                                                   |
| Web app (server) → API            | Same public payloads                                                        | `apps/web/lib/api-client.ts` enforces an abort timeout and validates every response against the contract schema                                            |
| API → PostgreSQL                  | SaaS schema, `schema_migrations`, `platform_metadata`                       | `saas_app` runtime role (DML only); `saas_migrator` used only by the migration CLI; parameterized queries; statement timeouts                              |
| API → Redis                       | Ephemeral connection proof only; no durable data                            | `REDIS_KEY_PREFIX` namespace (`saas:` by default), `--requirepass`, bounded retries, `noeviction`, no persistence                                          |
| API → object storage (private S3) | Bucket `saas-local-private` and any object under the `platform/` namespace  | Server-side credentials only, private bucket, namespace assertion per operation, content-type and size limits, short-lived signed URLs                     |
| CI → repository                   | Source, lockfile, workflows, images                                         | `permissions: contents: read`, `persist-credentials: false`, frozen-lockfile install, Trivy + gitleaks + `pnpm audit`                                      |
| Developer machine → local stack   | Disposable local database, Redis, bucket, `.env`                            | Loopback-only published ports, disposable credentials from `.env.example`, ignored `.env` files                                                            |
| Platform → future Activepieces    | A separate system with its own credentials, database, and queues (Phase 5+) | Not present in this repository, by rule: `tests/repo/repository.test.ts` asserts no `@activepieces` package, no `activepieces` directory, no `.gitmodules` |

## Threat assumptions for this phase

- **Browser input is untrusted.** Every request may be malformed, oversized, or crafted; the API must reject rather than crash (`P1-API-005`, `P1-API-006`).
- **The application process may be compromised.** `saas_app` cannot create schema objects (`42501`), cannot read files outside its container, and never holds platform credentials beyond its own dependency credentials (`P1-DB-008`).
- **Local infrastructure is not a trust boundary.** Compose services publish on `127.0.0.1` only, but there is no TLS locally (`DATABASE_SSL=false`, `redis://`), and any process on the developer machine can reach those ports. The credentials there are disposable, published in `.env.example`, and never valid anywhere else.
- **The API process listens on `0.0.0.0`** (`apps/api/src/bootstrap.ts`), because the container must accept traffic from the platform ingress. Exposure is therefore controlled by the platform network policy, which is not defined in this repository yet (see ADR-0004).
- **CI and its logs are outside the trust boundary.** No real credential may reach a workflow; deploy workflows read `secrets.*` from GitHub environments and are preregistered, not executable.
- **Supply chain is assumed hostile.** Dependency installs are deterministic, transitive lifecycle scripts are disabled, and images plus the filesystem are scanned on every CI run.
- **No attacker is assumed to hold valid credentials**, because no credential-based authentication exists. The only reachable surface is public health data, and `P1-OBS-009` asserts it carries no topology or credential material.
- **Out of scope for this phase:** multi-tenant data isolation, workflow execution, payment data, and AI provider keys, because none of those features exist (see the gaps table).

## Secrets policy

- **Ignored by git** (`.gitignore`): `.env`, `.env.*` with `.env.example` re-included, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `secrets/`, `.secrets/`, plus local data (`docker-data/`, `pgdata/`, `artifacts/**`) and logs. `apps/web/.env.local` is covered by the `.env.*` pattern.
- **Enforced by tests:** `tests/repo/repository.test.ts` (`P1-REP-008`, `P1-REP-009`, `P1-REP-010`) asserts those ignore patterns exist and that no populated environment file is tracked.
- **Kept out of images:** `.dockerignore` excludes `.env`, `.env.*`, `*.pem`, `*.key`, `secrets`, `.git`, `docs`, and `tests`; CI additionally runs the API image and asserts no `.env` or `.env.local` exists inside it.
- **Scanned in CI:** gitleaks 8.28.0 with `.gitleaks.toml` (`useDefault = true`, narrow documented allowlist), plus Trivy `fs` scanning with `misconfig,secret` scanners, and `pnpm audit --audit-level=high`.
- **The allowlist is not a parking space.** `.gitleaks.toml` exempts exactly five literal local-development values and seven path patterns (`pnpm-lock.yaml`, both `.env.example` files, `docs/development/environment-variables.md`, and the three test trees); its header states that a real credential must be rotated, never allowlisted.
- **Local versus remote.** `.env.example` and `apps/web/.env.example` contain disposable values only and say so; `compose.yaml` is local-development infrastructure only. Staging and production must supply their own values from an approved secret store. The workflows already expect `secrets.STAGING_*` / `secrets.PRODUCTION_*` (including `*_DATABASE_URL`, `*_MIGRATION_DATABASE_URL`, `*_REDIS_URL`, `*_STORAGE_SECRET_ACCESS_KEY`), but **no secret manager is wired into this repository** — the provider, registry, domain, and store are an open decision recorded in [ADR-0004](../adr/0004-deployment-provider-and-environments.md), whose status is **pending owner decision**, and in [`docs/architecture/environment-matrix.md`](../architecture/environment-matrix.md).
- **Rotation rule.** Configuration is parsed exactly once, in `createApplication`, so a rotated credential takes effect only after the API restarts or rolls over; there is no hot reload. Local credentials are re-created by re-initialising the volume: `infra/docker/postgres/init/01-init-roles.sh` runs only on first creation of the data volume, so rotation locally means `pnpm infra:reset -- --yes` followed by `pnpm infra:up` and `pnpm db:migrate`. Remote rotation belongs to the secret store and the deployment process (open decision).
- **Configuration validation never echoes values.** `apps/api/src/config/parse-env.ts` reports `variable: message` pairs only, and `P1-API-002` asserts the error names `DATABASE_URL` without matching `postgres://`.

## Network policy

- **Local ports are loopback-only.** `compose.yaml` binds `127.0.0.1:${POSTGRES_HOST_PORT:-55832}:5432`, `127.0.0.1:${REDIS_HOST_PORT:-56379}:6379`, and `127.0.0.1:${STORAGE_HOST_PORT:-59000}:10000`; `P1-INF-004` fails the build if any published port omits `127.0.0.1` or contains `0.0.0.0`.
- **No public database, Redis, or storage-admin endpoint is described anywhere.** There is no proxy, tunnel, or ingress definition for those services in the repository. Remote topology is an open decision (ADR-0004).
- **CORS allowlist source.** `WEB_ALLOWED_ORIGINS` is the only source. Validation requires absolute `http`/`https` origins with no path, query, fragment, or embedded credentials, rejects `*` outside development/test, and makes the variable required in staging/production. `bootstrap.ts` passes the list as a static array and sets `credentials: true`; `P1-API-009`/`P1-API-010` assert an unapproved origin (for example `https://evil.example`) receives no `Access-Control-Allow-Origin` header.
- **Trusted proxy.** `TRUST_PROXY` defaults to `false`. When it is enabled, `bootstrap.ts` sets Express `trust proxy` to exactly `1` hop, so a client cannot spoof `X-Forwarded-For` through the ingress. Nothing else in the repository reads forwarded headers.
- **TLS for remote deployments.** Validation hard-fails when `staging`/`production` runs with `DATABASE_SSL=false` or a non-`rediss://` `REDIS_URL`, and when local-only conveniences (`STORAGE_FORCE_PATH_STYLE=true`, `STORAGE_AUTO_CREATE_BUCKET=true`, `ENABLE_DIAGNOSTICS=true`) are enabled there. HSTS is emitted only once a public `https://` base URL is configured (`security-headers.middleware.ts`, `next.config.ts`), and `P1-API-016` asserts it is absent on a plain-HTTP deployment. TLS termination itself is infrastructure-owned and not defined here (ADR-0004).
- **Response hardening.** The API sends `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store`, and disables `x-powered-by`.
- **Bounded request lifetime and size.** `bootstrap.ts` sets `server.requestTimeout` from `HTTP_REQUEST_TIMEOUT_MS` (15 s by default), `headersTimeout` to `min(timeout + 5 s, 65 s)`, and `keepAliveTimeout` to 5 s, which resists slowloris-style holds. `express.json` applies `HTTP_BODY_LIMIT` (1 MB by default) and `createBodyParserErrorHandler` converts parser failures into the standard envelope: `P1-API-005` asserts malformed JSON is a `VALIDATION_ERROR`, and `P1-API-006` asserts an oversized body is `PAYLOAD_TOO_LARGE`.
- **Images are untrusted build output.** Both Dockerfiles are multi-stage, run as the unprivileged `node` user (uid 1000), copy no `.env`, and install production dependencies only; CI proves the uid is non-zero and scans each image for `CRITICAL,HIGH` vulnerabilities.

## Local, staging, and production differences

`apps/api/src/config/parse-env.ts` is the single place where an environment changes behaviour. Everything below is enforced by validation and fails startup rather than degrading quietly.

| Behaviour                    | `development` / `test`                               | `staging` / `production`                                             |
| ---------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| `API_PUBLIC_BASE_URL`        | Optional                                             | Required                                                             |
| `WEB_ALLOWED_ORIGINS`        | Optional; `*` accepted                               | Required; a wildcard origin is rejected                              |
| `DATABASE_SSL`               | Defaults to `false`                                  | Defaults to `true` and must be `true`                                |
| `REDIS_URL` scheme           | `redis://` accepted                                  | Must be `rediss://`                                                  |
| `STORAGE_FORCE_PATH_STYLE`   | Defaults to `true` (local S3 servers)                | Must be `false` (virtual-host style)                                 |
| `STORAGE_AUTO_CREATE_BUCKET` | May be `true`; the bucket is created at startup      | Must be `false`; the bucket is provisioned by infrastructure-as-code |
| `ENABLE_API_DOCS`            | Defaults to `true`; Swagger served at `/api/v1/docs` | Must be `false`; enabling it is a validation error                   |
| `ENABLE_DIAGNOSTICS`         | May be `true`                                        | Must be `false` in `production`; otherwise a `404` is returned       |
| `DATABASE_URL` role          | Local `saas_app` role                                | Reserved admin/superuser role names are rejected                     |
| Infrastructure               | The `compose.yaml` stack                             | Not defined in this repository — open decision in ADR-0004           |

## Database and storage policy

The database has exactly two roles. The split between them is the core database control.

| Role            | Used by                         | Holds                                                                      | Explicitly denied                                |
| --------------- | ------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------ |
| `saas_migrator` | `pnpm db:migrate` / `db:status` | Database ownership, ownership of schema `public`, `usage, create`          | Superuser, `createdb`, `createrole`, replication |
| `saas_app`      | The API process at runtime      | `usage` on `public`, `select/insert/update/delete` on tables and sequences | `create` on `public`, ownership, superuser       |

- **Least privilege, created by `infra/docker/postgres/init/01-init-roles.sh`.** Both roles are created `nosuperuser nocreatedb nocreaterole noreplication nobypassrls`; the script makes the migrator the owner of the database, revokes all database privileges from `public`, grants `connect` only to the two roles, and sets default privileges so new migrator-owned tables and sequences are usable by the runtime role without a per-phase grant.
- **Runtime role cannot do DDL.** `P1-DB-008` asserts `rolsuper`, `rolcreatedb`, `rolcreaterole` are all `false` and that `create table` fails with SQLSTATE `42501`. `P1-DB-001` asserts `current_user` is `saas_app`.
- **Migrations are the only DDL path.** `pnpm db:migrate` runs `apps/api/src/database/cli/migrate.ts`, which prefers `MIGRATION_DATABASE_URL`, warns when it falls back to `DATABASE_URL`, takes the advisory lock `MIGRATION_ADVISORY_LOCK_KEY`, refuses `NODE_ENV=production` without `--allow-production`, and prints a credential-free target (`protocol//host:port/database`).
- **Parameterized queries only.** `DatabaseService.query(text, values)` is the single query helper; `P1-DB-009` proves the payload `'; drop table platform_metadata; --` is stored and returned as a literal and the table still exists.
- **Bounded work.** `connectionTimeoutMillis`, `statement_timeout`, `query_timeout`, and `idleTimeoutMillis` come from validated configuration; `P1-DB-010` asserts the server-side `statement_timeout` matches the configured value.
- **Private bucket, API-only access.** `P1-STO-005` asserts an anonymous `GET` returns `403`, and `P1-STO-010` asserts a signature-free URL for the same object is denied. Credentials live only in the API process.
- **Key namespace and traversal prevention.** `apps/api/src/storage/object-key.ts` validates every segment (no `..`, `/`, `\`, control characters, leading/trailing whitespace; restrictive character class), builds keys as `namespace/segment…`, and re-asserts namespace membership on every read, write, delete, and signed-URL minting. `P1-STO-007` asserts both a foreign namespace and `platform/../tenant-other/x.txt` are rejected.
- **Upload limits.** Content types are checked against a four-entry allowlist with no wildcards (`P1-STO-008`), and the object size cap is enforced before upload (`P1-STO-009`).
- **Signed URLs are short-lived and clamped.** `getSignedDownloadUrl` clamps the TTL to `[15, STORAGE_SIGNED_URL_TTL_SECONDS]`, and validation bounds that variable to `15–3600` seconds (60 by default). `P1-STO-010` asserts the emitted `X-Amz-Expires` value.

## Logging and redaction rules

- **One structured pipeline.** All logs are pino JSON with `service`, `version`, `environment`, an ISO timestamp, and a level label (`create-logger.ts`); NestJS framework logs are bridged through `NestPinoLogger` so they use the same redaction and truncation (2000 characters).
- **Central redaction, one file.** `apps/api/src/common/logging/redaction.ts` is the only place redaction paths are declared. It censors `password`, `currentPassword`, `newPassword`, `passwordHash`, `token`, `accessToken`, `refreshToken`, `idToken`, `sessionToken`, `apiKey`, `secret`, `clientSecret`, `authorization`, `cookie`, `set-cookie`, the database/Redis connection URLs, `accessKeyId`, `secretAccessKey`, `privateKey`, and `connectionString`, plus their `*.field` forms one level deep and the common `req.headers.*` placements. The censor is the literal `[Redacted]`, which lets an audit search the log pipeline for leaked material.
- **Why bodies are not logged by default.** `express.json` parses bodies so handlers can validate them, but no middleware logs request or response bodies. Bodies will carry customer data and (from a later phase) credentials; logging them would defeat the redaction list, which only knows field names. `DatabaseService` likewise logs the first line of SQL (max 200 characters), duration, and row count — never parameter values, "which will contain customer data once business modules arrive".
- **Correlation.** `x-request-id` is accepted only when it matches `^[A-Za-z0-9._:-]{8,128}$`, otherwise replaced with a UUID; the id actually used is echoed in the response header, carried into every log line via `AsyncLocalStorage` (`P1-API-011`, `P1-API-012`, `P1-API-013`), and repeated in the error envelope (`P1-OBS-007`).
- **Assertions, not intentions.** `P1-OBS-008`, `P1-DB-015`, `P1-RED-008`, and `P1-STO-011` scan captured logs and responses for the repository's local credentials, `postgres://`, `redis://`, the local port numbers, the storage secret, and `X-Amz-Signature`. `P1-STO-006` and `P1-DB-002` prove invalid credentials fail with a sanitized reason.
- **Metric labels stay bounded.** `HttpMetricsInterceptor` records the matched route pattern, never the raw path, because raw paths contain ids.

## CI and supply-chain controls

`.github/workflows/ci.yml` runs four jobs and contains no `continue-on-error` anywhere — a failing required step fails the pipeline, and the file's header forbids adding one.

| Job           | Mandatory steps                                                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quality`     | `pnpm install --frozen-lockfile`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:repo`, `pnpm build`                                                  |
| `integration` | `pnpm setup:env`, `pnpm infra:up` (with `--wait`), `pnpm db:migrate`, `pnpm db:status`, `pnpm test:integration`, `pnpm test:runtime`, service logs on failure, `infra:down` always |
| `containers`  | build both images, assert `id -u` is not `0` for both, assert no populated `.env` inside the API image, Trivy image scan `CRITICAL,HIGH` with `exit-code: 1` and `ignore-unfixed`  |
| `security`    | `pnpm audit --audit-level=high`, gitleaks 8.28.0 `detect --redact` with `.gitleaks.toml`, Trivy `fs` scan (`misconfig,secret`, `CRITICAL,HIGH`, `exit-code: 1`)                    |

Supporting controls: `permissions: contents: read` for the workflow and `persist-credentials: false` on every checkout; `.npmrc` sets `engine-strict=true`, `save-exact=true`, and `enable-pre-post-scripts=false` so transitive dependency lifecycle scripts do not run; `tests/repo/repository.test.ts` asserts the lockfile satisfies a frozen install, that `@nestjs/core`, `pg`, `ioredis`, `@aws-sdk/client-s3`, `pino`, `next`, `react`, and `zod` are pinned to exact versions, and that Compose images carry numeric tags rather than `:latest`.

## How these controls are verified

| Control                                         | Asserted by                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Configuration fails fast without echoing values | `P1-API-002`, plus `apps/api/test/unit/config.test.ts`                                                                      |
| Log redaction of credential fields              | `P1-OBS-013`, `P1-OBS-014`, `P1-OBS-008`, `P1-DB-015`, `P1-RED-008`, `P1-STO-011`                                           |
| Request correlation and id sanitisation         | `P1-API-011`, `P1-API-012`, `P1-API-013`, `P1-OBS-007`, `apps/api/test/unit/request-id.test.ts`                             |
| CORS allowlist behaviour                        | `P1-API-009`, `P1-API-010`                                                                                                  |
| Error envelopes never leak internals            | `P1-API-008`, `P1-API-004`, `P1-API-005`                                                                                    |
| Database least privilege and parameterization   | `P1-DB-001`, `P1-DB-008`, `P1-DB-009`, `P1-DB-010`                                                                          |
| Private bucket and object-key namespace         | `P1-STO-005`, `P1-STO-006`, `P1-STO-007`, `P1-STO-008`, `P1-STO-009`, `P1-STO-010`, `apps/api/test/unit/object-key.test.ts` |
| Compose hardening, loopback ports, pinned tags  | `P1-INF-001` to `P1-INF-011` across `tests/repo/compose.test.ts` and `tests/runtime/images.test.ts`                         |
| Ignore files and lockfile determinism           | `P1-REP-001` to `P1-REP-010`                                                                                                |
| Configuration surface versus `.env.example`     | `P1-CFG-001` to `P1-CFG-010` in `tests/repo/configuration.test.ts`                                                          |
| The CI and deployment workflows themselves      | `P1-CI-001` to `P1-CI-012` in `tests/repo/ci.test.ts`                                                                       |
| Backup, restore, and container health checks    | `tests/runtime/recovery.test.ts`, `tests/runtime/infrastructure.test.ts`, `tests/runtime/images.test.ts`                    |

### Scanners executed against this repository

The scanner gates above are defined in CI, which has never run (no remote). To avoid reporting a
scanner as "active" purely because a workflow mentions it, the same tools were downloaded and run
locally against the committed tree. These are the exact commands and results:

| Scanner                         | Command                                                                          | Result                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| gitleaks 8.28.0                 | `gitleaks detect --source . --config .gitleaks.toml --redact --log-opts "--all"` | **5 commits scanned, ~986 KB, no leaks found** (exit 0)                                    |
| Trivy 0.77.0 (secrets)          | `trivy fs --scanners secret .`                                                   | **0 findings** across tracked files                                                        |
| Trivy 0.77.0 (misconfiguration) | `trivy fs --scanners misconfig --skip-dirs node_modules .`                       | **0 misconfigurations** in `infra/docker/api.Dockerfile` and `infra/docker/web.Dockerfile` |
| Trivy 0.77.0 (vulnerabilities)  | `trivy fs --scanners vuln --severity HIGH,CRITICAL pnpm-lock.yaml`               | **0 HIGH, 0 CRITICAL**                                                                     |
| pnpm audit                      | `pnpm audit --audit-level=high`                                                  | **No known vulnerabilities found**                                                         |

Scanning the full git history matters more than scanning the working tree: a credential deleted in a
later commit is still recoverable from history, which is why `--log-opts "--all"` is used. Trivy's
Dockerfile check is an independent second opinion on the image hardening rules that
`tests/runtime/images.test.ts` asserts (non-root `USER`, pinned base image, no credentials copied).

The scanners are intentionally **not** vendored into the repository: they are large binaries, they
change often, and CI pins its own versions. Reproduce a run by installing the tool and executing the
command above; nothing in the repository is required beyond `.gitleaks.toml`.

## Known gaps deferred to later phases

| Gap                                         | Current state in this repository                                                                                                                                                                                                                                                     | Deferred to                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Authentication and session design           | Nothing. No login, session, token, or CSRF handling exists. CORS sets `credentials: true` but no code sets a cookie. The HttpOnly-cookie-versus-bearer-token choice is undecided.                                                                                                    | Identity phase; needs an ADR                                                                     |
| Tenant isolation depth                      | Nothing. Only `schema_migrations` and `platform_metadata` exist (`P1-DB-004`); there is no tenant column, no RLS policy, no scoped query helper. Row-level security versus application-level scoping is open.                                                                        | Tenancy phase                                                                                    |
| Workflow sandboxing                         | Nothing. No workflow engine, executor, or code-evaluation path. Activepieces stays a separate system with its own credentials (Phase 5+).                                                                                                                                            | Workflow execution phase                                                                         |
| SSRF defence in workflow execution          | Nothing. The only outbound calls are to configured S3, PostgreSQL, and Redis endpoints; no HTTP-egress allowlist, DNS re-resolution guard, or private-address block exists because nothing makes user-defined outbound calls.                                                        | Workflow execution phase                                                                         |
| Payment security                            | Nothing. No billing code, no PCI scope, no webhook signature verification.                                                                                                                                                                                                           | Billing phase                                                                                    |
| AI provider secret handling                 | Nothing. No provider keys, no envelope encryption, no per-tenant key storage.                                                                                                                                                                                                        | AI governance phase                                                                              |
| Administrative access                       | Nothing. No admin route exists or is advertised in OpenAPI (`P1-API-015` asserts only health paths). No break-glass procedure or admin audit trail.                                                                                                                                  | Admin phase                                                                                      |
| CSP nonce hardening                         | Partial. `script-src` still needs `'unsafe-inline'` for Next.js inline bootstrap scripts; `next.config.ts` documents the nonce migration as Phase 11 work that also affects app-shell caching.                                                                                       | Phase 11 (hardening)                                                                             |
| Image digest pinning                        | Partial. Compose pins exact tags and rejects `:latest`; Dockerfiles pin base images by tag (`node:24.22.0-alpine3.23`). No image is referenced by `@sha256` digest, and no registry mirror is configured.                                                                            | Hardening phase                                                                                  |
| Request rate limiting and abuse defence     | Nothing. The `RATE_LIMITED` error code exists in the contract, but no limiter, throttle module, or WAF is configured, and nothing in the code emits that code.                                                                                                                       | Platform hardening                                                                               |
| Deployment target, domain, and secret store | Nothing selected. `.github/workflows/deploy-staging.yml` and `deploy-production.yml` are preregistered and deliberately non-executable: the rollout steps `exit 1`, and no registry, hostname, provider, or secret manager is configured.                                            | [ADR-0004](../adr/0004-deployment-provider-and-environments.md) — status: pending owner decision |
| Documentation completeness                  | `tests/repo/docs.test.ts` (`P1-DOC-001`) requires each baseline document, including `docs/phase-reports/phase-1-completion-report.md`, to exist with a minimum amount of real content, so a missing or placeholder document fails `pnpm test:repo` instead of being silently absent. | Documentation                                                                                    |

## Related documents

- [`SECURITY.md`](../../SECURITY.md) — private vulnerability reporting and supported versions.
- [`CONTRIBUTING.md`](../../CONTRIBUTING.md) — quality gates, review rules for infrastructure and secret-handling changes.
- [`docs/development/coding-standards.md`](../development/coding-standards.md) — the conventions that keep these controls enforceable.
- [`docs/adr/0004-deployment-provider-and-environments.md`](../adr/0004-deployment-provider-and-environments.md) — status **pending owner decision**: cloud provider, region, registry, domain, TLS termination, and secret store.
- [`docs/architecture/environment-matrix.md`](../architecture/environment-matrix.md) — the authoritative per-environment matrix.
