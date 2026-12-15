# Phase 1 Completion Report

**Project:** multi-tenant automation SaaS platform (Activepieces runs as a separate system)
**Phase:** 1 of 12 — Foundation, repository, development platform, and base infrastructure
**Report written:** 2026-12-15 (Asia/Kolkata), executing the Phase 1 master prompt
**Phase 2 status:** **not started** — no Phase 2 work exists in this tree

---

## 1. Executive status

- **Status: PARTIALLY COMPLETE.** Every Phase 1 deliverable exists, is documented, and every gate
  that can run without a container engine is green. Three verification items are **blocked** by a
  paused Docker Desktop on this machine, and staging is blocked by unselected provider access.
- **Completion date:** 2026-12-15 (local), with the container-dependent evidence pending.
- **Commit / release reference:** `2188fbb` → `c385195` (3 local commits: the foundation, the two new
  runbooks, and the migration-CLI guard tests); 162 tracked files, working tree clean. They are **local**
  commits only: no remote exists, so nothing has been pushed and no CI run has occurred. There are no
  release tags and no published images.
- **Environment tested:** Windows 11, PowerShell 5.1, Node 24.22.0, pnpm 11.7.0, PostgreSQL client
  absent, Docker Desktop **Paused (manual)**.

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
| `pnpm test:integration`          | **blocked** — Docker paused; 64 cases defined                              |
| `pnpm test:runtime`              | **blocked** — Docker paused; 20 cases, 17 fail, 2 pass, 1 skipped here     |
| `pnpm images:build`              | **blocked** — Docker paused                                                |
| Live backup → restore proof      | **blocked** — Docker paused (scripts written and statically tested)        |
| Staging deployment               | **blocked** — no provider, registry, domain, TLS, or secret store selected |

What is **not** true, stated up front so nobody infers it from the file tree:

1. **No product feature exists.** No auth, tenant, workflow, template, AI, or billing code — not even a
   stub. The landing page states what exists and what does not, and no control pretends to work.
2. **Nothing is deployed anywhere.** The staging and production workflows are preregistered and fail
   closed; section 8 records exactly what is missing.
3. **Three checks could not run here.** Docker Desktop is paused — a state only its UI can change — so
   the integration suite, the runtime suite, both image builds, and the live restore proof are written
   but unexecuted in this session. Section 5 separates executed from unexecuted evidence, per suite.

---

## 2. Existing state discovered

- **Repository and framework:** the working directory started as an **empty, non-git directory**. There
  was no existing code, package manager, lockfile, CI, container configuration, database integration, or
  documentation to preserve — so no working code could be overwritten, and every convention in this
  report is one this phase established and recorded. `git init` produced an empty repository (0 commits).
- **Existing functionality preserved:** nothing existed to preserve. The only pre-existing state on the
  machine that mattered was the shared Docker Desktop engine, whose unrelated containers
  (`archivebox`, `postiz`) were deliberately left untouched — no `docker desktop restart`, no unpause
  from this side.
- **Risks discovered during discovery (all addressed or recorded):**

| Risk                                                         | Handling                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| No Activepieces/licensing decision, no cloud provider chosen | Provider-neutral foundation; ADR-0004 records the decision as pending owner input                |
| A single PostgreSQL role is the default in most tutorials    | Two roles from the first migration: `saas_migrator` (DDL) and `saas_app` (DML, least privilege)  |
| Compose files often ship working default passwords           | Every credential in `compose.yaml` is `${VAR:?}`-required; a missing value fails, never defaults |
| "Container started" mistaken for "service ready"             | `depends_on: condition: service_healthy` plus real readiness probes (`P1-INF-003`)               |
| Release pipelines backing up a managed DB from a laptop tool | Added a URL-based backup script; the old compose-exec script is rejected by `P1-CI-010`          |
| A rollback that redeploys a rebuilt tag                      | Staging verifies an existing image; production never builds                                      |
| Secrets leaking into images, logs, or CI output              | `.dockerignore`, central redaction, gitleaks, and `P1-CI-007`                                    |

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
- **Docker / local infrastructure:** `compose.yaml` with pinned images, `depends_on` health conditions,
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

