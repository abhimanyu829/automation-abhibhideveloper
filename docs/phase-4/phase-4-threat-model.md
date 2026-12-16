# Phase 4 — Threat model

- **Phase:** 4
- **Status:** Implemented controls, verified per `phase-4-test-results.md`
- **Related:** ADR-011 … ADR-015

## 1. Assets, ranked by consequence of loss

| #   | Asset                                             | Loss means                                                                                                 |
| --- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A1  | Tenant isolation (the boundary itself)            | One customer reads or mutates another's data. Contractual and regulatory breach; unrecoverable trust loss. |
| A2  | Password hashes                                   | Offline cracking; credential reuse against the customer's other services.                                  |
| A3  | Session secrets                                   | Direct account takeover, including any tenant that user belongs to.                                        |
| A4  | TOTP seeds                                        | Permanent second-factor forgery for that account; survives a password reset.                               |
| A5  | One-time tokens (verification, reset, invitation) | Account takeover or unauthorised membership inside a window.                                               |
| A6  | Platform staff authority                          | Cross-customer exposure far beyond a single tenant.                                                        |
| A7  | Audit record                                      | Investigations become impossible; an attacker's actions become invisible.                                  |
| A8  | Tenant ownership continuity                       | A tenant with no owner nobody can administer — a self-inflicted outage.                                    |

## 2. Trust boundaries

```
browser ──TLS──▶ SaaS API ──▶ SaaS PostgreSQL (RLS, FORCE)
                    │  └───▶ Redis (rate limits, fail-closed)
                    │  └───▶ mail provider (no credentials supplied → MAIL_UNAVAILABLE)
                    │
                    └─ ✗ never ─▶ Activepieces PostgreSQL / admin API (Phase 5, licensed)

operator ──out-of-band migration role──▶ schema, permission catalogue, platform staff
```

What crosses each boundary, and the rule applied:

1. **Browser → API.** Everything is untrusted: cookies, headers, JSON bodies, path and query parameters. `tenant_id`, `workspace_id`, `role`, `status` and permission claims from the client are _selectors or noise_, never authority. Request bodies are `strict()` zod schemas, so an unlisted field is a validation error rather than a silent write — mass assignment is structurally impossible, not filtered.
2. **API → database.** The connection uses `saas_app`: no `CREATE`, does not own tables, `NOBYPASSRLS`, and `FORCE` row-level security means the same policies bind everyone. Tenant context is transaction-local and written in exactly one module (ADR-013).
3. **API → Redis.** Responsible for rate limiting. Unavailable ⇒ refuse, never unbounded (ADR-011).
4. **API → mail provider.** No provider exists in this environment, so delivery is reported as unavailable rather than simulated.
5. **API → Activepieces.** Does not exist in Phase 4. The automation binding can only say `unassigned`/`not_provisioned` with a null external reference, enforced by a check constraint.
6. **Operator → database.** The migration role can change schema, seed the permission catalogue and grant platform staff. It is not used at runtime, and the application cannot perform those writes.

## 3. Threats and mitigations

### 3.1 Authentication

