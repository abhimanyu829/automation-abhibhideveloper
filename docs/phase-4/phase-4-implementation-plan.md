# Phase 4 implementation plan

Derived from `docs/phase-4/pre-implementation-audit.md`. Scope is Phase 4 only: identity,
tenancy, authorization, isolation, audit. No Activepieces adapter, no project
provisioning, no Phase 5 work.

## 1. Binding constraints carried into every stage

| ID  | Constraint                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-1 | No customer tenant is connected to a live workflow execution path. Bindings stay `unassigned`; no fabricated Activepieces project identifier.                          |
| C-2 | Phase 2/3 security posture untouched: `AP_NETWORK_MODE=STRICT`, `SANDBOX_CODE_ONLY`, the documented single-host SSRF exemption, Activepieces 0.95.0 by tag and digest. |
| C-3 | `saas_app` stays non-owner, `NOSUPERUSER`, `NOBYPASSRLS`, without `CREATE`. All schema changes via `saas_migrator` and the checksummed migration runner.               |
| C-4 | Fail closed. No fallback to a default tenant, no admin mode, no unscoped query.                                                                                        |

## 2. Technology decisions (ADR-011 … ADR-015)

| Concern          | Decision                                                                                                                      | Dependency                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Password hashing | Argon2id, `m=19456 KiB, t=2, p=1`, per-hash salt                                                                              | `@node-rs/argon2@2.2.2` (prebuilt napi; verified on this host)      |
| Sessions         | Server-side opaque sessions: 256-bit random secret, cookie carries the secret, database stores SHA-256 only                   | `cookie@2.0.2` for serialisation                                    |
| TOTP             | RFC 6238 via `otplib@13.6.0` (`generateSecret`/`generateSync`/`verifySync`), base32, period 30 s, 6 digits, tolerance ±1 step | verified on this host                                               |
| Seed encryption  | AES-256-GCM envelope encryption, key id recorded per row, `node:crypto`                                                       | —                                                                   |
| CSRF             | Double-submit token bound to the session row, `SameSite=Lax`, Origin allowlist as a second control                            | —                                                                   |
| Mail             | `EmailSender` port with `smtp` \| `capture` \| `disabled` drivers; `disabled` reports a delivery failure, never success       | `nodemailer@10.6.7`                                                 |
| Rate limiting    | Redis counter windows via Lua `INCR`+`PEXPIRE`, key namespaced under `saas:`, fail-closed                                     | `ioredis` (present)                                                 |
| RLS context      | `set_config('app.user_id'                                                                                                     | 'app.tenant_id', …, true)` — transaction-local, never session-level | —   |

## 3. Stages

Stage 0 — preflight (done): audit recorded, baseline measured, D-1 regression fixed, Phase 3 prerequisite decided (proceed under C-1).

Stage 1 — design: ADR-011…015, `phase-4-architecture.md`, `phase-4-threat-model.md`, `phase-4-permission-matrix.md`.

Stage 2 — schema and isolation:

- `0002_identity_and_tenancy.sql`: users, security, sessions, tokens, tenants, memberships, workspaces, invitations, roles/permissions, platform staff, audit, automation bindings; all FKs, check constraints, indexes, composite uniqueness.
- `0003_access_catalogue.sql`: version-controlled role and permission seed (idempotent).
- `0004_row_level_security.sql`: enable + force RLS, per-table policies, append-only audit trigger.
- `TenantContext` helper establishing transaction-local context; RLS test suite under the real `saas_app` role.

Stage 3 — authentication: register, verify, login, logout, sessions, reset/change, MFA, status transitions, rate limits.

Stage 4 — tenant/workspace domain: creation transactions, memberships, invitations, suspension, ownership transfer with last-owner invariant.

Stage 5 — authorization: permission catalogue evaluation, guards, tenant context resolution, scoped repositories, cross-tenant denial suite.

Stage 6 — minimal UI: auth pages, security/sessions, tenant/workspace selectors, member and invitation management, denial states.

Stage 7 — audit, metrics, redaction, runbooks.

Stage 8 — full verification: unit, integration, database/RLS, browser, security, Phase 1–3 regression, clean rebuild, completion report.

## 4. Mapping to the brief's gates

| Gate                          | Proving stage | Primary evidence                              |
| ----------------------------- | ------------- | --------------------------------------------- |
| A architecture and scope      | 0–1           | audit, ADRs, scope statement                  |
| B authentication              | 3             | REG/LOG/SES/VER/PWD/MFA suites                |
| C tenant/workspace lifecycle  | 4             | TEN/WSP/INV suites incl. concurrency          |
| D authorization and isolation | 2, 5          | RBAC/RLS suites, direct SQL under `saas_app`  |
| E platform staff separation   | 5             | AUD-197/198/199                               |
| F operations and audit        | 7             | AUD suite, redaction tests, migration runbook |
| G test evidence               | 8             | test-results matrix, 240 IDs                  |
| H Activepieces boundary       | all           | APB suite, C-1 restated in the report         |

## 5. Test placement

| Level        | Location                                       | Notes                                                                 |
| ------------ | ---------------------------------------------- | --------------------------------------------------------------------- |
| Unit         | `apps/api/test/unit/`                          | hashing, TOTP, token derivation, permission evaluation, redaction     |
| Integration  | `apps/api/test/integration/`                   | real Nest app via `helpers/test-app.ts`, real Postgres/Redis          |
| Database/RLS | `apps/api/test/integration/` (dedicated files) | connect **as `saas_app`**, assert isolation, reuse pooled connections |
| Repository   | `tests/repo/`                                  | no credential literals, docs present, CI wiring                       |
| Browser      | `apps/web/test/`                               | accessible states and real API calls                                  |

Every scenario in the brief's 240-case catalogue is mapped to a test file and recorded in
`docs/phase-4/phase-4-test-results.md` with one of PASS / FAIL / BLOCKED / N/A and a reason.
