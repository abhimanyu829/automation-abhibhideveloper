# Design Document

## Overview

Two Node scripts under `infra/scripts` (`backup-objects.mjs`, `restore-objects.mjs`) using `@aws-sdk/client-s3` resolved from `apps/api` and the existing `STORAGE_*` variables (see `verify-object-integrity.mjs`). Manifest `objects-<ts>/manifest.json` under `artifacts/object-backups/`. `backup-status.mjs` gains the object line. `backup-db.mjs` falls back to `docker exec <postgres container> pg_dump` when `pg_dump` is not on PATH. `scripts/security/bundle-secret-scan.mjs` builds with sentinel env values and scans output. Final step commits the work.

## Testing Strategy

Runtime tests: object backup then restore into a disposable bucket then readback and cleanup, refusal on corrupted file, refusal on live bucket name, missing manifest refused. Existing P1-REC-013. A repo test for the bundle scan script. No property tests.

## Correctness Properties

Not applicable.