| Threat                                                          | Mitigation                                                                                                                                | Evidence                       |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Credential stuffing / password spraying                         | Per-email+IP distributed limit with hashed keys, generic responses, no account lockout an attacker can trigger                            | `P4-RL-001…021`, `LOG-022…024` |
| Brute force                                                     | Same limiter, exponential-unfriendly fixed window, atomic `INCR`+`PEXPIRE` so a burst cannot slip through                                 | `P4-RL-014`                    |
| Account enumeration by response                                 | One generic `INVALID_CREDENTIALS` for unknown email and wrong password; registration and forgot-password respond identically either way   | `LOG-017/018/031`, `REG-004`   |
| Account enumeration by timing                                   | Argon2id dummy verification for the no-user path, so both paths pay the same cost                                                         | `P4-SEC-007`                   |
| Password cracking after a database dump                         | Argon2id 19 MiB / t=2 / p=1, unique salt per hash, re-hash on next login when the baseline rises                                          | `P4-SEC-001…004`               |
| Session fixation                                                | A pre-authentication session is always destroyed; login creates a new session, and the secret rotates again after MFA and password change | `SES-037/038`                  |
| Session theft via XSS                                           | `HttpOnly` cookie; the secret never appears in a JSON body or browser storage                                                             | `SES-039`, `LOG-035`           |
| Session replay after rotation                                   | Rotation is one guarded `UPDATE ... where token_hash = $old`; the old secret cannot win a race                                            | `SES-047`                      |
| Stale session after revocation or suspension                    | Authorisation reads membership and user status from the database on every request; revocation is immediate, no re-login required          | `RBAC-166`, `SES-043/044/046`  |
| CSRF                                                            | Origin validated first, then a double-submit token **bound to the server-side session** — a planted cookie cannot match the recorded hash | `P4-CSRF-001…044`, `SEC-206`   |
| Login CSRF (attacker logs a victim into the attacker's account) | `POST /auth/login` is explicitly a CSRF target too: `@SkipCsrf()` skips the token check but keeps origin validation                       | `P4-CSRF-040…042`              |
| Password-reset takeover                                         | Single-use hashed token, short-lived, bound to the account; a reset revokes **all** sessions and every other outstanding reset token      | `PWD-063…068`                  |
| Email/verification token replay                                 | Consumption is `update ... where consumed_at is null` with `rowCount` checked, so a replay and a concurrent second attempt both fail      | `VER-052/054/060`              |
| MFA bypass                                                      | A correct password yields `auth_level='primary'`, which can only complete the challenge; privileged operations require `auth_level='mfa'` | `MFA-081/082`, `LOG-026`       |
| MFA seed extraction                                             | AES-256-GCM with key id and purpose as associated data; a ciphertext moved between columns fails the tag check                            | `P4-SEC-020…026`, `MFA-079`    |
| TOTP brute force                                                | 6 digits is 10⁶ values, so verification is rate-limited as a sensitive operation                                                          | `MFA-083`                      |
| Recovery-code reuse, including concurrent use                   | Guarded `update ... where used_at is null`, `rowCount` checked; only hashes stored                                                        | `MFA-084/085/086`              |
| Enrolment lock-out                                              | Enrolment is not activation: MFA turns on only after a valid code from the new seed                                                       | `MFA-077/078`                  |
| Disabling MFA with a stolen session                             | Requires step-up (MFA or current password) and is audited                                                                                 | `MFA-088`                      |

### 3.2 Multi-tenancy

| Threat                                          | Mitigation                                                                                                       | Evidence                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Cross-tenant IDOR/BOLA                          | Resource lookup is scoped inside the verified tenant; row-level security as the floor                            | `SEC-203`, `P4-RLS-171/172`     |
| Workspace id substitution                       | `(workspace_id, tenant_id)` composite foreign key makes a mismatched pair unrepresentable                        | `WSP-121`, `P4-RLS-186`         |
| Tenant id substitution via header, body or path | The selector is re-verified against active membership on every request; it is never authority                    | `SEC-205`, `P4-RLS-178`         |
| Cross-tenant write                              | `42501` from the policy, or zero rows                                                                            | `P4-RLS-173/174/175`            |
| RLS context leakage on a pooled connection      | Transaction-local `set_config`; the context is read back and compared before business SQL runs                   | `P4-RLS-181/182`, `SES-050`     |
| Silent widening when context is missing         | Accessors turn unset into `NULL`, which matches nothing; a malformed value raises                                | `P4-RLS-176/177`                |
| Role escalation by the application              | Writes on `roles`, `permissions`, `role_permissions`, `platform_staff_memberships` revoked from the runtime role | `42501` in `P4-RLS-185` context |
| Last-owner removal, including concurrently      | Owner set locked inside one transaction; the invariant is checked under the lock                                 | `TEN-106/109`, `OPS-229`        |
| Revoked membership reusing an old session       | Membership is read per request, not from a claim                                                                 | `RBAC-166`, `TEN-105`           |
| Unscoped list/count/export                      | Every list is tenant-scoped and paginated with an allowlisted sort                                               | `P4-RLS-189`                    |
| Platform permission inherited by a customer     | Separate table, separate namespace, separate resolver                                                            | `AUD-198`                       |

### 3.3 Application and data

| Threat                          | Mitigation                                                                                                                                            | Evidence                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| SQL injection                   | Parameterised queries only; no dynamic SQL construction from identifiers                                                                              | `SEC-201`                       |
| Mass assignment                 | `strict()` schemas; `role`, `status`, `tenant_id`, `owner_id` are not writable fields anywhere                                                        | `SEC-202`, `REG-010`            |
| Secret in a log line            | pino redaction plus an audit metadata allow-list; credential-shaped keys become `[redacted]`                                                          | `SEC-214`, `P4-AUD-193`         |
| Secret in an error body         | The exception filter returns a sanitised envelope: code, message, details. No SQL, stack, token or hash                                               | `SEC-213`                       |
| Unsafe production configuration | Boot fails on a missing MFA key, a `Secure`-cookie/`http` mismatch, or capture mail in production                                                     | `SEC-215/216`, `P4-SEC-027/028` |
| Open redirect                   | Return destinations are relative-only or allowlisted                                                                                                  | `INV-148`, `SEC-210`            |
| Fail-open on dependency loss    | Rate limiting refuses; authorisation fails closed; a missing context sees nothing                                                                     | `LOG-029`, `SEC-220`            |
| Audit record tampering          | No UPDATE/DELETE policy, plus row and statement triggers raising `insufficient_privilege`                                                             | `AUD-195`, `P4-AUD-195`         |
| Silent loss of an audit event   | The row is written in the caller's transaction, so it commits with the change it describes; a security-critical transition fails with its transaction | `P4-AUD-191/192`, `AUD-200`     |

## 4. Residual risks

1. **TOTP is phishing-susceptible.** A real-time proxy can relay a code. WebAuthn is the mitigation and is deliberately not claimed in this phase (ADR-014).
2. **Redis is an authentication dependency.** With Redis down, authentication is refused rather than unbounded. Availability is traded for security on purpose, and the runbook says so.
3. **No provider for email.** Verification, reset and invitation mail cannot be delivered in this environment. The API reports `MAIL_UNAVAILABLE`; the flows are correct but unusable end-to-end for a real user until credentials are supplied. This is an external blocker, not a defect.
4. **TOTP key rotation is an operator obligation.** The configured key id must remain available while sealed rows exist. Losing the key locks every MFA user out; the runbook defines the rotation and the recovery path.
5. **A single compromised application process is still a compromise of every tenant it can read.** RLS bounds it to the tenants it establishes context for; it does not make a fully compromised process harmless. That is why the catalogue and staff tables are write-protected from the application.
6. **No rate limit is a guarantee.** Distributed windows bound an attack, they do not eliminate it. Slow, low-volume stuffing stays possible, which is why login is audited and alertable.
7. **Timing side channels are reduced, not proven absent.** Dummy verification equalises the dominant cost; it is not a formal constant-time guarantee across the whole request path.

## 5. Out of scope for Phase 4 (explicitly not mitigated here)

Activepieces project provisioning, the embedded editor, template/marketplace execution, AI provider administration, billing, and platform impersonation. Any threat that depends on those capabilities is Phase 5+ and must be modelled there. No control in this document assumes a licensed Activepieces capability, an Enterprise feature, or redistributable `ee` code.
