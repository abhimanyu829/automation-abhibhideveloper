# Local setup

This is the authoritative "clone to running" path for Phase 1. It assumes a developer machine with
Node.js, pnpm, and Docker available. Everything below is idempotent and safe to re-run.

The documented primary shell is **Windows PowerShell 5.1**; macOS/Linux equivalents are noted where
they differ.

## 1. Prerequisites

| Requirement                    | Version                                                                 | How to check                               |
| ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------ |
| Node.js                        | `24.22.0` (pinned in `.node-version` / `.nvmrc`, enforced by `engines`) | `node --version`                           |
| pnpm                           | `11.7.0` (pinned in `package.json` → `packageManager`)                  | `pnpm --version`                           |
| Docker Desktop with Compose v2 | recent; must be **running, not paused**                                 | `docker version`, `docker compose version` |
| Git                            | any current version                                                     | `git --version`                            |

`engines` is enforced (`engine-strict=true` in `.npmrc`), so a wrong Node version fails at install
rather than at runtime.

Enable pnpm with Corepack if needed:

```powershell
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm --version   # must print 11.7.0
```

If Docker Desktop reports `Paused (manual)`, resume it from the Docker Desktop menu first; a paused
engine accepts TCP connections and then hangs, which shows up as a stalled `pnpm infra:up` or a
timed-out integration test.

## 2. Install dependencies

```powershell
pnpm install --frozen-lockfile
```

`--frozen-lockfile` is mandatory in CI and recommended locally: it fails if the manifest and the
lockfile disagree, instead of silently rewriting the lockfile.

## 3. Create the local environment files

```powershell
pnpm setup:env
```

This copies `.env.example` → `.env` and `apps/web/.env.example` → `apps/web/.env.local`, never
overwriting an existing file. Both files are git-ignored. Every value in them is a **disposable local
development credential**; staging and production supply their own values from a secret store.

## 4. Start the local dependency stack

```powershell
pnpm infra:up
```

What this actually does:

1. `infra/scripts/check-ports.mjs` reads the configured host ports (`55832`, `56379`, `59000` by
   default) and fails with an actionable message if any is held by a process that is not this compose
   project. Ports already published by `saas-platform` itself are treated as ours, so re-running is
   safe.
2. `docker compose up -d --wait` starts three services and blocks until **all health checks pass**:

| Service          | Image (pinned)              | Loopback port     | Health check                                        |
| ---------------- | --------------------------- | ----------------- | --------------------------------------------------- |
| `postgres`       | `postgres:18.7-alpine3.25`  | `127.0.0.1:55832` | `pg_isready`                                        |
| `redis`          | `redis:8.12.2-alpine3.23`   | `127.0.0.1:56379` | `redis-cli ping` with `REDISCLI_AUTH`               |
| `object-storage` | `versity/versitygw:v1.12.0` | `127.0.0.1:59000` | `GET /` answers `403 Forbidden` without credentials |

Inspect it with:

```powershell
pnpm infra:status          # docker compose ps
pnpm infra:logs            # last 200 lines from every service
```

## 5. Apply database migrations

```powershell
pnpm db:status             # what is applied / pending / mismatched
pnpm db:migrate            # apply pending migrations, once, explicitly
```

Migrations run as `saas_migrator` (schema owner), not as the runtime role, and never automatically at
application boot. See `docs/operations/database-migrations.md`.

## 6. Run the applications

Two terminals:

```powershell
pnpm dev:api      # http://127.0.0.1:3001  (NestJS, watch mode)
pnpm dev:web      # http://127.0.0.1:3000  (Next.js dev server)
```

Verify the API:

```powershell
Invoke-RestMethod http://127.0.0.1:3001/api/v1/health/live
Invoke-RestMethod http://127.0.0.1:3001/api/v1/health/ready
```

`live` must answer `200` with `status: ok` as long as the process is healthy. `ready` answers `200`
with `status: ready` only when PostgreSQL, Redis, and object storage all respond within their probe
timeouts; it answers `503` with the failing dependency when one does not. On macOS/Linux use `curl`
instead of `Invoke-RestMethod`.

Open http://127.0.0.1:3000 — the landing page performs a real readiness request and renders the
result. There are no placeholder controls anywhere in the UI.

## 7. Run the checks

```powershell
pnpm check                 # format:check, lint, typecheck, unit tests, repository checks
pnpm build                 # contracts + API + web production builds
pnpm test:integration      # API integration suite against the running local stack
pnpm test:runtime          # compose/recovery/container checks against the running local stack
```

Full detail, including which suite proves which behaviour, is in `docs/development/testing-guide.md`.

## 8. Stop, and reset only when you mean it

```powershell
pnpm infra:down            # stops containers, KEEPS the data volumes
pnpm infra:reset -- --yes  # destroys containers AND local data volumes (refuses without --yes)
```

`infra:down` preserves `saas-platform-postgres-data`, `saas-platform-redis-data`, and
`saas-platform-object-data`, so a normal stop/start keeps migrations and test objects.

## Troubleshooting

| Symptom                                          | Cause                                                                           | Action                                                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm infra:up` fails with "port already in use" | Another process (often another project's PostgreSQL) owns the port              | Stop that process, or set `POSTGRES_HOST_PORT` / `REDIS_HOST_PORT` / `STORAGE_HOST_PORT` **and** the matching URLs in `.env` together |
| `pnpm infra:up` hangs                            | Docker Desktop is paused or still starting                                      | Resume Docker Desktop; confirm with `docker desktop status` (Windows) or `docker info`                                                |
| API exits with a `ConfigurationError`            | A mandatory variable is missing or malformed                                    | Read the message — it names the variable, never the value — then fix `.env`                                                           |
| `ready` returns `503`                            | A dependency is down or slow                                                    | `pnpm infra:status`, then `pnpm infra:logs`; `?deps=database` isolates one dependency                                                 |
| `db:migrate` reports a checksum mismatch         | A committed migration file was edited after being applied                       | Do not edit applied migrations; add a new one, and restore/reset the local database                                                   |
| Web page shows "Platform unreachable"            | API not running, wrong `NEXT_PUBLIC_API_BASE_URL`, or CORS rejecting the origin | Check the API port, then confirm `WEB_ALLOWED_ORIGINS` contains `http://127.0.0.1:3000`                                               |
| Integration tests time out at connection         | Docker paused, or `.env` ports disagree with the containers                     | Resume Docker, re-run `pnpm setup:env`, verify `pnpm infra:status`                                                                    |
