# Phase 4 pre-implementation audit

Recorded before any Phase 4 code was written, per the brief's §0.1 and §12 Stage 0.
Everything below was observed in this checkout during Phase 4 work; nothing is copied
from an earlier report without re-verification. Where an earlier claim could not be
reproduced, the discrepancy is recorded in §5 rather than smoothed over.

Audit date: 2026-02-19 (this session).
Auditor: Phase 4 implementation agent.

---

## 1. Execution environment

| Item              | Observed value                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Host              | Windows, `C:\Users\Abhimanyu\Desktop\automation-building-setups`                         |
| Node.js           | v24.22.0 (matches `.node-version` and `.nvmrc`)                                          |
| Package manager   | pnpm workspaces (`pnpm-workspace.yaml`: `apps/*`, `packages/*`)                          |
| Container runtime | Docker Desktop; SaaS + Activepieces stacks currently running                             |
| Test runner       | vitest 5.1.2                                                                             |
| Database          | PostgreSQL 18.7 (`postgres:18.7-alpine3.25`), `saas-postgres` container, host port 55832 |
| Cache             | Redis 7.0.7, `saas-redis` container, host port 56379                                     |
| Object storage    | `saas-object-storage` (S3-compatible), host port 59000                                   |

## 2. Repository state

| Item         | Observed value                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------- |
| Branch       | `master`                                                                                            |
| HEAD         | `add0b28` — `docs(phase-3): state the from-zero rebuild and the readiness limitation in the report` |
| Working tree | clean on entry                                                                                      |
| Remotes      | **none configured** (`git remote -v` empty) → remote CI cannot be claimed (§5, G-1)                 |
| Commit chain | `9095d08` (Phase 2) → `14054a2` … → `0d6750b` → `add0b28`                                           |

Required Phase 1–3 artifacts, confirmed present on disk:

- `docs/phase-reports/phase-1-completion-report.md`; `docs/adr/0001`–`0006`
- `docs/phase-2/phase-2-completion-report.md`, `docs/phase-2/test-results.md`, `docs/phase-2/architecture-decisions/ADR-001`–`006`
- `docs/phase-3/` — 15 documents plus `architecture-decisions/ADR-007`–`010`
- `infra/activepieces/` — `compose.yaml`, `worker/`, `ingress/`, `monitoring/`, `scripts/`
- `tests/activepieces/` (Phase 2) and `tests/{workers,execution,queues,webhooks,schedules,security,recovery,load}` (Phase 3)

## 3. Existing stack inventory

### 3.1 Backend — `apps/api` (`@saas/api`)

| Concern                | Current state                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Framework              | NestJS 12.6.3 on Express 5.3.0                                                                                                   |
| Data access            | **raw `pg` 8.23.1** (`Pool`, parameterised queries). No ORM, no query builder                                                    |
| Cache                  | `ioredis` 5.11.1 via `CacheService` (probe only; key prefix `saas:`)                                                             |
| Validation             | hand-rolled env parser (`config/parse-env.ts`, 689 lines) + zod pipe for request bodies                                          |
| Logging                | pino 10.4.0 with a redaction module; `no-console` is lint-enforced                                                               |
| Observability          | `observability/metrics.ts`, `http-metrics.interceptor.ts`, request-id middleware                                                 |
| Error shape            | `common/filters/all-exceptions.filter.ts` → sanitized envelope from `@saas/contracts`                                            |
| Docs                   | `@nestjs/swagger` 12.1.3 present                                                                                                 |
| Health                 | `/health/live`, `/health/ready` probing database, redis and storage                                                              |
| Request hardening      | `security-headers.middleware.ts` (nosniff, DENY framing, no-referrer, no-store, HSTS), body-limit error handler, request timeout |
| Identity/authorization | **none**                                                                                                                         |

### 3.2 Frontend — `apps/web` (`@saas/web`)

Next.js 16.5.1 (App Router), React 19.3.1, zod 4.6.7. Six pages/components, a typed
`lib/api-client.ts`, and a `lib/env.ts` that reads only `NEXT_PUBLIC_*`. No auth UI,
no session handling, no route protection.

### 3.3 Shared packages

