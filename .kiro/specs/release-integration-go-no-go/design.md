# Design Document

## Overview

Small code fixes, two integration test files, a release verification run and one decision document. No new architecture.

## Components

- `infra/scripts/restore-db.mjs`: require `<archive>.manifest.json` unless an explicit `--no-manifest` flag is passed for legacy archives (the flag prints a warning); wrap the create-restore-verify sequence in a `try/finally` that drops the throwaway database on failure. Keep the existing live-database guard.
- CORS: in `apps/api/src/bootstrap.ts`, after `enableCors`, add a small middleware that deletes `Access-Control-Allow-Credentials` from the response when `Access-Control-Allow-Origin` is not set. Approved origins are unchanged. `security-phase11.test.ts` gains the assertion.
- Formatting: diagnose the 194 failures first. If they are line-ending differences caused by Git autocrlf versus `.prettierrc.json` / `.gitattributes`, fix the configuration or normalize in one formatting-only commit-ready change; otherwise run `prettier --write` on the failing files. No other change in those files.
- gitleaks: run `docker run --rm -v <repo>:/repo ghcr.io/gitleaks/gitleaks:<pinned> detect --source /repo --config /repo/.gitleaks.toml --redact --no-banner` when Docker is available; record the findings count by rule and file only.
- `apps/api/test/integration/web-contract.test.ts`: starts the real app with `createAuthHarness`, listens on an ephemeral port, constructs the real Web_Clients from `apps/web/lib` with that base URL and the harness session cookie and CSRF token, and calls each method listed in Requirement 2. It reuses fixtures from `billing-flow.test.ts` (published plan, activated subscription via signed webhook, AI usage rows). Mismatches are fixed in the client or schema.
- `apps/api/test/integration/activepieces-gates.test.ts`: audits `activepieces-adapter.test.ts` and `template-marketplace.test.ts` for existing gate assertions and adds only missing ones: refusal codes for embed-session, activate, deployment; row counts unchanged in SaaS tables; no outbound request to the Activepieces base URL (a counting stand-in server).
- Web page tests for refusal states only where an existing test does not cover them.

## Release verification

Run once and record: `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, API unit and integration, web, `test:repo`, `test:runtime`, Activepieces subset, migration status plus a fresh scratch database migration, production-mode startup refusal checks, bundle and tracked-file secret scan, gitleaks, env-variable coverage check.

## Decision document

`docs/phase-12/release-decision.md`, one page: outcome, scope, gate table R1 to R11, capability Gate_Status table, evidence commands with counts, blockers with owners, next actions to reach GO, repository state.

## Testing Strategy

New: two integration files (about 12 cases) plus fixes' regression tests (restore manifest, cleanup, CORS). Everything else is a rerun. Property tests are not needed: no new pure logic.

## Correctness Properties

Not applicable. The new behaviour is covered by example and integration tests.