| Suite                             | Exact command                       | Environment         | Total | Passed | Failed | Skipped | Result                                                                                         |
| --------------------------------- | ----------------------------------- | ------------------- | ----- | ------ | ------ | ------- | ---------------------------------------------------------------------------------------------- |
| API unit                          | `pnpm --filter @saas/api test:unit` | host, no containers | 133   | 133    | 0      | 0       | **pass** (9 files)                                                                             |
| Web unit/component                | `pnpm --filter @saas/web test`      | host, jsdom         | 38    | 38     | 0      | 0       | **pass** (5 files)                                                                             |
| Repository checks                 | `pnpm test:repo`                    | host, no containers | 72    | 72     | 0      | 0       | **pass** (8 files)                                                                             |
| API integration                   | `pnpm test:integration`             | needs Compose stack | 64    | —      | —      | —       | **not executed — Docker paused** (the suite fails rather than skips when a service is missing) |
| Runtime (infra, recovery, images) | `pnpm test:runtime`                 | needs Compose stack | 20    | 2      | 17     | 1       | **blocked** — every failure names `Docker Desktop is manually paused`                          |
| Image builds                      | `pnpm images:build`                 | needs Docker        | —     | —      | —      | —       | **blocked** — same cause                                                                       |

**What the repository suite actually proves** (it is the Phase 1 acceptance harness, not a lint pass):
`P1-REP-001` runs a frozen install; **`P1-REP-006` runs the real `pnpm typecheck`** for all three
workspaces; **`P1-DOC-003` reconstructs a clean checkout** in a temporary directory (every file Git
would deliver), runs `pnpm install --frozen-lockfile` and `pnpm setup:env` there, asserts the bootstrap
is idempotent and carries no real credential, and deletes the copy afterwards; `P1-INF-001/012`
validate `compose.yaml` with `docker compose config` (this works while Docker is paused — it is pure
interpolation) and reject any credential that has a fallback default; `P1-CI-*` parse all three
workflows and fail on `continue-on-error`, `|| true`, unasserted variables, a backup that targets the
wrong mechanism, a rebuilt rollback tag, or a production migration without the explicit flag;
`P1-DOC-005` rejects runbooks that reference a script that does not exist.

**What `pnpm test:runtime` did here:** it collected all 20 cases in 26 s. The two that passed assert
committed files (`P1-INF-011` `.dockerignore`, `P1-INF-010` Dockerfile `HEALTHCHECK`/`USER node`/pinned
base image). The other 17 failed with `Docker Desktop is manually paused`, and `P1-REC-013` skipped
because this host has no `pg_dump`. No assertion was relaxed to make the suite green, and one case
(`P1-STO-005`) was given a bounded 10 s timeout after it once hung for five minutes against the paused
engine.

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

**Why the container suites are not run in this session.** `docker desktop status` reports
`Status: Paused (manual)`; a paused engine accepts TCP connections and then never answers, so failures
arrive as hangs or daemon errors. Only the Docker Desktop UI can unpause it, and unpausing was
deliberately left to the owner because the engine is shared with unrelated containers on this machine.
Earlier in this phase, before the engine was paused, the same code paths were observed working:
migrations applied to an empty database, readiness reported `ready` with all three dependencies, and
health responses were inspected. Those results are reported as _observed earlier_, not re-measured now.

---

## 6. Security review

- **Secret scan (executed, not just configured):** **gitleaks 8.28.0** was downloaded to a temporary
  directory and run against the entire history —
  `gitleaks detect --source . --config .gitleaks.toml --redact --log-opts "--all"` → _"5 commits scanned,
  ~986 KB, no leaks found"_, exit 0. Trivy 0.77.0 `--scanners secret` also returned 0 findings on the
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
  the non-root `node` user, copy no `.env`, and are scanned. `P1-INF-010` asserts the non-root user and
  health check statically; the live `id` assertion is part of the blocked runtime suite.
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
- **Validation result:** **not executed in this session** — it needs the Compose stack, and Docker is
  paused. The procedure it exercises is `P1-REC-002` … `P1-REC-005`: create backup → assert manifest and
  sha256 → restore into a fresh database → assert the migration ledger and marker rows match. Earlier in
  this phase this path was executed successfully end to end on the local stack. **This report does not
  claim the backup is proven until that restore is re-run and its output captured.**
- **Limitations:** object storage contents are _not_ backed up in Phase 1 (local volumes are disposable;
  staging/production require bucket versioning and lifecycle rules, documented in
  `docs/architecture/environment-matrix.md`). Redis is not backed up because it holds no durable business
  state. No RPO/RTO has been agreed, and none is invented here. Backup encryption at rest is a
  storage-layer responsibility documented for the future provider; no encryption key exists locally.

---

## 8. Deployment status