- `@saas/contracts` — 166 lines: error envelope schemas, `API_V1_PREFIX`, request-id
  constants, health/readiness/diagnostic schemas. This is where Phase 4 request/response
  contracts belong.
- `@saas/config` — shared TypeScript/lint/prettier configuration.

### 3.4 Database

- One migration: `apps/api/migrations/0001_platform_metadata.sql` (a `platform_metadata`
  key/value table, deliberately not a business table).
- Runner (`src/database/migrations/runner.ts`): version-ordered, **checksummed**,
  transactional per migration, serialised by `pg_advisory_lock(2024050101)` across
  concurrent deploys. **Forward-only** — `up` and `status`, no `down`. Phase 4 will keep
  that strategy and document forward-fix instead of rollback.
- Roles (`infra/docker/postgres/init/01-init-roles.sh`):
  - `saas_migrator` — owns database and `public` schema, has `CREATE`, `NOBYPASSRLS`, `NOSUPERUSER`.
  - `saas_app` — runtime role: `select, insert, update, delete` only, `NOBYPASSRLS`,
    `NOSUPERUSER`, **no `CREATE`**, **does not own tables**.
  - These are the right preconditions for row-level security: the runtime role is
    neither superuser, `BYPASSRLS`, nor the table owner.
- Backup/restore: `scripts/backup-db.mjs`, `scripts/restore-db.mjs` (+ URL wrapper),
  `pnpm db:backup` / `pnpm db:restore`; `scripts/reset-infra.mjs` carries a
  production-target guard.

### 3.5 Absent (must be built in Phase 4)

Confirmed by search, not assumption — no module, table, dependency, or configuration
for any of the following exists today:

1. User, tenant, workspace, membership, invitation, session, audit, or platform-staff tables.
2. Any authentication, password hashing, session, cookie handling, CSRF, or MFA code.
3. Cookie parsing (no `cookie`/`cookie-parser` dependency) or CSRF token handling.
4. Any authorization guard, permission catalogue, or tenant context.
5. Any row-level security policy.
6. Any email delivery integration (no provider, no sender, no templates).
7. Any per-identity or per-IP rate limiting (Redis is connected but only probed).
8. Any Activepieces project/tenant binding of any kind (correct for Phase 3, and Phase 4
   must keep it that way).

### 3.6 Testing and CI

| Layer                  | Command                             | Config                                  | Scope                                       |
| ---------------------- | ----------------------------------- | --------------------------------------- | ------------------------------------------- |
| API unit               | `pnpm test` → `@saas/api test:unit` | `apps/api/vitest.unit.config.ts`        | pure logic, no services                     |
| Web unit               | `pnpm test` → `@saas/web test`      | `apps/web/vitest.config.ts`             | components, api client                      |
| Repository             | `pnpm test:repo`                    | `tests/vitest.repo.config.ts`           | layout, compose, docs, security posture, CI |
| Integration            | `pnpm test:integration`             | `apps/api/vitest.integration.config.ts` | real app + real Postgres/Redis/storage      |
| Runtime                | `pnpm test:runtime`                 | `tests/vitest.runtime.config.ts`        | container/infrastructure behaviour          |
| Phase 2/3 Activepieces | `pnpm ap:test`                      | `tests/vitest.activepieces.config.ts`   | 174 tests, separate stack                   |

`apps/api/test/helpers/test-app.ts` builds the **real** application (real config
validation, real DI graph, real clients) without binding a port, and
`helpers/log-capture.ts` captures pino output for redaction assertions. Phase 4 API
tests will use the same harness so that auth is exercised through the real HTTP stack.

CI: `.github/workflows/ci.yml` exists with real steps (format, lint, typecheck, unit,
repo, build, then a service-backed job: infra up → migrate → integration → runtime).
**It has never run remotely** because the repository has no remote. Phase 4 may extend
the workflow file; it may not claim a remote run.

## 4. Baseline verification (recorded before changes)

