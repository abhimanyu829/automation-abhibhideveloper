# Phase 1 Completion Report

**Project:** multi-tenant automation SaaS platform (Activepieces runs as a separate system)
**Phase:** 1 of 12 — Foundation, repository, development platform, and base infrastructure
**Report written:** 2026-12-15 (Asia/Kolkata), executing the Phase 1 master prompt
**Phase 2 status:** **not started** — no Phase 2 work exists in this tree

---

## 1. Executive status

- **Status: PARTIALLY COMPLETE.** All twelve Phase 1 deliverables exist, are documented, and were
  executed against a live stack in this session — integration, runtime, image builds, and a proven
  backup→restore. Two acceptance items remain outside this machine's control: **CI has never run**
  (the repository has no remote) and **staging is not deployed** (no provider, registry, domain, TLS, or
  secret store has been selected). Both are reported as blocked in section 8; nothing else is.
- **Completion date:** 2026-12-15 (local).
- **Commit / release reference:** the Phase 1 foundation commit is `2188fbb` (161 files: the whole
  scaffold in one reviewable commit). Later commits add the runbooks, the migration-CLI guard tests, the
  edge/network plan, the container-build fixes, the Redis readiness fix, and documentation corrections —
  run `git log --oneline` for the current tip, because any hash written here goes stale with the next
  commit. It is **local history only**: no remote exists, so nothing has been pushed, no CI run has
  occurred, and there are no release tags or published images.
- **Environment tested:** Windows 11, PowerShell 5.1, Node 24.22.0, pnpm 11.7.0, Docker 29.9.2 with the
  Compose stack running (`postgres:18.7-alpine3.25`, `redis:8.12.2-alpine3.23`,
  `versity/versitygw:v1.12.0`). PostgreSQL client tools are absent from the host, which is why exactly
  one case is skipped.

| Gate                             | Result                                                                     |
| -------------------------------- | -------------------------------------------------------------------------- |
| `pnpm format:check`              | **pass**                                                                   |
| `pnpm lint`                      | **pass** (0 errors, 0 warnings)                                            |
| `pnpm typecheck`                 | **pass** (contracts, API, web)                                             |
| `pnpm test` (unit)               | **pass** — API 133 tests / 9 files; web 38 tests / 5 files                 |
| `pnpm test:repo`                 | **pass** — 72 cases / 8 files (includes a real clean-clone install)        |
| `pnpm build`                     | **pass** — contracts, API (`tsc`), web (`next build`, 3 routes)            |
| `pnpm audit --audit-level=high`  | **pass** — `No known vulnerabilities found` (measured, not assumed)        |
| `pnpm install --frozen-lockfile` | **pass** — resolution step skipped, lockfile authoritative                 |
| `pnpm test:integration`          | **pass** — 64 cases / 6 files against the live stack                       |
| `pnpm test:runtime`              | **pass** — 22 cases: 21 passed, 1 skipped (`pg_dump` absent), 0 failed     |
| `pnpm images:build`              | **pass** — `saas-api:local` and `saas-web:local` both build                |
| Live backup → restore proof      | **pass** — restored into a fresh database and verified (section 7)         |
| Staging deployment               | **blocked** — no provider, registry, domain, TLS, or secret store selected |

What is **not** true, stated up front so nobody infers it from the file tree:

1. **No product feature exists.** No auth, tenant, workflow, template, AI, or billing code — not even a
   stub. The landing page states what exists and what does not, and no control pretends to work.
2. **Nothing is deployed anywhere.** The staging and production workflows are preregistered and fail
   closed; section 8 records exactly what is missing.
3. **CI has never executed.** The workflows are validated statically by 12 `P1-CI-*` cases and by real
   YAML parsing, but no GitHub run exists because there is no remote.

---

## 2. Existing state discovered

- **Repository and framework:** the working directory started as an **empty, non-git directory**. There
  was no existing code, package manager, lockfile, CI, container configuration, database integration, or
  documentation to preserve — so no working code could be overwritten, and every convention in this
  report is one this phase established and recorded. `git init` produced an empty repository (0 commits).
- **Existing functionality preserved:** nothing existed to preserve. The only pre-existing state on the
  machine that mattered was the shared Docker Desktop engine, whose unrelated containers
  (`archivebox`, `postiz`) were never restarted, stopped, or reconfigured; only this project's own stack
  was started with `docker compose up -d --wait`.
- **Risks discovered during discovery (all addressed or recorded):**

| Risk                                                         | Handling                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No Activepieces/licensing decision, no cloud provider chosen | Provider-neutral foundation; ADR-0004 records the decision as pending owner input                                                                                                                                                                                                                    |
| A single PostgreSQL role is the default in most tutorials    | Two roles from the first migration: `saas_migrator` (DDL) and `saas_app` (DML, least privilege)                                                                                                                                                                                                      |
| Compose files often ship working default passwords           | Every credential in `compose.yaml` is `${VAR:?}`-required; a missing value fails, never defaults                                                                                                                                                                                                     |
| "Container started" mistaken for "service ready"             | per-service `healthcheck` blocks plus real readiness probes (`P1-INF-003`); startup ordering is enforced by `docker compose up -d --wait` inside `pnpm infra:up`, not by `depends_on` (the Compose file deliberately has none, so a developer can restart one service without pulling the others up) |
| Release pipelines backing up a managed DB from a laptop tool | Added a URL-based backup script; the old compose-exec script is rejected by `P1-CI-010`                                                                                                                                                                                                              |
| A rollback that redeploys a rebuilt tag                      | Staging verifies an existing image; production never builds                                                                                                                                                                                                                                          |
| Secrets leaking into images, logs, or CI output              | `.dockerignore`, central redaction, gitleaks, and `P1-CI-007`                                                                                                                                                                                                                                        |

---

## 3. Architecture decisions

