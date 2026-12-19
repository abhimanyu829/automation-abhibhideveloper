# Requirements Document

## Introduction

Phase 12 closes the Phase 11 partial items that can be fixed in code, proves that the web clients written in Phases 8 to 10 work against the real API, verifies the Activepieces feature gates end to end, checks the release build and migration path, and records a truthful GO or NO-GO decision. It builds no new product feature.

Preflight facts (from the repository):

| Item                                                      | Finding                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web screens for billing, usage, dashboard and staff pages | Tested only with mocked clients. Real API compatibility is unproven.                                                                                                                                                                                |
| Phase 11 partials                                         | `format:check` fails on 194 files; `restore-db.mjs` skips the checksum when the manifest is missing and leaves a half-created database; CORS sends `Access-Control-Allow-Credentials` for denied origins; gitleaks not run                          |
| Owner-held, not fixable in code                           | No Git remote or CI, no mail provider, no staging DNS or TLS, no alert destination, no Activepieces licence or provisioning, no embed-key secret-manager binding, no payment-provider or AI-provider credentials, object-storage backup not present |
| Phase 4 RLS-187, RLS-188                                  | Deferred, unchanged                                                                                                                                                                                                                                 |

## Glossary

- **Release_Candidate**: The current working tree after the fixes in this phase.
- **Web_Client**: A client in `apps/web/lib` (`billing`, `usage`, `ai`, `templates`, `session`).
- **Gate_Status**: One of AVAILABLE, DISABLED, LICENSE_BLOCKED, INFRA_BLOCKED, NOT_IMPLEMENTED, DEGRADED.
- **Release_Decision**: `docs/phase-12/release-decision.md`.

## Requirements

### Requirement 1: Close the fixable Phase 11 partials

**User Story:** As the release lead, I want the Phase 11 findings that code can fix to be fixed, so that the remaining blockers are only owner-held.

#### Acceptance Criteria

1. WHEN `restore-db.mjs` is given an archive whose manifest file is missing, THE restore script SHALL refuse with a non-zero exit before creating any database.
2. IF a restore fails after the throwaway database was created, THEN THE restore script SHALL drop that database before exiting.
3. WHEN a request carries an unapproved `Origin`, THE API SHALL send neither `Access-Control-Allow-Origin` nor `Access-Control-Allow-Credentials`.
4. WHEN a request carries an approved `Origin`, THE API SHALL keep the existing CORS headers unchanged.
5. THE repository SHALL pass `pnpm format:check`, and any line-ending or formatting fix SHALL change formatting only.
6. WHERE a gitleaks binary or its official container image can run locally, THE verification SHALL run gitleaks over the repository using `.gitleaks.toml` and SHALL record findings without printing secret values, and otherwise SHALL record the scan as not run.

### Requirement 2: Web-to-API contract proof

**User Story:** As a customer or staff member, I want the screens to work with the real API, so that no page fails on a response shape mismatch.

#### Acceptance Criteria

1. THE verification SHALL run the real API and call each Web_Client method used by the customer pages against it, with a real session: published plans, current subscription, payments, usage summary, marketplace list and detail, deployment preflight, workspace AI access and usage.
2. THE verification SHALL do the same for the staff pages: plans list and preview, subscriptions list, webhook events, provider status, admin usage, AI providers, admin template list.
3. WHEN a Web_Client schema rejects a real API response, THE fix SHALL correct the schema or the client to match the API contract and SHALL NOT loosen validation to accept unknown shapes.
4. THE verification SHALL confirm that a customer session receives a refusal, not data, from every staff call.

### Requirement 3: Activepieces gate integrity

**User Story:** As the release lead, I want proof that blocked automation stays blocked, so that no customer sees a false success.

#### Acceptance Criteria

1. WHILE the Activepieces licence or Phase 3 ingress is unconfirmed, THE API SHALL refuse embed-session, flow activation and deployment with the existing explicit codes, and the verification SHALL confirm each response.
2. THE verification SHALL confirm that those refusals create no project, flow, run or credential record in the SaaS database and make no request to the Activepieces service.
3. THE dashboard capability card, marketplace deployment panel and workspace page SHALL show a refusal state and no workflow count or run metric when the capabilities report blocked.
4. THE verification SHALL confirm `AP_NETWORK_MODE=STRICT`, `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY` and the absence of changes under `infra/activepieces`.

### Requirement 4: Release build and migration check

**User Story:** As the release lead, I want the production build and migration path verified, so that a deployment is reproducible.

#### Acceptance Criteria

1. THE verification SHALL run the production builds for contracts, API and web, and `pnpm typecheck` and `pnpm lint`.
2. THE verification SHALL apply all migrations to a fresh disposable database through the existing runner, SHALL confirm 0 pending and 0 modified checksums, and SHALL confirm FORCE row-level security on the billing, usage and AI tenant tables and the runtime role flags.
3. THE verification SHALL scan the built web output and the tracked files for provider key names with values, webhook secrets and the gateway master key, and SHALL find none.
4. WHEN `NODE_ENV=production` and a required secret is missing or malformed, THE API SHALL refuse to start naming the variable only, and the verification SHALL confirm it for the Razorpay variable group and the alert URL.
5. THE verification SHALL confirm that every environment variable read by the code since Phase 8 appears in `.env.example` and `docs/development/environment-variables.md`.

### Requirement 5: Release decision

**User Story:** As the owner, I want a truthful go or no-go, so that I do not launch on false evidence.

#### Acceptance Criteria

1. THE Release_Decision SHALL list gates R1 to R11 with PASS, PASS WITH EXTERNAL BLOCKERS, PARTIAL or BLOCKED and the evidence command for each.
2. THE Release_Decision SHALL state exactly one outcome: GO PRODUCTION, GO LIMITED RELEASE, NO-GO EXTERNAL BLOCKERS or NO-GO TECHNICAL/SECURITY.
3. THE Release_Decision SHALL list each capability with its Gate_Status, including Activepieces workflows (blocked), payment provider (no credentials), AI provider (no credentials), mail (unavailable), alert destination (unconfigured) and remote CI (absent).
4. THE Release_Decision SHALL list the exact owner inputs needed to change the outcome and the repository state, including uncommitted work.
5. THE Release_Decision SHALL NOT report any blocked external integration as successful.
