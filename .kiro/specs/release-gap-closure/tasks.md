# Implementation Plan: Release Gap Closure

## Tasks

- [x] 1. Object-storage backup and restore
  - [x] 1.1 Add object backup, restore and status scripts with runtime tests
    - `infra/scripts/backup-objects.mjs`, `restore-objects.mjs`, root scripts `ops:backup-objects` and `ops:restore-objects`, `backup-status` object line; env names only in docs
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_

- [x] 2. Release-path backup
  - [x] 2.1 Add the Docker `pg_dump` fallback and run P1-REC-013
    - _Requirements: 2.1, 2.2, 2.3_

- [x] 3. Bundle secret scan
  - [x] 3.1 Add `scripts/security/bundle-secret-scan.mjs`, a root script and a repo test
    - _Requirements: 3.1, 3.2, 3.3_

- [ ] 4. Commit and decision
  - [-] 4.1 Run the matrix, update docs, and commit the work
    - Rerun lint, typecheck, format:check, API unit and integration, web, test:repo, test:runtime; update `docs/phase-12/release-decision.md` and `docs/phase-11/handoff.md`; check staged files and gitleaks; commit on master
    - _Requirements: 4.1, 4.2, 4.3, 5.1_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "3.1"] },
    { "id": 1, "tasks": ["4.1"] }
  ]
}
```
