# Implementation Plan: Final Integration and Release Decision

## Overview

Fix what code can fix, prove the web and API work together, verify the gates and the release path, then record the decision. Do not edit applied migrations, Activepieces settings or weaken tests.

## Tasks

- [x] 1. Close fixable Phase 11 partials
  - [x] 1.1 Harden `restore-db.mjs` and test it
    - Require the manifest unless `--no-manifest`; drop the throwaway database on any failure; add cases to `tests/runtime/restore-isolation.test.ts` for missing manifest refusal (no database created) and cleanup on failure
    - _Requirements: 1.1, 1.2_
  - [x] 1.2 Remove `Access-Control-Allow-Credentials` for unapproved origins
    - Middleware in `bootstrap.ts`; tighten the case in `apps/api/test/integration/security-phase11.test.ts`; keep `cors.test.ts` green
    - _Requirements: 1.3, 1.4_
  - [x] 1.3 Make `pnpm format:check` pass
    - Diagnose the 194 failures; formatting-only change
    - _Requirements: 1.5_
  - [x] 1.4 Run gitleaks
    - Via local binary or the official container; record counts by rule and file; otherwise record not run
    - _Requirements: 1.6_

- [x] 2. Integration proof
  - [x] 2.1 Write the web-to-API contract test and fix mismatches
    - `apps/api/test/integration/web-contract.test.ts` per design; customer calls, staff calls, customer refused on staff calls
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x] 2.2 Verify Activepieces gate integrity
    - `apps/api/test/integration/activepieces-gates.test.ts` per design; confirm UI refusal states; confirm `infra/activepieces` untouched and strict and sandbox values
    - _Requirements: 3.1, 3.2, 3.3, 3.4_

- [x] 3. Release build and migration check
  - [x] 3.1 Run builds, fresh-database migration, production-mode startup refusal and secret scans
    - Include env-variable coverage check for `.env.example` and the env doc; fix omissions in those two files only
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5_

- [x] 4. Final matrix and decision
  - [x] 4.1 Run the full matrix once
    - API unit and integration, web, `test:repo`, `test:runtime`, Activepieces subset, lint, typecheck, format check; record exact counts and classify blocked or not-run items
    - _Requirements: 5.1_
  - [x] 4.2 Write `docs/phase-12/release-decision.md` and update the Phase 11 handoff statuses
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "1.4"] },
    { "id": 1, "tasks": ["2.1", "2.2", "3.1"] },
    { "id": 2, "tasks": ["4.1"] },
    { "id": 3, "tasks": ["4.2"] }
  ]
}
```
