# Requirements Document

## Introduction

Phase 11 hardens what exists. The preflight below comes from the repository, not from earlier phase reports.

| Area                                                                                                   | Finding                                                                                       | Label                                      |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Auth, CSRF, CORS, headers, rate limiting, RLS, runtime role, audit                                     | Implemented and covered by existing unit, integration and `tests/repo` suites                 | VERIFIED by rerun                          |
| Activepieces strict network and sandbox                                                                | `tests/security/sandbox.test.ts`, `tests/activepieces`, `tests/repo/security-posture.test.ts` | VERIFIED by rerun                          |
| Secret and dependency scanning                                                                         | `scripts/security/env-audit.mjs`, `dependency-audit.mjs`, `.gitleaks.toml`                    | VERIFIED by rerun                          |
| Health and readiness for PostgreSQL, Redis, storage; structured logs with redaction; HTTP metrics sink | Exists                                                                                        | VERIFIED, with gaps below                  |
| Redaction of Phase 8 to 10 secrets (provider key, webhook signature header)                            | To be checked                                                                                 | NEEDS_FIX if absent                        |
| Database pool saturation signal                                                                        | No pool metrics exposed                                                                       | NEEDS_FIX                                  |
| Alert adapter and destination                                                                          | No alert code exists; only `infra/activepieces/monitoring/alerts.md`                          | NOT_PRESENT, implement minimally           |
| Alert delivery to a real destination                                                                   | No destination is configured                                                                  | BLOCKED_EXTERNAL                           |
| Activepieces database backup and restore into a throwaway database, with checksum and key checks       | `infra/activepieces/scripts`, `tests/activepieces/recovery.test.ts`                           | VERIFIED by rerun                          |
| SaaS database backup and restore                                                                       | `infra/scripts/backup-db.mjs`, `restore-db.mjs`, `tests/runtime/recovery.test.ts`             | VERIFIED by rerun, gaps to check           |
| Backup age visibility                                                                                  | No command reports it                                                                         | NEEDS_FIX                                  |
| Object storage backup and restore                                                                      | No script exists, and only platform template packages are stored                              | NOT_PRESENT. Readback integrity check only |
| Background-job tenant context (RLS-187, RLS-188)                                                       | No job service exists                                                                         | Deferred, unchanged                        |
| Real mail, staging DNS or TLS, remote CI, secret-manager binding                                       | Owner-held                                                                                    | BLOCKED_EXTERNAL                           |

No architecture, dependency, Activepieces setting or tenancy model changes. No new job, scheduler or vendor.

## Glossary

- **Alert_Service**: Small backend service that raises a safe alert to one configured webhook.
- **Alert_Destination**: The HTTPS URL in `ALERT_WEBHOOK_URL`.
- **Readiness**: `GET /api/v1/health/ready`.
- **Pool_Stats**: Total, idle and waiting counts of the PostgreSQL client pool.
- **Backup_Status**: A command that reports the age of the newest backup of each database.

## Requirements

### Requirement 1: Re-verification of existing controls

**User Story:** As the lead, I want fresh evidence that existing controls still hold, so that the gate decision rests on current runs.

#### Acceptance Criteria

1. THE Phase 11 verification SHALL rerun the existing security suites: `pnpm test:repo`, the API unit and integration suites, the Activepieces suites relevant to sandbox and recovery, and the SaaS runtime recovery suite.
2. THE verification SHALL record each result as passed, failed, blocked or not run, with the command.
3. IF a rerun fails, THEN THE verification SHALL report the defect with its file and severity and SHALL NOT weaken the test.
4. THE verification SHALL confirm from the live database that the runtime role is not a superuser, does not have `BYPASSRLS` and does not own tenant tables.

### Requirement 2: Alerting

**User Story:** As an operator, I want alerts on real failures and an honest signal when no destination exists, so that outages are not silent.

#### Acceptance Criteria

