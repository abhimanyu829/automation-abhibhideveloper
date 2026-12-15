# Local service start, stop, and reset

Runbook for the **local development** stack: the three dependency containers from
`compose.yaml` plus the two applications (`apps/api`, `apps/web`) run from the
workspace. Toolchain: `pnpm` 11.7.0, Node.js 24.22.0, Docker Compose v2. Primary
shell: **Windows PowerShell 5.1**. Related: `docs/operations/health-and-logs.md`.

> Everything here is local. **Staging and production are not configured and
> nothing has been deployed**; `compose.yaml` provisions local dependencies only.

| Component      | Image                       | Local endpoint    | Started by                              |
| -------------- | --------------------------- | ----------------- | --------------------------------------- |
| PostgreSQL     | `postgres:18.7-alpine3.25`  | `127.0.0.1:55832` | `pnpm infra:up` (`saas-postgres`)       |
| Redis          | `redis:8.12.2-alpine3.23`   | `127.0.0.1:56379` | `pnpm infra:up` (`saas-redis`)          |
| Object storage | `versity/versitygw:v1.12.0` | `127.0.0.1:59000` | `pnpm infra:up` (`saas-object-storage`) |
| API            | local build                 | `127.0.0.1:3001`  | `pnpm dev:api` (not a container)        |
| Web            | local build                 | `127.0.0.1:3000`  | `pnpm dev:web` (not a container)        |

Compose project `saas-platform`; volumes `saas-platform-postgres-data`,
`saas-platform-redis-data`, `saas-platform-object-data`; network
`saas-platform-backend`.

## 1. Prerequisites and environment files

```powershell
node -v                 # expect v24.22.0
pnpm -v                 # expect 11.7.0
docker compose version
pnpm setup:env          # once: creates .env and apps/web/.env.local, never overwrites
```

`setup:env` prints `create  .env (from .env.example)`, the same for
`apps/web/.env.local`, then `Environment files ready (2 created, 0 kept)`; a later
run prints `keep    .env (already exists)`. Neither file is committed, and Docker
Desktop must be running or the `infra:*` scripts report `failed to run docker`.

## 2. Start the stack and confirm it is healthy

Run `pnpm infra:up`: it executes `node infra/scripts/check-ports.mjs` first, then
`docker compose up -d --wait`, so "up" means _healthy_, not _started_.

```text
ok      PostgreSQL      127.0.0.1:55832
ok      Redis           127.0.0.1:56379
ok      Object storage  127.0.0.1:59000

All local ports are available.
```

Compose then creates `saas-platform-backend`, the three volumes, and the three
containers, blocking until each is healthy (`[+] Running 6/6`, `✔ Container
saas-postgres Healthy`, …). Re-running is safe: ports published by _this_ project
show as `ours ... (already published by this stack)` and Compose is a no-op.

```powershell
pnpm infra:status               # docker compose ps
```

Expect `saas-postgres`, `saas-redis`, `saas-object-storage` each
`Up ... (healthy)` with a `127.0.0.1:<port>->…` mapping; `(health: starting)` or
`(unhealthy)` means readiness is not proven yet. Per-port check:
`Test-NetConnection -ComputerName 127.0.0.1 -Port 55832` (`3001`/`3000` answer
`False` until section 3).

## 3. Migrate, then run both applications

```powershell
pnpm db:migrate                 # pnpm build:contracts && @saas/api db:migrate
pnpm db:status
```

```text
Target: postgres://127.0.0.1:55832/saas
Applied 0001_platform_metadata.sql (NNms)
Migrations applied this run: 1
```

The target line never contains credentials. A second run prints
`No pending migrations.` / `Migrations applied this run: 0`; `db:status` prints
`Applied migrations: 1` and `Pending migrations: 0`. `Modified applied
migrations: …` means an applied file was edited — restore it from version control
instead of retrying.

Then, in two terminals:

```powershell
pnpm dev:api                    # terminal A: 127.0.0.1:3001
pnpm dev:web                    # terminal B: 127.0.0.1:3000
curl.exe -s -o NUL -w "%{http_code}`n" "http://127.0.0.1:3001/api/v1/health/live"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready"
```

`dev:api` builds `@saas/contracts`, then runs `tsx watch src/main.ts`; in
`development` logs are human-readable, so expect `Mapped {/api/v1/health/live,
GET} route` and `API listening` with `port: 3001`. An invalid environment aborts
startup with `Invalid configuration (N problem(s)):` and exit code 78 — the port
is never bound. `dev:web` prints `- Local: http://localhost:3000` and `✓ Ready in
…`; open it, the "Live platform status" panel calls the API readiness endpoint.

`Ctrl+C` each app: the API logs `Shutdown signal received` then `Shutdown
complete`, closing the PostgreSQL pool, Redis connection, and S3 client. A wedged
dependency hits a 10-second deadline, logs `Shutdown deadline exceeded; forcing
exit`, and exits 1.

## 4. Logs

```powershell
pnpm infra:logs                                 # docker compose logs --tail=200, all services
docker compose logs -f --tail=200 postgres       # one service, following
pnpm dev:api 2>&1 | Tee-Object -FilePath artifacts/api-dev.log   # keep API logs for correlation
```

`pnpm infra:logs` is a snapshot, not a follow; `artifacts/**` is gitignored. Log
fields, levels, redaction, and `x-request-id` correlation:
`docs/operations/health-and-logs.md`.

## 5. Port conflicts

The preflight exits 1, so Compose never starts; it prints
`blocked PostgreSQL      127.0.0.1:55832 is already in use by another process`
plus a remediation hint naming `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`,
`STORAGE_HOST_PORT`, `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `REDIS_URL`, and
`STORAGE_ENDPOINT`. An invalid value fails the same way:
`error: POSTGRES_HOST_PORT must be a valid TCP port (received "…")`.

Find the owner, then pick one fix:

```powershell
node infra/scripts/check-ports.mjs
Get-NetTCPConnection -LocalPort 55832 -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess
Get-Process -Id <OwningProcess>
```

1. **Stop the other process** (another Compose project or a native PostgreSQL
   service), then re-run `pnpm infra:up`.
2. **Move this stack**: change the three `*_HOST_PORT` values in `.env` **and** the
   matching `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `REDIS_URL`,
   `STORAGE_ENDPOINT` in the same edit, then re-run `pnpm infra:up` and
   `pnpm db:migrate`. Changing one side only leaves a running API reporting
   `not_ready` with `connection refused`.

## 6. Stop (data preserved) versus reset (data destroyed)

```powershell
pnpm infra:down              # docker compose down: containers + network gone, volumes KEPT
pnpm infra:reset             # REFUSES: prints the data-loss warning, exits 1
pnpm infra:reset -- --yes    # deletes the three volumes, then rebuild:
pnpm infra:up
pnpm db:migrate
```

After `infra:down` the rows, stored objects, and the migration ledger survive
(`docker volume ls --filter name=saas-platform` still lists them), so the next
`infra:up` resumes with migrations already applied. `infra:reset` deletes the
local PostgreSQL database, the Redis volume, and every stored object; until it
receives `--yes` it prints `Refusing to reset local infrastructure without
confirmation.` and the `PERMANENTLY DELETE` list. The `--` separator is required:
`pnpm` consumes the first `--` and forwards `--yes` to
`infra/scripts/reset-infra.mjs`; if you still see `Refusing to reset …`, re-run
with it quoted: `pnpm infra:reset -- "--yes"`.

| Action                      | Containers | Network | Volumes / data | Needs `--yes` |
| --------------------------- | ---------- | ------- | -------------- | ------------- |
| `pnpm infra:down`           | removed    | removed | **kept**       | no            |
| `pnpm infra:reset -- --yes` | removed    | removed | **deleted**    | yes           |

## 7. Windows PowerShell 5.1 notes

| Situation         | Use                                                                           | Not                                   |
| ----------------- | ----------------------------------------------------------------------------- | ------------------------------------- |
| Calling the API   | `curl.exe -s -o NUL -w "%{http_code}" "<url>"`                                | `curl` (alias of `Invoke-WebRequest`) |
| URL with `?`/`&`  | quote the whole URL                                                           | bare `…ready?deps=redis&x=1`          |
| Script flags      | `pnpm db:restore -- --input <file> --database <name> --confirm-target <name>` | `pnpm db:restore --input …`           |
| Port check        | `Test-NetConnection -ComputerName 127.0.0.1 -Port 55832`                      | `nc`, `telnet`                        |
| Session variables | `$env:NODE_ENV = 'test'`, then `Remove-Item Env:NODE_ENV`                     | `export` / `unset`                    |