- **Local:** works. `pnpm infra:up` starts three healthy services, `pnpm db:migrate` applies the schema,
  `pnpm dev:api` / `pnpm dev:web` run the applications, and `pnpm infra:down` stops them without deleting
  data. Verify after unpausing Docker: `pnpm infra:up; pnpm db:migrate; pnpm test:integration`.
- **CI:** the workflows are complete and validated by 12 `P1-CI-*` cases, but **no CI run has ever
  happened**: the repository has one local commit and no remote, so the workflows have never been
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

| Blocker                                    | Consequence today                                                                           | What unblocks it                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Docker Desktop paused                      | 64 integration cases, 20 runtime cases, both image builds, and the restore proof unexecuted | Unpause from the Docker Desktop menu, then run the commands above |
| No remote repository                       | The local commit cannot be pushed, so no CI run, no PR checks, no green badge               | Add the remote and push the existing commit                       |
| No cloud provider, region, or account      | Staging cannot be deployed                                                                  | ADR-0004 decision (D2)                                            |
| No container registry                      | Images cannot be published or referenced by tag                                             | Registry decision (ties to D2)                                    |
| No domain / DNS / TLS                      | No public hostname, no certificate, HSTS stays off                                          | Domain decision (D2)                                              |
| No secret store                            | Staging/production variables cannot be injected                                             | Secret-store decision (D2)                                        |
| No Activepieces edition/licensing decision | Phase 5 cannot start                                                                        | D1                                                                |

---

## 9. Known issues and risks

| Issue                                                              | Severity | Impact                                                                                  | Recommended action                                                                 |
| ------------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Container-dependent evidence not collected (Docker paused)         | High     | Integration/runtime/image/restore claims are unverified in this snapshot                | Unpause Docker, run the four commands, attach output; then flip those rows to PASS |
| No remote repository, so CI has never run                          | High     | No PR checks, no green badge, no release artifact; a local commit is not a review trail | Add the remote, push the commits, confirm the pipeline runs green                  |
| No rate limiting implemented (extension point only)                | Medium   | Public endpoints are unbounded until an edge or middleware limit is added               | Implement per-route limits when the edge provider is chosen (Phase 2+)             |
| No WAF/DDoS layer                                                  | Medium   | Edge abuse protection depends on a provider not yet selected                            | Add at the chosen edge (Cloudflare/ALB/etc.)                                       |
| Trusted-proxy list defaults to none                                | Low      | Behind a proxy, client IPs are not trusted until configured                             | Set the proxy CIDRs per environment when the topology is known                     |
| Object-storage backup not implemented                              | Medium   | Only PostgreSQL is recoverable today                                                    | Enable bucket versioning + lifecycle, then script a snapshot export                |
| Redis persistence deliberately disabled                            | Low      | Redis content is lost on restart (it holds no durable state)                            | Revisit when job queues arrive, with a persistence ADR                             |
| VersityGW runs as root                                             | Low      | Local-only container runs as root for POSIX permission reasons                          | Replace with the provider's managed S3 in staging/production                       |
| No RPO/RTO agreed                                                  | Medium   | Backup frequency and retention are recommendations, not commitments                     | Owner decides during Phase 2 planning                                              |
| Single infrastructure migration                                    | Low      | No ORM, so future schema work needs hand-written SQL                                    | Accept (ADR-0005) or revisit when the domain model arrives                         |
| `pnpm check` takes ~4 minutes                                      | Low      | Developer feedback loop is slower than ideal                                            | Run targeted suites in the inner loop; keep `check` for pre-commit/CI              |
| Extension test IDs (`P1-API-101…`, `P1-OBS-011…`) beyond the brief | Info     | More coverage than required; harmless naming beyond the acceptance set                  | Keep; they document behaviour the brief did not enumerate                          |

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

Every box below is a claim with evidence. `BLOCKED` means the evidence could not be collected in this
session; it is never reported as `PASS`.

### 9.1 Repository and application

| Criterion                                  | Status | Evidence                                                                                                |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| Repository structure clear and documented  | PASS   | `docs/architecture/repository-structure.md`; `P1-REP-003`, `P1-REP-007`                                 |
| SaaS codebase separate from Activepieces   | PASS   | `P1-REP-003` (no `@activepieces` dependency, no submodule, no vendored source)                          |
| Frontend starts and builds                 | PASS   | `pnpm build` → `next build`, 3 routes; 38 web tests                                                     |
| Backend starts and builds                  | PASS   | `pnpm build` → `tsc` exit 0; 128 unit tests; boot path exercised earlier this phase                     |
| Shared contracts/configuration organized   | PASS   | `packages/contracts` (zod), `packages/config` (base tsconfig + manifest)                                |
| Node and package manager versions pinned   | PASS   | `P1-REP-002`, `P1-REP-003`                                                                              |
| Lockfile committed and reproducible        | PASS   | `P1-REP-001` frozen install; `P1-DOC-003` clean-clone install; `pnpm-lock.yaml` is tracked in `2188fbb` |
| Lint, format, typecheck, test scripts work | PASS   | `pnpm check` exit 0; `P1-REP-004/005/006`                                                               |

