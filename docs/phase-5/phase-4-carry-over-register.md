# Phase 4 carry-over register (open items that Phase 5 must not silently close)

Phase 4 is **NOT COMPLETE**. Phase 5 builds on it without changing that status, and this register is
the single place where the unfinished items live so that no later phase report can quietly absorb
them.

Last verified against Phase 4's own records at commit `bf0d626` (Round 45), tree clean, and re-checked
during Phase 5 Stages 5.0–5.4.

## 1. Deferred test IDs — deferred, not passed

| ID        | Requirement                                                                                                                   | Status       | Why it cannot be closed yet                                                                                                                    | Acceptance evidence that will close it                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RLS-187` | A background-job subject loads tenant context from the **persisted job record** and applies RLS with the runtime role         | **DEFERRED** | No real background-job table or worker exists in the product; inventing one to satisfy a test ID is explicitly forbidden (brief §13.1, §28.22) | A migration adding a real job record with `tenant_id`, a worker that sets scope from that row (not from a payload), and an integration test proving cross-tenant invisibility and a null-scope zero-row read |
| `RLS-188` | Same, for the failure path: a job whose persisted tenant is missing or malformed must write nothing and record a safe failure | **DEFERRED** | Same dependency as `RLS-187`                                                                                                                   | The failure-path half of that same test, plus evidence that no partial write occurred                                                                                                                        |

Coverage therefore stands at **238/240**, and the two uncovered IDs are these. Phase 5 does not add a
scheduler, a job table, or a fake subject to move this number.

## 2. Infrastructure blockers (external, unowned by any code change)

| Item                 | Status      | Effect on Phase 4                                                                     | Effect on Phase 5                                                                               |
| -------------------- | ----------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| No Git remote        | **BLOCKED** | Remote CI cannot run; no PR checks exist                                              | Same. CI configuration may be prepared, but "CI passed" is never claimed                        |
| No mail provider     | **BLOCKED** | Invitations and email verification are exercised against a stub; delivery is unproven | No new dependency, but any Phase 5 notification would inherit it                                |
| No staging DNS/TLS   | **BLOCKED** | Staging is local-only                                                                 | `ALLOWED_EMBED_ORIGINS` cannot be configured, so Gate E cannot be attempted even with a licence |
| No alert destination | **BLOCKED** | Metrics and logs are exported, alert _delivery_ is unproven                           | Same; Phase 5 reports delivery as blocked rather than claiming alerts fired                     |

## 3. Phase 3 dependency that Phase 5 inherits

| Item                                                                                | Status      | Consequence                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 3 Gate E — public HTTPS origin, TLS, webhook-triggered flows, scheduled flows | **BLOCKED** | The activation family (`webhook_triggers`, `scheduled_triggers`, `activation`, `production_execution`) stays refused, and `PHASE3_PUBLIC_INGRESS_READY` stays false. A licence would not change this |

Phase 5 must not enable customer-facing production activation, and must not describe an editor
rendering as execution proof.

## 4. Security carry-over

| Item                                                             | Status   | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `P4-KI-40` — local development secrets printed into a transcript | **OPEN** | An inline masking filter failed during one `docker inspect` and printed `AP_JWT_SECRET`, `AP_ENCRYPTION_KEY`, `AP_POSTGRES_PASSWORD`, `AP_REDIS_PASSWORD`, and `AP_S3_*`. Rotation is required before the deployment is used for anything beyond local development. Corrective control: `scripts/security/env-audit.mjs` prints name, classification, presence, and length only. Phase 5 never printed a credential value and never will |

## 5. What Phase 5 added to the boundary, and how it stays compatible

- Migration `0007` extended the automation-binding states; migration `0008` added
  `automation_external_identities` through the **same** composite foreign key to `workspaces(id,
tenant_id)` and the same FORCE RLS pattern; migration `0009` added platform-scoped signing-key
  metadata with no tenant data.
- No earlier-phase guard was weakened. Two earlier-phase guards were touched, both deliberately and
  both in the direction of completeness:
  - `APB-234` failed during Stage 5.1 because a _code comment_ contained the exact phrase its scanner
    forbids; the comment was reworded and the guard was left untouched (recorded in
    `docs/phase-5/phase-5-stage-5.2-client-hardening.md`);
  - `P1-DB-004` (the schema drift guard) failed during Stage 5.4 because it asserts an exact table
    inventory. The inventory was extended with the two new tables and a comment naming the migrations
    that create them — extending a drift guard's allowlist is the approved path for a reviewed
    migration; deleting or loosening the assertion would not be.

## 6. Phase 4 regression evidence carried into Phase 5

| Suite                                 | Last observed in Phase 5                                                     | Command                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| API unit                              | **406 passed (406)**, 29 files, before Stage 5.4 additions                   | `cd apps/api && pnpm --silent vitest run --config vitest.unit.config.ts`                |
| API integration                       | **331 passed (331)**, plus Phase 5 suites                                    | `… --config vitest.integration.config.ts`                                               |
| Load baseline (Round 45)              | `artifacts/phase4-load-baseline.json`, 100 users / 10 tenants, zero failures | `… test/integration/load-baseline.test.ts`                                              |
| Coverage report                       | `238/240`, uncovered `RLS-187`, `RLS-188`                                    | `node scripts/report/phase4-test-coverage.mjs`                                          |
| Dependency audit / image verification | green                                                                        | `node scripts/security/dependency-audit.mjs`, `node infra/scripts/verify-api-image.mjs` |

These are re-run at Stage 5.9, and the numbers are reported there rather than assumed from this table.
