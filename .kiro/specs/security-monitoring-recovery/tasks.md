# Implementation Plan: Security, Monitoring and Recovery Hardening

## Overview

TypeScript and Node scripts in the existing repository. No new dependency or infrastructure. Do not edit Activepieces settings or weaken any existing test. Tests are kept to the listed cases.

## Tasks

- [x] 1. Alerting and signals
  - [x] 1.1 Add alert configuration, `AlertService`, module and wiring
    - `parse-env.ts` alerts block, `.env.example` and env doc names; `alert.service.ts`, `alert.module.ts`; register globally; hooks in `HealthController`, `HttpMetricsInterceptor`, `RateLimitService`; diagnostics `alerting.configured`; no URL ever logged
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 3.3_
  - [x] 1.2 Add `DatabaseService.poolStats()` and expose it in diagnostics
    - _Requirements: 3.1, 3.2, 3.4_
  - [x] 1.3 Extend logger redaction for provider, webhook and gateway secrets
    - _Requirements: 4.1_
  - [x] 1.4 Write alert, config and redaction tests
    - **Property 1: Alert payload is allow-listed**
    - **Validates: Requirements 2.1**
    - **Property 2: Cooldown suppresses repeats**
    - **Validates: Requirements 2.3**
    - **Property 3: Redaction removes secrets**
    - **Validates: Requirements 4.1, 4.2**
    - Cases: unconfigured status and log code, delivery to a local receiver, timeout returns failed, invalid URL rejected at startup, readiness failure raises `DEPENDENCY_DOWN` while liveness stays ok, diagnostics carries no secret
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.8, 2.9, 3.4, 4.2_

- [x] 2. Recovery evidence
  - [x] 2.1 Add `infra/scripts/backup-status.mjs` and the `ops:backup-status` script
    - Age of newest Activepieces and SaaS backups; `NO_BACKUP` and exit 1 when absent
    - _Requirements: 5.1_
  - [x] 2.2 Audit and fill SaaS restore verification gaps in `tests/runtime`
    - Read `infra/scripts/restore-db.mjs` and `tests/runtime/recovery.test.ts`; add only missing cases: runtime-role read of restored tenant data, tenant isolation after restore, corrupted archive rejected before writes, throwaway database removed, measured durations printed; run the Activepieces recovery suite too
    - _Requirements: 5.2, 5.3, 5.4, 5.5_
  - [x] 2.3 Add object readback integrity check
    - Script or test that, when storage is reachable, reads each stored template package and compares its SHA-256 to `template_versions`; reports NOT_PRESENT for storage backup and BLOCKED when storage is unreachable
    - _Requirements: 5.6_

- [x] 3. Posture and API security tests
  - [x] 3.1 Extend `tests/repo` posture checks over every compose file
    - No `privileged`, no Docker socket mount, no non-loopback database or cache ports, Activepieces strict and sandbox values unchanged
    - _Requirements: 6.1, 6.3_
  - [x] 3.2 Add API security cases for Phase 8 to 10 routes
    - Audit existing tests first and add only gaps, in `apps/api/test/integration/security-phase11.test.ts`
    - _Requirements: 7.1, 7.2, 7.3_

- [x] 4. Verification and handoff
  - [x] 4.1 Run the verification matrix
    - Run `pnpm test:repo`, API unit and integration, web tests, `pnpm test:runtime`, `pnpm ap:test` suites for sandbox and recovery, `scripts/security/env-audit.mjs`, `dependency-audit.mjs`, gitleaks if installed, lint, typecheck, format check; confirm runtime role flags from the live database; record results as passed, failed, blocked or not run
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 6.2_
  - [x] 4.2 Write `docs/phase-11/handoff.md`
    - One page: gate S1 to S9 status, fixes with paths, measured backup and restore durations, alert behaviour (unconfigured), blockers needing the owner, open findings, status PASS WITH EXTERNAL BLOCKERS or PARTIAL, Phase 12 readiness
    - _Requirements: 5.4, 5.6_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "2.1", "3.1"] },
    { "id": 1, "tasks": ["1.4", "2.2", "2.3", "3.2"] },
    { "id": 2, "tasks": ["4.1"] },
    { "id": 3, "tasks": ["4.2"] }
  ]
}
```