### 9.2 Infrastructure

| Criterion                                   | Status  | Evidence                                                                                                      |
| ------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| PostgreSQL starts locally, reachable by API | BLOCKED | `P1-INF-002`/`P1-DB-001` defined; Docker paused                                                               |
| Redis starts locally, reachable by API      | BLOCKED | `P1-RED-001` defined; Docker paused                                                                           |
| Private object storage starts and reachable | BLOCKED | `P1-STO-001` defined; Docker paused                                                                           |
| Service versions pinned                     | PASS    | `P1-INF-005`; `postgres:18.7-alpine3.25`, `redis:8.12.2-alpine3.23`, `versity/versitygw:v1.12.0`              |
| Local ports not unnecessarily exposed       | PASS    | `P1-INF-004`; `compose.yaml` binds `127.0.0.1` only                                                           |
| Health checks reflect actual readiness      | PASS\*  | Compose healthchecks + `/health/ready` with bounded dependency probes; live assertion `P1-INF-003` is BLOCKED |
| Local data persistence documented           | PASS    | `docs/architecture/environment-matrix.md`, `P1-INF-006`/`P1-INF-007` (BLOCKED to execute)                     |

### 9.3 Backend and frontend

| Criterion                              | Status | Evidence                                                                   |
| -------------------------------------- | ------ | -------------------------------------------------------------------------- |
| API uses `/api/v1`                     | PASS   | `P1-API-003`; global prefix in `bootstrap`                                 |
| Configuration validated at startup     | PASS   | `P1-CFG-001`…`P1-CFG-010`; 128 unit tests                                  |
| Errors sanitized                       | PASS   | `P1-API-007`, `P1-API-008`, `exception-mapper.ts`                          |
| Request IDs propagated                 | PASS   | `P1-API-011`…`P1-API-013`, `P1-OBS-007`                                    |
| Logs structured and redacting          | PASS   | `P1-OBS-006`…`P1-OBS-008`; redaction field list                            |
| CORS explicit and environment-specific | PASS   | `P1-API-009`, `P1-API-010`, `P1-CFG-008`                                   |
| OpenAPI generated from real endpoints  | PASS   | `P1-API-015`; `/api/v1/docs` + `/api/v1/docs-json`                         |
| Frontend uses configured API URL       | PASS   | `P1-WEB-004`; `NEXT_PUBLIC_API_BASE_URL`                                   |
| Frontend has safe loading/error states | PASS   | `P1-WEB-006`…`P1-WEB-009`                                                  |
| No real secrets in browser assets      | PASS   | `P1-WEB-010`; only `NEXT_PUBLIC_*` is read, asserted by the security suite |

### 9.4 Database and recovery

| Criterion                                   | Status  | Evidence                                                                                        |
| ------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| Migrations apply reproducibly               | BLOCKED | `P1-DB-004`…`P1-DB-006` defined; Docker paused                                                  |
| Production migration process controlled     | PASS    | `db:migrate:production` + `--allow-production` + `NODE_ENV`; `P1-CI-010`                        |
| Application role least privilege            | PASS\*  | `01-init-roles.sh` creates `saas_app` without superuser/DDL; live assertion `P1-DB-008` BLOCKED |
| Backup created successfully                 | BLOCKED | `P1-REC-002`/`P1-DB-011` defined; guards unit-tested                                            |
| Restore to a fresh non-production target    | BLOCKED | `P1-REC-004`/`P1-DB-012` defined                                                                |
| Restore safeguards vs. production overwrite | PASS    | `P1-DB-013`/`P1-REC-007` logic reviewed; `restore-db.mjs` refuses protected names               |

### 9.5 CI/CD and security