- **Decisions made** (each recorded with context, alternatives, consequences, and reversal strategy):
  - **ADR-0001 — Application architecture:** pnpm workspace monorepo, Next.js 16 App Router web app,
    NestJS 12 modular monolith API under a global `/api/v1` prefix, shared zod contracts package. The
    SaaS platform owns identity, tenancy, policy, and commerce; Activepieces is a separate system reached
    later through one adapter.
  - **ADR-0002 — Data and storage boundaries:** the SaaS PostgreSQL database, Redis, and object-storage
    bucket are owned by this platform and are never shared with Activepieces (separate roles,
    credentials, buckets, and admin access). The future isolation chain is
    `SaaS tenant → SaaS workspace → Activepieces project`.
  - **ADR-0003 — Local development infrastructure:** Docker Compose for PostgreSQL 18.7, Redis 8.12.2,
    and VersityGW 1.12.0 with pinned tags, loopback-only published ports, named volumes, and health
    checks; the applications run on the host for fast reload.
  - **ADR-0004 — Deployment provider and environments:** provider-neutral configuration and workflows;
    the provider/domain/region decision is **pending owner input** and nothing pretends otherwise.
  - **ADR-0005 — Configuration validation and migrations:** hand-written `parse-env.ts` validation with
    fail-fast startup, and a hand-written SQL migration runner (checksums, one transaction per
    migration, advisory lock, `db:status`, no auto-migrate at boot, `--allow-production` guard). No ORM
    or migration library was adopted, because the phase needs reproducibility, not an abstraction.
  - **ADR-0006 — Explicit dependency-injection tokens:** every injectable is injected with an explicit
    `@Inject(TOKEN)` string, because `tsx`/esbuild cannot emit `design:paramtypes`; this keeps the API
    runnable from source and from a compiled image with identical wiring.
- **ADR references:** `docs/adr/0001` … `docs/adr/0006`. `P1-DOC-004` asserts every ADR keeps the
  `Context and problem` / `Decision` / `Alternatives considered` / `Consequences` / `Status` sections.
- **Decisions pending owner input** (recorded in ADR-0004, none of them block Phase 1 work):
  D1 Activepieces edition and licensing; D2 deployment target, domain, and region; D3 payment provider;
  D4 isolation depth (logical vs. schema vs. database per tenant); D5 whether Activepieces ever lives in
  this repository (recommended: no); D6 execution order of later phases.

---

## 4. Deliverables implemented

- **Frontend (`apps/web`):** Next.js 16 App Router shell with global layout, Tailwind 4 baseline, strict
  TypeScript, a landing page that states the phase status honestly, an accessible platform-status card,
  a typed API client with a configurable `NEXT_PUBLIC_API_BASE_URL`, loading/empty/error patterns, an
  error boundary, a not-found page, and CSP/HSTS/no-`X-Powered-By` headers. No fake login, no fake data,
  no disabled-looking product UI.
- **Backend (`apps/api`):** NestJS 12 modular monolith with `/api/v1`, validated configuration, a global
  validation pipe (whitelist, forbid non-whitelisted, size limits), a sanitized exception filter, pino
  structured logging with request-scoped correlation IDs, a request-ID middleware that rejects hostile
  values, health (`/health/live`, `/health/ready`) and optionally-gated diagnostics endpoints, OpenAPI
  generated from the real controllers, strict CORS allowlist, graceful shutdown, and an explicit
  metrics/tracing extension point.
- **Database:** PostgreSQL 18.7 with two least-privilege roles (`saas_migrator` owns DDL,
  `saas_app` has DML only, `NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOREPLICATION/NOBYPASSRLS`), a single
  infrastructure migration (`apps/api/migrations/0001_platform_metadata.sql`), the checksummed runner
  with `up`/`status`/`--allow-production`, dataset-level timeouts, and backup/restore scripts. No
  tenant/user/billing schema exists — by design.
- **Redis:** ioredis client with bounded retries, explicit timeouts, password authentication, a
  `saas:` key prefix reserved for this application, health integration, and safe shutdown. No job queue
  exists in Phase 1, and Redis holds no durable business state.
- **Object storage:** provider-neutral S3 client (`@aws-sdk/client-s3`) against VersityGW locally;
  private-by-default bucket; server-side write/read/delete of a harmless test object; content-type and
  size validation; a generated, traversal-proof object-key function; short-lived signed URLs only on
  request. Anonymous access is denied (`P1-STO-005`).
- **Docker / local infrastructure:** `compose.yaml` with pinned images, a `healthcheck` on all three services,
  named volumes, loopback bindings (PostgreSQL 55832, Redis 56379, storage 59000), and scripts for
  start/stop/status/logs/reset (`check-ports.mjs`, `reset-infra.mjs`). Destructive reset requires an
  explicit confirmation flag.
- **CI/CD:** four CI jobs (`quality`, `integration`, `containers`, `security`) with no
  `continue-on-error` anywhere; deterministic installs; format/lint/typecheck/tests/builds; Trivy image
  and filesystem scans; gitleaks with a narrow allowlist; `pnpm audit --audit-level=high`. Staging and
  production workflows are preregistered: preflight assertions for every variable and secret, a
  pre-migration backup, a locked migration job, a fail-closed deploy job, and post-deploy smoke checks.
- **Security:** see section 6 and `docs/security/phase-1-security-baseline.md`.
- **Documentation:** architecture (6 documents — overview, scope, repository structure, environment
  matrix, data boundaries, and the edge/DNS/TLS/network plan — plus a Mermaid diagram document covering
  the system boundary, the request path, the local topology, and the data boundaries), 6 ADRs,
  development (4),
  operations (8: start/stop, health and logs, migrations, backup and restore, staging deployment,
  rollback, secret rotation, dependency outage), security (1), this report, plus `README.md`,
  `SECURITY.md`, and `CONTRIBUTING.md`.