| Gate                        | Result                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `pnpm test` — API unit      | **133/133 pass**, 9 files                                                                                          |
| `pnpm test` — web           | **38/38 pass**, 5 files                                                                                            |
| `pnpm test:repo`            | **72/72 pass**, 8 files — after the fix in §5                                                                      |
| `pnpm test:integration`     | **64/64 pass**, 6 files (real Postgres, Redis, storage)                                                            |
| `pnpm test:runtime`         | **21 pass, 1 skipped**, 3 files                                                                                    |
| Total Phase 1 SaaS baseline | **328 passing, 1 skipped (documented)**                                                                            |
| `pnpm ap:validate`          | passes: 55 variables, `edition=ee sandbox=SANDBOX_CODE_ONLY egress=STRICT storage=S3`, one documented SSRF warning |
| `pnpm ap:phase3:validate`   | 4/4 checks passed (Phase 3 evidence, unchanged)                                                                    |

### 4.1 Observed baseline on entry

The first baseline run (`pnpm test:all`) **failed** on the repository layer:

```
FAIL tests/repo/security-posture.test.ts > P1-INF-009
  no local credential appears outside the disposable example and its tests
  AssertionError: credential values leaked into:
    infra/activepieces/scripts/validate-config.mjs
```

Unit and web tests passed in that same run (web 38/38). The suite stops at the first
failing layer, so integration and runtime were re-run after the fix.

### 4.2 Baseline after the fix (all layers re-run)

| Layer       | Files | Result               |
| ----------- | ----- | -------------------- |
| API unit    | 9     | 133 passed           |
| Web         | 5     | 38 passed            |
| Repository  | 8     | 72 passed            |
| Integration | 6     | 64 passed            |
| Runtime     | 3     | 21 passed, 1 skipped |

The one skip is `P1-REC-013` (release-path backup over a connection URL): it calls
`pg_dump` from `PATH`, which this Windows host does not have. It skips with an explicit
reason rather than passing silently — correct behaviour, inherited, not introduced here,
and recorded again in the Phase 4 test results.

## 5. Discrepancies found on entry (recorded, not smoothed over)

### D-1 — Phase 3 left the repository gate red (regression, now fixed)

**Symptom.** `pnpm test:repo` failed with `P1-INF-009`.

**Root cause.** `infra/activepieces/scripts/validate-config.mjs` (added during Phase 3)
rejected Activepieces secrets that had been copied from the SaaS stack by comparing them
against a hardcoded `Set` of five literal local-development credential values. That guard
is a legitimate separation control, but implementing it copied the credentials into a
source file — precisely what `P1-INF-009` forbids.

**Why it escaped Phase 3.** Phase 3's exit evidence was `format:check`, `lint`,
`typecheck`, the Activepieces suite, and `ap:phase3:validate`. `pnpm test:repo` was not
part of that loop, so a repo-hygiene guard regressed without a red result.

**Fix.** The literal list is replaced with a _shape_ test
(`/local[_]?dev|dev[_]only/i`). This is strictly stronger than the list it replaces: it
rejects any credential shaped like a Phase 1 local-development credential, including ones
invented later, while the hex secrets that `ap:setup-env` generates never match. No
separation control was weakened and no credential value remains in the file.

**Verification.** `pnpm test:repo` → 72/72 pass; `pnpm ap:validate` still passes on the
live stack (55 variables, same single documented warning).

### D-2 — This host cannot run the Phase 3 external gates

Phase 3's Gate E remains BLOCKED (no staging hostname, DNS control, or publicly trusted
certificate). Recorded in `docs/phase-3/phase-3-completion-report.md`. It does not
affect Phase 4, but it is inherited, not resolved.

### D-3 — No Git remote

`git remote -v` is empty. CI definitions cannot be executed remotely, and Phase 4's
completion report must restate this rather than imply pipeline coverage.

## 6. Phase 3 prerequisite gate decision (§1.4)

Phase 3 is documented as **PARTIAL**, not complete:

| Gate                                   | Phase 3 verdict                         |
| -------------------------------------- | --------------------------------------- |
| A baseline preserved                   | PASS                                    |
| B real worker execution                | PASS                                    |
| C worker lifecycle and scaling         | PASS                                    |
| D queue and backpressure               | PASS                                    |
| **E public HTTPS and webhook ingress** | **BLOCKED** (external resources absent) |
| F scheduled triggers                   | PASS                                    |
| G security                             | PASS                                    |
| H observability and operations         | PASS                                    |
| I reproducibility and handover         | PASS                                    |