| Criterion                            | Status | Evidence                                                                       |
| ------------------------------------ | ------ | ------------------------------------------------------------------------------ |
| CI runs all mandatory checks         | PASS   | `P1-CI-002`; four jobs, all gates present                                      |
| CI fails when required checks fail   | PASS\* | `P1-CI-003`/`P1-CI-004` assert no escape hatch — \*static; no run has executed |
| Dependency scan active               | PASS   | `pnpm audit --audit-level=high` → clean; `P1-CI-005`                           |
| Secret scan active                   | PASS   | gitleaks + `.gitleaks.toml`; `P1-CI-006`                                       |
| Container scan when images are built | PASS   | Trivy with `exit-code: '1'`; `P1-CI-011`                                       |
| Runtime containers non-root          | PASS\* | Dockerfiles declare `USER node`; `P1-INF-010` static half                      |
| Secrets kept outside git and images  | PASS   | `P1-REP-008/009/010`, `.dockerignore`, image assertions                        |
| Staging/production separated         | PASS   | `docs/architecture/environment-matrix.md`; workflow assertions                 |
| Deployment/rollback documented       | PASS   | `docs/operations/staging-deployment.md`, `docs/operations/rollback.md`         |

### 9.6 Documentation and handover

| Criterion                            | Status | Evidence                                                  |
| ------------------------------------ | ------ | --------------------------------------------------------- |
| README quick start works             | PASS   | `P1-DOC-003` clean-clone proof                            |
| Environment variables documented     | PASS   | `P1-DOC-002`; `docs/development/environment-variables.md` |
| Architecture and ADRs complete       | PASS   | `P1-DOC-001`, `P1-DOC-004`                                |
| Security baseline documented         | PASS   | `docs/security/phase-1-security-baseline.md`              |
| Runbooks match actual implementation | PASS   | `P1-DOC-005` rejects unknown scripts                      |
| Test report accurate                 | PASS   | Section 5; unexecuted suites are labelled blocked         |
| Known issues and external blockers   | PASS   | Sections 8 and 9                                          |
| Phase 2 prerequisites documented     | PASS   | Section 10                                                |

---

## 12. Final declaration

Phase 1's **engineering foundation is complete and verified to the extent this machine allows**: a
reproducible monorepo, a validated backend and frontend, three private pinned infrastructure services as
configuration, a checksummed migration system with least-privilege roles, structured logging with
correlation, hardened error handling, a CI pipeline that cannot hide a failure, a security baseline, and a
documented backup/restore procedure with guardrails. Every one of the 128 required test IDs from the
master prompt exists as an executable case, and 243 cases ran green in this session.

It is **not** complete in three specific ways, and these are the only things standing between this
snapshot and a full Phase 1 acceptance: (1) the 64 integration cases, the 20 runtime cases, both image
builds, and the live backup→restore proof have not been executed because Docker Desktop is paused;
(2) the commits are local — there is no remote, so CI has never run and there is no
independently verified pipeline result; (3) staging remains undeployed because no provider, registry,
domain, TLS, or secret store has been selected. No Phase 2 work has been started, and no product feature
is claimed.

---

## Handover message to the owner

**What now works.** A developer can clone this tree, `pnpm install --frozen-lockfile`, `pnpm setup:env`,
start PostgreSQL/Redis/private storage, apply migrations, and run a Next.js web shell against a NestJS
API on `/api/v1` with structured logs, request IDs, sanitized errors, and working health endpoints. The
codebase contains no product feature and no Activepieces coupling — by design.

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
about four minutes; `pnpm build` produces all three workspaces; `pnpm test:integration` and
`pnpm test:runtime` need the Compose stack; `pnpm audit --audit-level=high` is clean.

**Where the documentation lives.** `README.md` is the entry point. Architecture and ADRs in
`docs/architecture/` and `docs/adr/`; setup and standards in `docs/development/`; runbooks in
`docs/operations/`; the security baseline in `docs/security/`; this report in `docs/phase-reports/`.

**What is still needed from you.** (1) Unpause Docker Desktop, then run
`pnpm infra:up; pnpm db:migrate; pnpm test:integration; pnpm test:runtime; pnpm images:build` so the last
84 cases and the restore proof can be recorded. (2) Add a remote and push the commits so the CI
pipeline runs for the first time. (3) Decide the provider/region/domain/registry/TLS/secret-store bundle
(ADR-0004, D2) and the Activepieces edition/licensing question (D1). Until then staging stays preregistered and
fail-closed.

**Phase boundary confirmation.** Phase 2 has not been started: there is no authentication, no tenant or
workspace model, no Activepieces adapter, no workflow UI, no template marketplace, no AI routing, no
billing, and no customer dashboard in this tree — not even as a stub.