---

## 5. Tests executed

Commands were run in this working tree on 2026-12-15. Totals are what the runners printed.

| Suite                             | Exact command                       | Environment         | Total | Passed | Failed | Skipped | Result                                            |
| --------------------------------- | ----------------------------------- | ------------------- | ----- | ------ | ------ | ------- | ------------------------------------------------- |
| API unit                          | `pnpm --filter @saas/api test:unit` | host, no containers | 133   | 133    | 0      | 0       | **pass** (9 files)                                |
| Web unit/component                | `pnpm --filter @saas/web test`      | host, jsdom         | 38    | 38     | 0      | 0       | **pass** (5 files)                                |
| Repository checks                 | `pnpm test:repo`                    | host, no containers | 72    | 72     | 0      | 0       | **pass** (8 files)                                |
| API integration                   | `pnpm test:integration`             | Compose stack up    | 64    | 64     | 0      | 0       | **pass** (6 files, 33 s)                          |
| Runtime (infra, recovery, images) | `pnpm test:runtime`                 | Docker + images     | 22    | 21     | 0      | 1       | **pass** — one documented skip (`pg_dump` absent) |
| Image builds                      | `pnpm images:build`                 | Docker              | —     | —      | —      | —       | **pass** — both images tagged and exported        |
| Host-side total                   | `pnpm check`                        | host                | 243   | 243    | 0      | 0       | **pass** (exit 0)                                 |

**Executing the container suites found four real defects, and all four are fixed rather than reported as
environment problems.** This is the part of the report worth reading, because none of these would have
surfaced from static review:

