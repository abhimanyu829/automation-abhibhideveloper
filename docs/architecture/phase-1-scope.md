# Phase 1 scope

Phase 1 of 12 establishes the foundation only. This document states precisely what was built, what
was deliberately not built, and how each claim is verified.

## Objective

A new developer can clone the repository, follow `docs/development/local-setup.md`, start the local
dependency stack, apply migrations, run both applications, and execute the full test suite — without
undocumented manual steps and without any cloud access. The foundation is secure by default,
reproducible, tested, and documented, and it prepares a clean boundary for Activepieces without
implementing it.

## In scope and where it lives

| Deliverable                            | Implementation                                                                                         | Evidence                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| Repository structure and conventions   | `apps/`, `packages/`, `infra/`, `docs/`, `tests/`, root tooling                                        | `P1-REP-*`                         |
| Frontend scaffold                      | `apps/web` (Next.js App Router, Tailwind, typed API client, error/not-found boundaries)                | `P1-WEB-*`                         |
| Backend scaffold                       | `apps/api` (NestJS modular monolith, `/api/v1`, OpenAPI from real controllers)                         | `P1-API-*`                         |
| Shared contracts                       | `packages/contracts` (zod schemas consumed by API and web)                                             | `P1-API-015`, web client tests     |
| Configuration management               | `apps/api/src/config/parse-env.ts`, `.env.example`, `docs/development/environment-variables.md`        | `P1-CFG-*`                         |
| Local Docker infrastructure            | `compose.yaml`, `infra/docker/postgres/init/`, `infra/scripts/*`                                       | `P1-INF-*`                         |
| PostgreSQL connectivity and migrations | `apps/api/src/database/**`, `apps/api/migrations/0001_platform_metadata.sql`                           | `P1-DB-*`                          |
| Redis connectivity and health          | `apps/api/src/cache/cache.service.ts`                                                                  | `P1-RED-*`                         |
| Private object storage                 | `apps/api/src/storage/**`                                                                              | `P1-STO-*`                         |
| Logging, request correlation, health   | `apps/api/src/common/logging/**`, `apps/api/src/health/**`                                             | `P1-OBS-*`                         |
| CI quality pipeline                    | `.github/workflows/ci.yml`                                                                             | `P1-CI-*`                          |
| Staging readiness                      | `.github/workflows/deploy-staging.yml`, `docs/operations/staging-deployment.md`                        | Section 8 of the completion report |
| Domain/DNS/TLS design                  | `docs/architecture/environment-matrix.md`, `docs/adr/0004-…`                                           | Documented requirements only       |
| Security baseline                      | `docs/security/phase-1-security-baseline.md`, `.gitleaks.toml`, hardening in code and compose          | `P1-REP-*`, `P1-OBS-*`             |
| Backup/restore design + tested restore | `infra/scripts/backup-db.mjs`, `infra/scripts/restore-db.mjs`, `docs/operations/backup-and-restore.md` | `P1-DB-011…014`, `P1-REC-*`        |
| Documentation and handover             | `docs/**`, `README.md`, `CONTRIBUTING.md`, `SECURITY.md`                                               | `P1-DOC-*`                         |

## Explicitly out of scope (and therefore absent, not stubbed)

No part of the following exists in the repository — not a route, not a table, not a component, not a
disabled button:

- customer registration, sign-in, sign-out, password reset, MFA, sessions, tokens;
- tenants, workspaces, memberships, invitations, RBAC policy;
- Activepieces deployment, source modification, project provisioning, embedding, workflow APIs;
- workflow builder UI, workflow execution, scheduling, run history;
- template marketplace, import/export, approvals, versioning;
- AI provider registry, model routing, LiteLLM deployment, LLM budgets;
- subscription plans, payment provider integration, invoices, entitlements;
- customer dashboard or administrator portal beyond the technical landing surface;
- production customer data, real integrations, or real customer records of any kind.

The landing page states this publicly: the _Available in this release_ list and the _Not available
yet_ list are literal, and the page contains no fake control (`P1-WEB-002`).

## Phase 1 acceptance mapping

| Gate                                                                                   | Where verified                                                                 |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Repository structure documented and Activepieces separate                              | `tests/repo/repository.test.ts`                                                |
| Frontend starts, builds, renders safely                                                | `apps/web/test/**`, `pnpm build:web`                                           |
| Backend starts, builds, validates configuration, sanitizes errors                      | `apps/api/test/unit/**`, `apps/api/test/integration/**`                        |
| Node and package manager pinned; lockfile reproducible                                 | `tests/repo/repository.test.ts` (`P1-REP-001…003`)                             |
| PostgreSQL/Redis/object storage reachable locally, pinned, loopback-only, health-gated | `tests/repo/compose.test.ts`, `tests/runtime/**`                               |
| API uses `/api/v1`, request ids propagate, logs redact                                 | `apps/api/test/integration/http-hardening.test.ts`                             |
| Migrations reproducible, production-guarded, least-privilege role                      | `apps/api/test/integration/database.test.ts`, `tests/runtime/recovery.test.ts` |
| Backup created and restored into a fresh non-production database                       | `tests/runtime/recovery.test.ts`                                               |
| CI runs all mandatory checks and cannot hide a failure                                 | `.github/workflows/ci.yml`, `tests/repo/ci.test.ts`                            |
| Security baseline documented, gaps listed                                              | `docs/security/phase-1-security-baseline.md`                                   |
| Runbooks match the real scripts                                                        | `docs/operations/**`, `tests/repo/docs.test.ts`                                |

## Definition of done used in this phase

A checked box requires executed evidence: a command that ran, an output that was observed, or a test
that asserted the behaviour. Code presence alone does not satisfy a criterion, and a skipped test is
never counted as passed. Where verification was impossible (cloud deployment), the item is reported
as blocked with the exact prerequisite instead of being marked complete.

## Prerequisites handed to Phase 2

- Owner decisions: cloud provider/region, container registry, domain + DNS, TLS/edge, secret store,
  Activepieces edition/licensing, isolation depth, payment provider (see ADR-0004 and the report).
- Engineering: identity phase begins from the `saas_app` role, the validated configuration module, the
  `/api/v1` surface, and the contract package. No tenant context exists yet; the request-context
  extension point in `common/logging` is where authenticated tenant context will be attached.

Phase 2 must not begin until the owner explicitly authorises it.
