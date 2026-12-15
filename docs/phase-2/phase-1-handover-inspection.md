# Phase 1 handover inspection

Written before any Phase 2 file was created. The rule for this phase is inspect
first, change second, and preserve Phase 1 — so this document records what was
found, what was re-verified, and what Phase 2 was therefore allowed to assume.

## What Phase 1 delivered

A working, tested SaaS foundation that has no runtime dependency on Activepieces:

| Area                 | Phase 1 deliverable                                                                                      | State at handover                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Repository           | pnpm 11.7.0 workspace monorepo, Node 24.22.0 pinned via `engines` and `.nvmrc`, TypeScript 5.9.3         | Complete                                                                |
| Packages             | `@saas/contracts` (shared types), `@saas/api` (NestJS 12.6.3), `@saas/web` (Next.js 16.5.1)              | Complete                                                                |
| Local infrastructure | `compose.yaml`, project `saas-platform`: PostgreSQL 18.7, Redis 8.12.2, VersityGW S3                     | Complete, healthy                                                       |
| Database             | `saas` database, `saas_app` (DML) and `saas_migrator` (DDL) least-privilege roles, TypeORM migrations    | Complete                                                                |
| Configuration        | `.env.example` + `pnpm setup:env` + fail-closed validation (`docs/development/environment-variables.md`) | Complete                                                                |
| CI                   | GitHub Actions workflows for lint, typecheck, unit, repo, integration, runtime                           | Defined; **never executed** (no Git remote — see Phase 1 owner actions) |
| Docs                 | `docs/architecture/`, `docs/development/`, `docs/operations/`, `docs/security/`, ADR-0001…ADR-0006       | Complete                                                                |
| Tests                | `tests/repo`, `tests/runtime`, API unit + integration suites                                             | Passing at handover                                                     |

Phase 1's own completion report
([docs/phase-reports/phase-1-completion-report.md](../phase-reports/phase-1-completion-report.md))
records its verification evidence and its open owner actions.

## What was re-verified before touching anything

Each item below was executed during this inspection, not assumed from the Phase 1
report.

1. **The Phase 1 stack still starts and is healthy.**
   `docker compose ps` showed `saas-postgres`, `saas-redis` and
   `saas-object-storage` all `running (healthy)`; the API `GET /health` and the
   web app answered on ports 3001 and 3000.
2. **Phase 1's database is intact and independent.** The `saas` database exists
   in the `saas-platform-postgres-data` volume; `saas_app` and `saas_migrator`
   exist with their documented privileges.
3. **The published ports Phase 2 must not take** are: `55832` (PostgreSQL),
   `56379` (Redis), `59000` (object storage), `3001` (API), `3000` (web).
4. **The resource names Phase 2 must not reuse** are: compose project
   `saas-platform`, network `saas-platform-backend`, volumes
   `saas-platform-postgres-data`, `saas-platform-redis-data`,
   `saas-platform-object-data`, container prefix `saas-`, database `saas`,
   bucket `saas-local-private`, roles `saas_app` / `saas_migrator`.
5. **The credential names Phase 2 must not reuse**:
   `POSTGRES_SUPERUSER_PASSWORD`, `SAAS_APP_PASSWORD`,
   `SAAS_MIGRATOR_PASSWORD`, `SAAS_REDIS_PASSWORD`, `STORAGE_ACCESS_KEY_ID`,
   `STORAGE_SECRET_ACCESS_KEY`.
6. **`.gitignore` already ignores `.env` and `.env.*` while keeping
   `.env.example`**, so a new `infra/activepieces/.env` is covered by an existing
   rule rather than by a new one. Confirmed with `git check-ignore` (and pinned
   by test P2-CFG-006).

## What this constrained

- **No edits to Phase 1 files** were needed or made, with one exception: additive
  scripts in `package.json` (`ap:*`) and a new `ap:test` entry. Nothing existing
  was renamed, removed, or repointed.
- Activepieces gets its **own** Compose project, network, volumes, database,
  roles, Redis instance, bucket, credentials and ports. The separation is
  enforced mechanically in
  [infra/activepieces/scripts/validate-config.mjs](../../infra/activepieces/scripts/validate-config.mjs)
  and asserted by tests P2-ARC-002…P2-ARC-011.
- Phase 1's Redis runs with `--appendonly no` because it holds no durable data
  yet. Activepieces' Redis _does_ hold a job queue, so it runs with AOF on. That
  divergence is deliberate and recorded in ADR-006 rather than "fixed" in
  Phase 1.
- Phase 1's CI is defined but has never run. Phase 2 therefore does **not**
  claim CI coverage for its own suite; the Phase 2 evidence in
  [test-results.md](test-results.md) is from a local execution, and the reasoning
  is recorded in
  [known-issues-and-deferred-items.md](known-issues-and-deferred-items.md).

## Handover state carried forward

These Phase 1 items are still open and are **not** Phase 2's to close. They are
repeated here so they cannot be quietly lost:

| Item                                | Owner action                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| No Git remote configured            | Push the repository; CI workflows have never executed                               |
| Staging undeployed (ADR-0004 D1–D6) | Choose and provision the deployment target                                          |
| `P1-REC-013` skipped                | No `pg_dump` on the host; Phase 1 recovery was verified through a container instead |