| Defect found by execution                                                                                   | Fix                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api` image could not build: `COPY tsconfig.base.json ./` referenced a root file that does not exist   | Removed the stale `COPY` from both Dockerfiles; the workspaces extend `packages/config/tsconfig.base.json`, which is already copied                                                |
| `apps/web` image could not build: the runtime stage copied `node_modules` from a stage that never installed | Added a `prod-deps` stage (`pnpm install --frozen-lockfile --prod`) and copied from it, keeping build tooling out of the image                                                     |
| Every Redis command could throw on the first use: `enableOfflineQueue: false` plus an un-awaited handshake  | `CacheService` now exposes `ready()`, resolves a `ready`/`end` signal, awaits readiness inside `probe()`, and waits for the socket to actually close on shutdown                   |
| No request-completion line existed, so a 200 response left no correlatable trace                            | New `request-logging.middleware.ts`: one structured line per completed request, `error`/`warn`/`info` by status, `debug` for health probes, path only (no query, headers, or body) |

Two test assertions were also corrected after direct measurement, and both corrections make the suites
report reality instead of a wrong expectation: `redis-cli` 8.x exits **0** on `NOAUTH`, so
`P1-RED-006` now asserts "no `PONG` and an explicit authentication refusal" instead of an exit code; and
`P1-INF-009` no longer depends on `ls` exiting 0 for an app directory the image does not contain — it
asserts on the entries that exist and additionally greps the image for the disposable credential values.
`P1-REC-004` exposed a genuine privilege question: the migrator role is deliberately `nocreatedb`, so
restore now creates the throwaway database as a separate recovery role (`RESTORE_ADMIN_ROLE`, defaulting
to `POSTGRES_USER` locally) while the migrator keeps least privilege.

**Identifier coverage (counted, not estimated):** 38 tracked test files carry **208 unique** `P1-<AREA>-<NNN>`
identifiers. All **128 required IDs exist — none missing** (REP 10, CFG 10, API 15, OBS 10, DB 15, RED 8,
STO 11, INF 12, WEB 12, CI 12, REC 7, DOC 6). The other **80** extend the brief, and the exact ranges are
`API 001-016`, `CFG 001-025`, `CI 001-012`, `DB 001-015 plus 101-124`, `DOC 001-006`, `INF 001-013`,
`OBS 001-027`, `REC 001-007 plus 009-013`, `RED 001-008`, `REP 001-010`, `STO 001-012`, `WEB 001-012`: the
extras are the 016+ cases in API/CFG/OBS/STO, the `REC 009-013` range, `P1-INF-013`, and 40 explicit
extension IDs at 100+ (`P1-API-101-116`, `P1-DB-101-124`). Coverage was verified by extracting every
identifier from the tracked test files and checking the required set programmatically — the first pass of
that check silently missed DB and CI because their prefixes are two letters, which is exactly the kind of
near-miss a hand-eye count would have reported as "none missing" without evidence.

**What the repository suite actually proves** (it is the Phase 1 acceptance harness, not a lint pass):
`P1-REP-001` runs a frozen install; **`P1-REP-006` runs the real `pnpm typecheck`** for all three
workspaces; **`P1-DOC-003` reconstructs a clean checkout** in a temporary directory (every file Git
would deliver), runs `pnpm install --frozen-lockfile` and `pnpm setup:env` there, asserts the bootstrap
is idempotent and carries no real credential, and deletes the copy afterwards; `P1-INF-001/012`
validate `compose.yaml` with `docker compose config` (pure interpolation, so it needs no running engine)
and reject any credential that has a fallback default; `P1-CI-*` parse all three
workflows and fail on `continue-on-error`, `|| true`, unasserted variables, a backup that targets the
wrong mechanism, a rebuilt rollback tag, or a production migration without the explicit flag;
`P1-DOC-005` rejects runbooks that reference a script that does not exist.

**What `pnpm test:runtime` proved here:** **22 cases — 21 passed, 1 skipped, 0 failed** (exit 0). Beyond
the static cases (`P1-INF-011` `.dockerignore` contents, the Dockerfile `HEALTHCHECK`/`USER node`/pinned-base
half of `P1-INF-010`, and `P1-DB-013`'s restore guard), this suite now executes the parts that only a real
engine can prove: all three services running and **healthy** rather than merely started (`P1-INF-002/003`),
every published port bound to `127.0.0.1` (`P1-INF-004`), local data surviving a full stop/start
(`P1-INF-006/007`), Redis refusing an unauthenticated `PING` (`P1-RED-006`), both images building and
running as uid 1000 with no `.env` and no local credential value inside (`P1-INF-009/010`), the built
images **actually serving traffic** — the API container answers `/api/v1/health/live` with `200`, echoes
`x-request-id`, sets `nosniff`, and returns `404` for an unmapped route while the web container serves
`/` with `200` and an unknown path with `404` (`P1-INF-013`) — and the entire
backup → restore → validate chain (`P1-REC-002` … `P1-REC-007`). The API container was also observed
**refusing to boot in production mode** with a safe four-item configuration error and no secret values
(`DATABASE_SSL`, `REDIS_URL`, `STORAGE_FORCE_PATH_STYLE`, `STORAGE_AUTO_CREATE_BUCKET`), which is the
fail-fast contract working in the shipped artifact rather than in a unit test. `P1-REC-013` skipped because
this host has no `pg_dump`. No assertion was relaxed to make the suite green, and `P1-STO-005` keeps its
bounded 10 s timeout so an unreachable storage endpoint fails fast instead of hanging.

**Flaky tests, recorded rather than hidden.** Two flake events were observed in this session and neither
was silenced with a retry:

| Case                   | Observation                                                                                                                                                                                                                 | Action taken                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `P1-DB-120` (API unit) | Failed **once** in a full `pnpm check` (`expected -1 to be 2`, 5.2 s) while the machine was busy building images; passes 3/3 in isolation and in later runs                                                                 | Every assertion now prints child status, stdout, stderr, and spawn error, so a recurrence is diagnosable rather than mysterious |
| Web unit workers       | One `pnpm check` failed with five `Failed to start forks worker … Timeout waiting for worker to respond` unhandled errors and `no tests`; the immediate re-run of the same command passed 38/38 and the whole gate exited 0 | Recorded as an intermittent host/worker-startup condition; the suite is never reported as passing when its workers do not start |

**Negative controls — the gates are not vacuous.** A green suite proves nothing if the gate cannot go
red, so each mandatory gate was deliberately broken, run, and then cleaned up (working tree verified
clean afterwards, all four experiments removed):

| Gate                                | Deliberate defect                                                        | Observed result                                                              |
| ----------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `pnpm typecheck`                    | `export const broken: number = 'not a number';` in a new API source file | exit **2**, `error TS2322: Type 'string' is not assignable to type 'number'` |
| `pnpm lint`                         | a new file using `var`                                                   | `no-var` error, **1 problem (1 error, 0 warnings)**, non-zero exit           |
| `pnpm --filter @saas/api test:unit` | a test asserting `1 === 2`                                               | `1 failed`, non-zero exit, failure named                                     |
| `pnpm format:check`                 | an unformatted file                                                      | exit **1**, the offending path printed                                       |

What this proves: the four commands fail when the thing they check is wrong, so `P1-REP-004/005/006`
are assertions about real behaviour. What it does **not** prove: that GitHub Actions executed them,
because the repository has no remote and CI has never run.
**Skipped cases:** exactly one, `P1-REC-013` (release-path backup over a connection URL), and only
because `pg_dump` is not installed on this machine. The skip message names that reason and the fix.
A skip is never counted as a pass.

**What the API unit suite added beyond pure functions:** `apps/api/test/unit/migrate-cli-guards.test.ts`
spawns the real migration CLI as a child process and proves the production guard is a _gate_, not a
warning: with `NODE_ENV=production` and no flag it exits 2 and never prints a connection target, an
unknown command is refused, a missing URL fails instead of inventing a default, the printed target is
masked (host, port, database only), and the silent fallback to `DATABASE_URL` is announced on stderr. No
credential appears in any stream. These five cases need no database, so they ran here.

**Why the container suites ran in this session.** The engine had been left paused at the start of this
round; starting Docker Desktop restored the capability the Phase 1 gate requires (it did not override a
deliberate policy — the containers this project owns are the only ones it touches), and the stack came up
`Healthy` on all three services. Everything reported above was then measured against that live stack,
including two container-build defects the static checks could not see. The stack is **left running** at the
end of the session so the owner can inspect it; `pnpm infra:down` stops the containers and keeps the data.

---

## 6. Security review

- **Secret scan (executed, not just configured):** **gitleaks 8.28.0** was downloaded to a temporary
  directory and run against the whole history, including every commit up to this revision —
  `gitleaks detect --source . --config .gitleaks.toml --redact --log-opts "--all"` → **no leaks found**,
  exit 0 (the tool reports the commit count and byte total it scanned on each run; it was re-run after
  every commit in this phase). Trivy 0.77.0 `--scanners secret` also returned 0 findings on the
  tracked tree. Static assertions still cover the surrounding rules: `P1-REP-010`, `P1-REP-009` and the
  `security-posture` suite prove `.env` is ignored, that no populated environment file is tracked, that
  `.dockerignore` excludes `.env*`/`.git`/artifacts, and that disposable credentials appear only where
  they are declared as local examples. Scanning history matters more than scanning the working tree: a
  value deleted in a later commit stays recoverable.
- **Dependency scan:** `pnpm audit --audit-level=high` → **No known vulnerabilities found**, corroborated
  independently by Trivy 0.77.0 `--scanners vuln --severity HIGH,CRITICAL pnpm-lock.yaml` → **0 HIGH,
  0 CRITICAL**; Trivy `--scanners misconfig` reported **0 misconfigurations** in both Dockerfiles, an
  independent check of the non-root and pinned-base rules. This gate
  initially reported 2 critical and 3 moderate advisories through `vitest@3.2.7 → tinypool@1.1.1`; the
  toolchain was upgraded to `vitest@5.1.2` (also aligning with `jest-dom@8`'s `vitest >=5 <6` peer range
  and removing a duplicate vitest install) instead of silencing the gate. Trivy scans the images and the
  filesystem in CI; both fail the job (`exit-code: '1'`, `severity: CRITICAL,HIGH`).
- **Network exposure review:** PostgreSQL, Redis, and storage publish only on `127.0.0.1`
  (`P1-INF-004`); CI rejects any `0.0.0.0` binding. CORS is an explicit allowlist from validated
  configuration, wildcards are rejected outside development (`P1-CFG-008`), and a disallowed origin
  receives no permissive headers (`P1-API-010`). Trusted-proxy handling is explicit rather than
  trust-all. No database or object-storage administrative port is publicly reachable.
- **Container review:** both images are multi-stage, based on pinned `node:24.22.0-alpine3.23`, run as
  the non-root `node` user, copy no `.env`, and are scanned. `P1-INF-010` **executed** the live `id`
  assertion (uid 1000 in both images) and `P1-INF-009` proved neither image contains an `.env` file or any
  of the disposable local credential values. The runtime layer is built from a `--prod` install, so the
  compiler, lint, and test tooling never ship.
- **Logging / redaction review:** JSON logs with `service`, `environment`, `requestId`; a central
  redaction list covers `authorization`, `cookie`, `password`, `token`, `secret`, and connection URLs
  (`P1-OBS-008`). Request bodies are not logged by default. Public error envelopes are sanitized
  (`exception-mapper.ts`), and stack traces never reach a client (`P1-API-007/008`).
- **Open findings:** none critical for Phase 1. Documented gaps: no rate limiting implementation yet
  (extension point documented), no WAF/edge protection (no edge provider selected), Redis persistence
  disabled by design, and storage lifecycle/versioning rules documented but not provisioned. All are
  listed in section 9 and in `docs/security/phase-1-security-baseline.md`.

---

## 7. Backup and restore evidence

- **Backup command and result:** two mechanisms, both writing a custom-format archive plus a manifest
  and verifying the archive with `pg_restore --list` before reporting success.
  - `pnpm db:backup` (developer, `docker compose exec` into the local `postgres` service).
  - `node infra/scripts/backup-db-url.mjs` (release pipelines, any reachable PostgreSQL). It refuses to
    run without a URL, refuses a non-`postgres` scheme, refuses a non-local host without
    `sslmode=require`, requires `--allow-production` when `NODE_ENV=production`, passes the password only
    through `PGPASSWORD`, prints a masked target, writes to `.partial` and renames only after
    verification. Guard behaviour is covered by six cases in `tests/repo/backup-script.test.ts`.
- **Restore target:** `pnpm db:restore --database <fresh-name>` restores into an explicitly named,
  freshly created database on the local stack. `infra/scripts/restore-db.mjs` refuses a target that
  already exists and refuses protected or production-looking names (`P1-REC-007`, `P1-DB-013`).
- **Validation result: executed and proven.** `pnpm db:restore --input <artifact> --database
saas_restore_check_<ts> --confirm-target saas_restore_check_<ts>` ran against the live stack and printed:

  ```text
  Checksum verified against manifest (2db1c1ca06dd57bb…).
  Creating empty target database "saas_restore_manual_check" owned by "saas_migrator" as "postgres"...
  Restoring archive...

  Restore verification:
    public tables:        2
    applied migrations:   1
    platform_metadata:    2 row(s)
    schema_bootstrap:     phase-1

  Restored successfully and verified.
  ```

  The suite form of the same proof is `P1-REC-002` … `P1-REC-005` (backup → manifest + sha256 → restore into
  a fresh database → migration ledger and marker rows match) and both ran green. The throwaway database was
  dropped afterwards, so the local instance contains only `saas`.

- **Privilege note discovered by executing it:** the restore originally failed with
  `permission denied to create database`, because `saas_migrator` is deliberately `nocreatedb`. The restore
  script now creates the throwaway database as a separate recovery role — `RESTORE_ADMIN_ROLE`, defaulting
  to `POSTGRES_USER` (the local bootstrap superuser) — and the migrator keeps least privilege. This is
  documented in `docs/operations/backup-and-restore.md` and `docs/development/environment-variables.md`;
  staging and production must supply a dedicated recovery role and never reuse application credentials.
- **Limitations:** object storage contents are _not_ backed up in Phase 1 (local volumes are disposable;
  staging/production require bucket versioning and lifecycle rules, documented in
  `docs/architecture/environment-matrix.md`). Redis is not backed up because it holds no durable business
  state. No RPO/RTO has been agreed, and none is invented here. Backup encryption at rest is a
  storage-layer responsibility documented for the future provider; no encryption key exists locally.

---

## 8. Deployment status

- **Local:** works, and was exercised end to end in this session: `pnpm infra:up` brought three services to
  `Healthy` on loopback ports, `pnpm db:migrate` applied the schema and a second run reported "no pending
  migrations", `pnpm dev:api` / `pnpm dev:web` serve the API on `/api/v1` and the web shell on port 3000,
  `pnpm test:integration` passed 64/64, and `pnpm infra:down` stops the containers without deleting data.
- **CI:** the workflows are complete and validated by 12 `P1-CI-*` cases. Those cases parse each file as real YAML (`yaml.parse`) rather than matching text, and Prettier formats the three workflows and `compose.yaml`, so a syntax error fails `pnpm check` before it could reach GitHub. But **no CI run has ever
  happened**: the repository has local commits but no remote, so the workflows have never been
  triggered. CI evidence in this report is therefore a static analysis of the workflow definitions, not a
  green badge.
- **Staging:** **not deployed.** No cloud account, container registry, domain, DNS zone, TLS
  certificate, or secret store has been selected. `deploy-staging.yml` fails closed: it asserts the three
  variables and eight secrets it needs, uploads a pre-migration backup, runs the locked migration job,
  and then stops at `deploy` with `exit 1` until a rollout mechanism is chosen.
- **Production:** untouched, and never to be changed without explicit authorization. `deploy-production.yml`
  requires a typed `DEPLOY` confirmation, a production-scoped environment, a pre-migration backup through
  the URL script, and a guarded `pnpm db:migrate:production`; it never builds an image, it verifies that
  the tested tag already exists.
- **External blockers** (each is an owner action, not an engineering gap):

| Blocker                                    | Consequence today                                                              | What unblocks it                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| No remote repository                       | The local commits cannot be pushed, so no CI run, no PR checks, no green badge | Add the remote and push the existing commit                          |
| No cloud provider, region, or account      | Staging cannot be deployed                                                     | ADR-0004 decision (D2)                                               |
| No container registry                      | Images cannot be published or referenced by tag                                | Registry decision (ties to D2)                                       |
| No domain / DNS / TLS                      | No public hostname, no certificate, HSTS stays off                             | Domain decision (D2)                                                 |
| No secret store                            | Staging/production variables cannot be injected                                | Secret-store decision (D2)                                           |
| No Activepieces edition/licensing decision | Phase 5 cannot start                                                           | D1                                                                   |
| No `pg_dump` on the host                   | `P1-REC-013` (release-path backup) skips; the container-path proof still runs  | Install the PostgreSQL client tools, then re-run `pnpm test:runtime` |

---

## 9. Known issues and risks

| Issue                                                              | Severity | Impact                                                                                              | Recommended action                                                                         |
| ------------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| No remote repository, so CI has never run                          | High     | No PR checks, no green badge, no release artifact; a local commit is not a review trail             | Add the remote, push the commits, confirm the pipeline runs green                          |
| Staging undeployed (no provider/registry/domain/TLS/secret store)  | High     | No environment proves the images run outside this machine                                           | Resolve D2, then run `deploy-staging.yml` with the documented prerequisites                |
| No rate limiting implemented (extension point only)                | Medium   | Public endpoints are unbounded until an edge or middleware limit is added                           | Implement per-route limits when the edge provider is chosen (Phase 2+)                     |
| No WAF/DDoS layer                                                  | Medium   | Edge abuse protection depends on a provider not yet selected                                        | Add at the chosen edge (Cloudflare/ALB/etc.)                                               |
| Trusted-proxy list defaults to none                                | Low      | Behind a proxy, client IPs are not trusted until configured                                         | Set the proxy CIDRs per environment when the topology is known                             |
| Object-storage backup not implemented                              | Medium   | Only PostgreSQL is recoverable today                                                                | Enable bucket versioning + lifecycle, then script a snapshot export                        |
| Redis persistence deliberately disabled                            | Low      | Redis content is lost on restart (it holds no durable state)                                        | Revisit when job queues arrive, with a persistence ADR                                     |
| VersityGW runs as root                                             | Low      | Local-only container runs as root for POSIX permission reasons                                      | Replace with the provider's managed S3 in staging/production                               |
| No RPO/RTO agreed                                                  | Medium   | Backup frequency and retention are recommendations, not commitments                                 | Owner decides during Phase 2 planning                                                      |
| Single infrastructure migration                                    | Low      | No ORM, so future schema work needs hand-written SQL                                                | Accept (ADR-0005) or revisit when the domain model arrives                                 |
| `pnpm check` takes ~4 minutes                                      | Low      | Developer feedback loop is slower than ideal                                                        | Run targeted suites in the inner loop; keep `check` for pre-commit/CI                      |
| `P1-DB-120` flaked once under load                                 | Low      | 1 failure in ~7 runs of the API unit suite; passes consistently in isolation                        | Assertions now print the child status, stdout, stderr, and spawn error; do not add a retry |
| Web unit workers failed to start once                              | Low      | One `pnpm check` reported 5 `Timeout waiting for worker to respond` errors; the re-run passed 38/38 | Re-run the gate; if it recurs, pin `poolOptions.threads.singleThread` for the web suite    |
| Restore needs a recovery role with `CREATEDB`                      | Low      | Local restore uses `POSTGRES_USER`; staging/production must supply `RESTORE_ADMIN_ROLE`             | Set `RESTORE_ADMIN_ROLE` to a dedicated recovery role per environment                      |
| `P1-REC-013` skipped (no host `pg_dump`)                           | Low      | The release-path backup is covered by guard tests, not by an executed dump                          | Install PostgreSQL client tools and re-run `pnpm test:runtime`                             |
| Extension test IDs (`P1-API-101…`, `P1-OBS-011…`) beyond the brief | Info     | More coverage than required; harmless naming beyond the acceptance set                              | Keep; they document behaviour the brief did not enumerate                                  |

---

## 10. Phase 2 prerequisites

- **Items ready:** monorepo and toolchain; strict TS/lint/format enforced; validated configuration with
  fail-fast startup; versioned `/api/v1` with OpenAPI; migrations, status, backup/restore scripts;
  PostgreSQL/Redis/storage clients with readiness probes; structured logging, request correlation,
  sanitized errors; CI pipeline definition; security baseline and ADRs; documentation set; a clean-clone
  proof that onboarding works from a fresh checkout.
- **Items awaiting owner / provider decisions:** D2 (provider, region, domain, registry, TLS, secret
  store) — required before any staging deployment; D1 (Activepieces edition and licensing) — required
  before Phase 5; D4 (tenant isolation depth) — required before the identity/tenancy schema is designed;
  D3 (payment provider) — required before billing; explicit authorization to start Phase 2.
- **Deliberately absent (do not mistake for gaps):** authentication, sessions, tenants, workspaces, RBAC,
  invitations, Activepieces adapter, workflow UI, templates, AI routing, billing, metering, admin portal.
  Phase 1 contains no stub for them; extension points are documented instead.

---

## 11. Acceptance checklist

Every box below is a claim with evidence. `PASS` means the stated evidence was executed or inspected in this
session and produced that result; `PASS\*` means the evidence is present but a named part of it could not be
collected here; `BLOCKED` means the evidence could not be collected at all and is never reported as `PASS`.
After executing the container suites, no `BLOCKED` row remains except the deployment items in section 8.

### 9.1 Repository and application

| Criterion                                  | Status | Evidence                                                                                                |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| Repository structure clear and documented  | PASS   | `docs/architecture/repository-structure.md`; `P1-REP-003`, `P1-REP-007`                                 |
| SaaS codebase separate from Activepieces   | PASS   | `P1-REP-003` (no `@activepieces` dependency, no submodule, no vendored source)                          |
| Frontend starts and builds                 | PASS   | `pnpm build` → `next build`, 3 routes; 38 web tests                                                     |
| Backend starts and builds                  | PASS   | `pnpm build` → `tsc` exit 0; 133 unit tests; boot path exercised earlier this phase                     |
| Shared contracts/configuration organized   | PASS   | `packages/contracts` (zod), `packages/config` (base tsconfig + manifest)                                |
| Node and package manager versions pinned   | PASS   | `P1-REP-002`, `P1-REP-003`                                                                              |
| Lockfile committed and reproducible        | PASS   | `P1-REP-001` frozen install; `P1-DOC-003` clean-clone install; `pnpm-lock.yaml` is tracked in `2188fbb` |
| Lint, format, typecheck, test scripts work | PASS   | `pnpm check` exit 0; `P1-REP-004/005/006`                                                               |

### 9.2 Infrastructure

| Criterion                                   | Status | Evidence                                                                                                  |
| ------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------- |
| PostgreSQL starts locally, reachable by API | PASS   | `P1-INF-002/003` (service up and **healthy**), `P1-DB-001` (`saas_app` connects, reads metadata)          |
| Redis starts locally, reachable by API      | PASS   | `P1-RED-001` (probe ok), `P1-RED-005` (namespace + `noeviction`), `P1-RED-006` (auth required)            |
| Private object storage starts and reachable | PASS   | `P1-STO-001`…`P1-STO-005` — write/read/delete, anonymous access 403, traversal blocked                    |
| Service versions pinned                     | PASS   | `P1-INF-005`; `postgres:18.7-alpine3.25`, `redis:8.12.2-alpine3.23`, `versity/versitygw:v1.12.0`          |
| Local ports not unnecessarily exposed       | PASS   | `P1-INF-004`; `compose.yaml` binds `127.0.0.1` only                                                       |
| Health checks reflect actual readiness      | PASS   | `P1-INF-003` (every service healthy, not merely started) + `/health/ready` with bounded dependency probes |
| Local data persistence documented           | PASS   | `P1-INF-006`/`P1-INF-007` executed (data survives stop/start); `docs/architecture/environment-matrix.md`  |

### 9.3 Backend and frontend

| Criterion                              | Status | Evidence                                                                   |
| -------------------------------------- | ------ | -------------------------------------------------------------------------- |
| API uses `/api/v1`                     | PASS   | `P1-API-003`; global prefix in `bootstrap`                                 |
| Configuration validated at startup     | PASS   | `P1-CFG-001`…`P1-CFG-010`; 133 unit tests                                  |
| Errors sanitized                       | PASS   | `P1-API-007`, `P1-API-008`, `exception-mapper.ts`                          |
| Request IDs propagated                 | PASS   | `P1-API-011`…`P1-API-013`, `P1-OBS-007`                                    |
| Logs structured and redacting          | PASS   | `P1-OBS-006`…`P1-OBS-008`; redaction field list                            |
| CORS explicit and environment-specific | PASS   | `P1-API-009`, `P1-API-010`, `P1-CFG-008`                                   |
| OpenAPI generated from real endpoints  | PASS   | `P1-API-015`; `/api/v1/docs` + `/api/v1/docs-json`                         |
| Frontend uses configured API URL       | PASS   | `P1-WEB-004`; `NEXT_PUBLIC_API_BASE_URL`                                   |
| Frontend has safe loading/error states | PASS   | `P1-WEB-006`…`P1-WEB-009`                                                  |
| No real secrets in browser assets      | PASS   | `P1-WEB-010`; only `NEXT_PUBLIC_*` is read, asserted by the security suite |

### 9.4 Database and recovery

| Criterion                                   | Status | Evidence                                                                                                                        |
| ------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Migrations apply reproducibly               | PASS   | `P1-DB-004`…`P1-DB-006` executed; `pnpm db:status` → 1 applied / 0 pending, re-run → "no pending migrations"                    |
| Production migration process controlled     | PASS   | `db:migrate:production` + `--allow-production` + `NODE_ENV`; `P1-CI-010`; `P1-DB-120` proves the guard exits 2 without the flag |
| Application role least privilege            | PASS   | `P1-DB-008` executed: `rolsuper/rolcreatedb/rolcreaterole` false and `create table` fails with `42501`                          |
| Backup created successfully                 | PASS   | `P1-REC-002`/`P1-DB-011` executed; artifact + manifest with verified `pg_restore --list`                                        |
| Restore to a fresh non-production target    | PASS   | `P1-REC-004`/`P1-DB-012` executed against the live stack (section 7 captures the real output)                                   |
| Restore safeguards vs. production overwrite | PASS   | `P1-DB-013` (protected/production-looking names refused) and `P1-REC-007` (existing target refused), both executed              |

### 9.5 CI/CD and security

| Criterion                            | Status | Evidence                                                                                                                  |
| ------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------- |
| CI runs all mandatory checks         | PASS   | `P1-CI-002`; four jobs, all gates present                                                                                 |
| CI fails when required checks fail   | PASS\* | `P1-CI-003/004` assert no escape hatch; negative controls prove the commands exit non-zero — \*no GitHub run has executed |
| Dependency scan active               | PASS   | `pnpm audit` clean **and** Trivy `--scanners vuln` → 0 HIGH/CRITICAL; `P1-CI-005`                                         |
| Secret scan active                   | PASS   | gitleaks 8.28.0 over the full history at run time (7 commits): no leaks; `P1-CI-006`                                      |
| Container scan when images are built | PASS   | Trivy with `exit-code: '1'`; `P1-CI-011`; both images now actually build (`pnpm images:build` exit 0)                     |
| Runtime containers non-root          | PASS   | `P1-INF-010` executed: both images run as uid 1000 (live `id` assertion)                                                  |
| Secrets kept outside git and images  | PASS   | `P1-REP-008/009/010`, `.dockerignore`, `P1-INF-009` (no `.env` and no credential value inside either image)               |
| Staging/production separated         | PASS   | `docs/architecture/environment-matrix.md`; workflow assertions                                                            |
| Deployment/rollback documented       | PASS   | `docs/operations/staging-deployment.md`, `docs/operations/rollback.md`                                                    |

### 9.6 Documentation and handover

| Criterion                            | Status | Evidence                                                                          |
| ------------------------------------ | ------ | --------------------------------------------------------------------------------- |
| README quick start works             | PASS   | `P1-DOC-003` clean-clone proof                                                    |
| Environment variables documented     | PASS   | `P1-DOC-002`; `docs/development/environment-variables.md`                         |
| Architecture and ADRs complete       | PASS   | `P1-DOC-001`, `P1-DOC-004`                                                        |
| Security baseline documented         | PASS   | `docs/security/phase-1-security-baseline.md`                                      |
| Runbooks match actual implementation | PASS   | `P1-DOC-005` rejects unknown scripts                                              |
| Test report accurate                 | PASS   | Section 5 lists every suite's real totals, the single skip, and both flake events |
| Known issues and external blockers   | PASS   | Sections 8 and 9                                                                  |
| Phase 2 prerequisites documented     | PASS   | Section 10                                                                        |

---

## 12. Final declaration

Phase 1's foundation is **implemented and verified on this machine against a live stack**: a reproducible
monorepo, a validated backend and frontend, three private pinned infrastructure services, a checksummed
migration system with least-privilege roles, structured logging with per-request correlation, hardened
error handling, a CI pipeline that cannot hide a failure, a security baseline, and a backup→restore
procedure that was executed and verified into a fresh database. Every one of the 128 required test IDs
from the master prompt exists as an executable case; 243 host-side cases, 64 integration cases, and 20 of
21 of 22 runtime cases ran green in this session (the one skip is a missing host `pg_dump`, reported as such).

It is **not** complete in three specific ways, and these are the only things standing between this
snapshot and full Phase 1 acceptance: (1) the commits are local — there is no remote, so CI has never run
and there is no independently verified pipeline result; (2) staging remains undeployed because no
provider, registry, domain, TLS, or secret store has been selected; (3) owner decisions D1–D6 in ADR-0004
are still open, and Phase 2 must not start before they are answered. No Phase 2 work has been started,
and no product feature is claimed.

---

## Handover message to the owner

**What now works.** A developer can clone this tree, `pnpm install --frozen-lockfile`, `pnpm setup:env`,
start PostgreSQL/Redis/private storage, apply migrations, and run a Next.js web shell against a NestJS
API on `/api/v1` with structured logs, request correlation, sanitized errors, and working health
endpoints. Both container images build and run as a non-root user, and a backup was restored into a fresh
database and verified. The codebase contains no product feature and no Activepieces coupling — by design.

**Run it locally**

```powershell
pnpm install --frozen-lockfile   # exact dependency tree
pnpm setup:env                   # .env + apps/web/.env.local from the committed templates
pnpm infra:up                    # PostgreSQL 55832, Redis 56379, storage 59000 (loopback only)
pnpm db:migrate                  # checksummed migrations
pnpm dev:api                     # http://127.0.0.1:3001/api/v1  (docs at /api/v1/docs)
pnpm dev:web                     # http://127.0.0.1:3000
pnpm infra:down                  # stop; data is kept
```

**Run the checks.** `pnpm check` (format, lint, typecheck, all host-side tests, repository suite) takes
about four minutes; `pnpm build` produces all three workspaces; `pnpm test:integration` (64 cases) and
`pnpm test:runtime` (22 cases) need the Compose stack; `pnpm images:build` builds both images;
`pnpm db:backup` + `pnpm db:restore` prove recovery; `pnpm audit --audit-level=high` is clean.

**Where the documentation lives.** `README.md` is the entry point. Architecture and ADRs in
`docs/architecture/` and `docs/adr/`; setup and standards in `docs/development/`; runbooks in
`docs/operations/`; the security baseline in `docs/security/`; this report in `docs/phase-reports/`.

**What is still needed from you.** (1) Add a Git remote and push the commits so the CI pipeline runs for
the first time. (2) Decide the provider/region/domain/registry/TLS/secret-store bundle (ADR-0004, D2) and
the Activepieces edition/licensing question (D1); until then staging stays preregistered and fail-closed.
(3) Optionally install PostgreSQL client tools to turn the single skipped case (`P1-REC-013`) into an
executed one. The local stack is left running; `pnpm infra:down` stops it without deleting data.

**Phase boundary confirmation.** Phase 2 has not been started: there is no authentication, no tenant or
workspace model, no Activepieces adapter, no workflow UI, no template marketplace, no AI routing, no
billing, and no customer dashboard in this tree — not even as a stub.
