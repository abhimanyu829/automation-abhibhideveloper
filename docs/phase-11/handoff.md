# Phase 11 handoff: security, monitoring and recovery

**Status: PARTIAL (updated after Phase 12; see Phase 12 closure).** Controls, alerting code, pool signals, redaction and recovery proofs are in place and tested. Closed in Phase 12: format check, gitleaks run, and both backup findings. Object-storage backup is now PRESENT (proven on local storage only). Still open: every owner-held integration. Phases 8 to 12 are committed on `master`. Phase 3, 4 and 5 gates are unchanged.

## Gates

The spec has no S1 to S9 labels. They map to Requirements 1 to 7 plus two cross-cutting gates.

| Gate | Area                              | Result                                           | Evidence                                                                                                                                                                                                                                                                                                            |
| ---- | --------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1   | Existing controls re-verified     | PASS                                             | API unit 514, API integration 533, web 165, `test:repo` 92, ap subset 93. Web can time out under load; the rerun passes.                                                                                                                                                                                            |
| S2   | Alerting                          | PASS WITH EXTERNAL BLOCKERS                      | `alert.test.ts` and `alerts-health.test.ts` pass. With no webhook the service reports `ALERT_DESTINATION_UNCONFIGURED`. Real delivery was never exercised (BLOCKED_EXTERNAL). Counters are per process.                                                                                                             |
| S3   | Pool and health signals           | PASS                                             | `database-pool-stats.test.ts`; pool stats surfaced in health output.                                                                                                                                                                                                                                                |
| S4   | Log redaction                     | PASS                                             | `redaction.ts` covers provider key, webhook signature header and gateway key; `logging.test.ts`.                                                                                                                                                                                                                    |
| S5   | Backup visibility and recovery    | PARTIAL (restore-db findings closed in Phase 12) | AP recovery 7/7 (backup 174 s, restore 206 s). SaaS backup 10.4 s, restore 22 to 25 s. `backup-status` and `restore-isolation` tests pass. Open findings below. Object-storage backup is PRESENT (backup, restore and readback proven on local storage; real R2/production bucket not exercised).                   |
| S6   | Container and secret posture      | PARTIAL                                          | Posture test passes. Dependency audit 0 findings. Runtime role `saas_app` is not superuser, not `BYPASSRLS`, and owns no tables. `infra/activepieces` untouched. **gitleaks: CLOSED in Phase 12.** v8.28.0 via Docker: 0 leaks in git history; working-tree findings only in git-ignored `infra/activepieces/.env`. |
| S7   | Focused API security cases        | PASS                                             | `security-phase11.test.ts` passes.                                                                                                                                                                                                                                                                                  |
| S8   | Repository quality                | PASS (closed in Phase 12)                        | `lint`, `typecheck` and `format:check` pass. `.kiro/**/tasks.meta.json` is ignored in `.prettierignore` as tooling-generated.                                                                                                                                                                                       |
| S9   | Runtime and external dependencies | PASS WITH EXTERNAL BLOCKERS                      | `test:runtime` 34 passed, 0 skipped. P1-REC-013 now runs through the Docker `pg_dump` fallback and passes. The bundle scan is value-level using sentinels (12 variables, 0 hits); it does not read `.env`, so names not on the list go undetected. Owner inputs below.                                              |

### Regressions fixed in the final pass

Both fixes were reviewed with `git diff`: correct and minimal. Filtered rerun (`pnpm test:runtime -t "P1-INF-013|P1-DB-005"`): **2 passed, 0 failed** (11 s). Docker Desktop had to be started first, because the first attempt failed with the daemon down.

- **P1-INF-013** (`infra/docker/web.Dockerfile`, +7 lines). `next.config.ts` imports `./lib/embed-sdk`, which the runtime stage did not copy, so `next start` failed. The stage now copies `apps/web/lib/embed-sdk.ts` (it has no local imports) and sets `NEXT_PUBLIC_API_BASE_URL` from the build argument. The rerun used the existing `saas-web:phase1-verify` image. I confirmed it contains `lib/embed-sdk.ts` and the env var. P1-INF-010, which builds the image, was not rerun.
- **P1-DB-005** (`tests/runtime/infrastructure.test.ts`). It expected the ledger to be exactly `0001`. It now compares the ledger with the migration files in `apps/api/migrations`, so new migrations do not break it.

## Changes

- Alerting: `apps/api/src/observability/alert.service.ts`, `alert.module.ts`, `event-window.ts`, config in `apps/api/src/config/parse-env.ts`, hooks in `health.controller.ts`, `http-metrics.interceptor.ts`, `apps/api/src/auth/rate-limit.service.ts`, `apps/api/src/bootstrap.ts`.
- Pool stats: `apps/api/src/database/database.service.ts`, `health.service.ts`.
- Redaction: `apps/api/src/common/logging/redaction.ts`.
- Scripts: `infra/scripts/backup-status.mjs`, `infra/scripts/verify-object-integrity.mjs`.
- Tests: `alert.test.ts`, `security-phase11.test.ts`, `restore-isolation`, `object-integrity`, `tests/repo/backup-status.test.ts`, `tests/repo/security-posture.test.ts`, `tests/runtime/infrastructure.test.ts`.
- Compose: YAML escape fix in `infra/llm-gateway/compose.yaml`. Image: `infra/docker/web.Dockerfile`.

## Open findings

| Severity   | Finding                                                                                                                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Medium     | **CLOSED (Phase 12): manifest is now required and the partial database is cleaned up on failure.** Was: `restore-db.mjs` skips the checksum check when the manifest is missing, and leaves a half-created database when a restore fails. |
| Low        | **CLOSED (Phase 12): the credentials header is suppressed for unapproved origins.** Was: CORS sends `Access-Control-Allow-Credentials` for unapproved origins, without `Access-Control-Allow-Origin`. Browsers ignore it.                |
| Limitation | The object integrity check is vacuous when run as the migrator role under FORCE RLS. It needs `INTEGRITY_DATABASE_URL` with a privileged role.                                                                                           |
| Gap        | **CLOSED (Phase 12): object backup, restore and readback are proven on local storage.** The real R2/production bucket was not exercised.                                                                                                 |

## Owner inputs needed

Alert webhook URL. Mail provider. Staging DNS and TLS. Git remote and CI. Secret-manager binding. Backup RPO and RTO targets. A privileged database role for the integrity check.

## Deferred

RLS-187 and RLS-188 (background-job tenant context) stay deferred. No job service exists.

## Phase 12 readiness

**Conditionally ready. Phase 12 outcome: NO-GO EXTERNAL BLOCKERS (see `docs/phase-12/release-decision.md`).** Phase 12 can start on application work because nothing in the code path is blocked. Before any production claim it needs the owner inputs above, a git remote so CI can run on the committed work. Alert delivery and recovery targets cannot be called verified until the owner supplies a destination and RPO/RTO numbers.