1. WHERE `ALERT_WEBHOOK_URL` is set to an HTTPS URL without embedded credentials, THE Alert_Service SHALL POST a JSON alert with only `code`, `severity`, `component`, `correlationId`, `timestamp` and `environment`.
2. IF `ALERT_WEBHOOK_URL` is not set, THEN THE Alert_Service SHALL log `ALERT_DESTINATION_UNCONFIGURED` with the alert code, SHALL return the status `unconfigured`, and SHALL NOT report delivery.
3. THE Alert_Service SHALL suppress a repeated alert with the same code and component within `ALERT_COOLDOWN_SECONDS` (default 300) and SHALL return `suppressed`.
4. IF delivery fails or exceeds 3 seconds, THEN THE Alert_Service SHALL return `failed`, log the failure without the URL, and SHALL NOT throw into the calling request.
5. THE Alert_Service SHALL raise `DEPENDENCY_DOWN` when readiness finds PostgreSQL, Redis or storage unavailable.
6. THE Alert_Service SHALL raise `API_ERROR_RATE` when at least 10 server errors (status 500 or above) occur within 60 seconds.
7. THE Alert_Service SHALL raise `AUTH_ABUSE` when at least 10 rate-limit refusals on authentication buckets occur within 60 seconds.
8. THE diagnostics endpoint SHALL report whether an Alert_Destination is configured and SHALL NOT return its URL.
9. THE startup configuration validation SHALL reject a non-HTTPS or credential-bearing `ALERT_WEBHOOK_URL` naming the variable and not its value.

### Requirement 3: Pool and health signals

**User Story:** As an operator, I want to see database pool pressure, so that I can tell saturation from an outage.

#### Acceptance Criteria

1. THE DatabaseService SHALL expose Pool_Stats.
2. THE diagnostics endpoint SHALL include Pool_Stats and no connection string.
3. WHEN the pool has waiting clients at the time of a readiness check, THE Alert_Service SHALL raise `DB_POOL_SATURATED`.
4. WHEN PostgreSQL is unreachable, THE Readiness SHALL report not ready while liveness stays healthy.

### Requirement 4: Log redaction

**User Story:** As a security reviewer, I want no secret in logs, so that logs are safe to ship.

#### Acceptance Criteria

1. THE logger SHALL redact the `x-razorpay-signature` header, provider key values, webhook secrets, the AI gateway master key and authorization or cookie headers.
2. THE test suite SHALL log a sample object containing each secret name and SHALL find none of the values in the output.

### Requirement 5: Backup visibility and recovery proof

**User Story:** As an operator, I want to know how old my backups are and that they restore, so that recovery claims are measured.

#### Acceptance Criteria

1. THE Backup_Status command SHALL print the age of the newest Activepieces backup and the newest SaaS backup, and SHALL exit non-zero and print `NO_BACKUP` for a database with none.
2. THE SaaS restore verification SHALL restore the newest backup into a throwaway database, SHALL verify the unprivileged runtime role can read restored tenant data, and SHALL verify row-level security still hides one tenant's rows from another after the restore.
3. THE SaaS restore verification SHALL reject a corrupted archive before any restore write.
4. THE verification SHALL record measured backup and restore durations and SHALL state no RPO or RTO target.
5. THE verification SHALL remove its throwaway databases.
6. THE Phase 11 handoff SHALL record object-storage backup as NOT_PRESENT and SHALL include a readback check that every stored template package matches its recorded SHA-256, when storage is reachable.

### Requirement 6: Container and secret posture

**User Story:** As a reviewer, I want automated posture checks over every compose file, so that no privileged container or secret slips in.

#### Acceptance Criteria

1. THE repository checks SHALL fail if any compose file under `compose.yaml`, `infra/**` sets `privileged: true`, mounts the Docker socket, or publishes a database or cache port on a non-loopback address.
2. THE repository checks SHALL fail if a tracked file matches the existing secret patterns, and SHALL print file and rule only.
3. THE verification SHALL confirm the Activepieces configuration still has `AP_NETWORK_MODE=STRICT` and sandbox mode `SANDBOX_CODE_ONLY` and SHALL change neither.

### Requirement 7: Focused API security cases

**User Story:** As a reviewer, I want the listed API security behaviours proven, so that the gate is evidence-based.

#### Acceptance Criteria

1. THE test suite SHALL cover: unauthenticated denial on private routes, customer denial on staff routes, cross-tenant identifier rejection, malformed input rejection, no credentialed CORS for an unapproved origin, CSRF refusal without a token, and no stack trace or SQL in error responses.
2. WHERE an existing test already covers a case, THE verification SHALL rerun it and SHALL add no duplicate.
3. THE new test cases SHALL include the Phase 8 to 10 routes (`/billing/*`, `/usage/summary`, `/admin/usage`, `/admin/billing/*`).