**Decision: proceed with Phase 4, under one binding constraint.**

Phase 4 builds identity, tenancy, authorization, RLS and audit — none of which requires
public webhook ingress. The unmet Phase 3 gate is about delivering inbound webhooks over
public HTTPS; it does not bear on whether tenant boundaries can be enforced in the SaaS
control plane.

Constraint **C-1 (in force for all of Phase 4):** no customer tenant is connected to a
live workflow execution path. This is consistent with §2.2 (Activepieces project
provisioning is out of scope) and with Phase 5 being the adapter phase. Any future
`automation_environment_bindings` row stays `unassigned`/`not_provisioned`, holds no
fabricated Activepieces project identifier, and authorizes nothing.

Constraint **C-2:** Phase 3's verified security posture is preserved untouched —
`AP_NETWORK_MODE=STRICT`, `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY`, `AP_SSRF_ALLOW_LIST`
exactly as documented in ADR-008, Activepieces pinned at 0.95.0 by tag and digest.

## 7. External prerequisites and blockers

| ID  | Blocker                                                       | Impact on Phase 4                                                                                                                                            | Status                                  |
| --- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| G-1 | No Git remote / runner                                        | CI workflow may be extended, cannot be claimed as run (affects `SEC` and `OPS` evidence)                                                                     | BLOCKED, owner action                   |
| G-2 | No email provider credentials                                 | Verification and invitation mail cannot leave the host. API must report a safe delivery error, never a false success. Development uses a labelled local sink | BLOCKED for real delivery, owner action |
| G-3 | Phase 3 Gate E (DNS/TLS/public host)                          | Inherited; no Phase 4 dependency                                                                                                                             | BLOCKED, owner action                   |
| G-4 | Activepieces second-project / cross-project API key licensing | Phase 4 does not attempt it                                                                                                                                  | Recorded, not attempted                 |
| G-5 | Vendor confirmation on shipping `ee` code commercially        | Phase 4 ships no Activepieces code                                                                                                                           | Recorded, not attempted                 |

Nothing in G-1…G-5 prevents the identity and tenancy foundation from being built and
verified. They are restated in the completion report so they cannot quietly disappear.

## 8. Invariants that Phase 4 must not break

1. **Phase 1:** `format:check`, `lint`, `typecheck`, `test`, `test:repo`,
   `test:integration`, `test:runtime` all green; no populated env file tracked; no local
   credential outside the disposable example; error envelope never leaks a stack trace;
   logs redact credentials; migration runner keeps checksums and its advisory lock.
2. **Phase 2:** all 90 Activepieces tests green; backup/restore, encryption-key
   rejection and corrupted-archive rejection intact; sandbox escapes still denied.
3. **Phase 3:** all 174 Activepieces tests green; strict network mode, pinned image
   digest, worker least privilege, queue semantics unchanged.
4. **Database:** `saas_app` remains non-owner, non-superuser, `NOBYPASSRLS`, without
   `CREATE`. Every schema change goes through the migrating role.
5. **Separation:** the SaaS database never writes Activepieces tables, and Activepieces
   credentials are never shared with the SaaS stack (or vice versa).

## 9. Decisions Phase 4 will make and record as ADRs

| ADR     | Subject                                                                                                              |
| ------- | -------------------------------------------------------------------------------------------------------------------- |
| ADR-011 | Authentication and session mechanism (server-side opaque sessions, Argon2id, cookie policy, rotation, CSRF strategy) |
| ADR-012 | Tenant/workspace domain model, composite constraints, and the automation-binding contract                            |
| ADR-013 | Row-level security design: transaction-local context, fail-closed policy, runtime role requirements, pooling safety  |
| ADR-014 | MFA design: TOTP, envelope encryption of seeds, recovery codes, staff enforcement                                    |
| ADR-015 | Platform staff separation from customer roles and the privileged-action policy                                       |

Phase 4 numbering starts at ADR-011 because `docs/adr/0001`–`0006` and Phase 3's
`ADR-007`–`010` are taken; the new ADRs live in `docs/phase-4/architecture-decisions/`
with an index that points back to their predecessors.
