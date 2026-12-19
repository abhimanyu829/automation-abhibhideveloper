# Phase 4 — completion report

## 1. Executive summary

Phase 4 built the SaaS identity and tenancy foundation: registration, email verification,
login, opaque server-managed sessions, TOTP MFA with recovery codes, password reset and
change, tenants, workspaces, tenant and workspace membership, a central permission
catalogue, invitation-based onboarding, database row-level security with transaction-local
tenant context, structured audit events, and a minimal web UI that calls the real API.

Four executed suites back this report: API integration 315/315 across 29 files, API unit
333/333 across 23 files, web 71/71 across 8 files, and a root typecheck that emitted no
diagnostics. 238 of the 240 required catalogue scenarios have a test that names them.

Phase 4 is **not** complete. One acceptance gate fails. The invitation lifecycle is covered
end to end — all twenty INV scenarios, including the mail-provider outage, which runs against
a second application instance whose transport genuinely cannot deliver. The Activepieces
boundary is now covered in full (all ten APB scenarios, including an execution of the Phase 2
and Phase 3 suites: 174/174), the audit block in full, and the application-security block
except one case that needs a CI runner. The migration and recovery group is covered too, by
executing the documented backup, restore and migrate commands against disposable databases
rather than describing them. Seven catalogue scenarios remain unexecuted, three of them for
reasons no code change can fix. Details are in section 17 and in `phase-4-test-results.md`.

The most consequential finding of the phase was not a missing feature. It was that the
entire Phase 4 route tree returned 404 in a real server while 241 integration tests passed,
because the feature modules were reachable only through a test-only injection seam. A green
suite had been proving things about a module graph production never built. That is fixed and
the fix is guarded by a test which was verified in both directions.

## 2. Final Phase 4 status

**NOT COMPLETE.**

- Gate A — Architecture and scope: holds.
- Gate B — Authentication: holds.
- Gate C — Tenant/workspace lifecycle: **holds**. Ownership transfer is one transaction:
  step-up protected, promotion before demotion, and the caller's role re-read inside the
  transaction so two concurrent transfers cannot both succeed (`TEN-107`, `TEN-108`,
  `TEN-109`, `RBAC-153`, `SEC-219`, `AUD-194`; `OPS-229` proves the invariant when a removal
  races a transfer). All twenty invitation scenarios are executed, including the mail outage:
  `INV-149` boots an application with `MAIL_DRIVER=disabled`, where the create answers 503
  `MAIL_UNAVAILABLE` and the invitation is left revoked rather than pending.
- Gate D — Authorization and isolation: holds. Every direct-SQL isolation case runs as the
  runtime role, the pooled-connection cases prove no context survives a request or a rollback,
  and the privileged-role cases are measured rather than assumed: the owner is filtered by
  `FORCE`, a superuser bypasses everything, and the runtime role can do neither. Pagination
  parity is proven too — the page, its `total` and a direct scoped count must agree, and an
  offset past the end still reports the tenant's total (`RLS-189`). The only RLS scenarios
  without evidence (`RLS-187`/`188`) concern background jobs, which this phase does not have.
- Gate E — Platform staff separation: holds.
- Gate F — Operations and audit: holds, with the recovery path now _executed_ rather than
  described: `OPS-221`…`OPS-224` create disposable databases, apply the migrations, interrupt
  one and recover, detect a drifted checksum and clear it with the documented remedy, and take a
  real backup, restore it and drop it again. Doing so found two defects in the documented
  recovery scripts (`P4-KI-36`), both fixed. `AUD-200` proves that a security-critical
  transition aborts when its audit record cannot be written, and
  `SEC-220`/`OPS-225`/`OPS-226` prove fail-closed behaviour of a database or Redis outage.
- Gate G — Test evidence: **fails**, on two scenarios that were **deferred by an explicit owner
  decision** (Round 45): `RLS-187`/`188`, which describe a background-job path Phase 4 does not
  have. Deferral is a status, not a pass: they are recorded in
  `phase-4-carry-over-register.md` with their dependency and the evidence that will close them.
  `OPS-228` closed this round. The previously blocked
  `RLS-183`/`184` are now executed by connecting as the real table owner and as the bootstrap
  superuser with credentials read from the ignored local configuration, and `SEC-217` by running
  the scan locally instead of waiting for a CI runner — the gate it feeds can be shown to fail,
  which is what "explicitly accepted" requires. `OPS-230` is executed end to end: the image is
  built through a dedicated builder, proven credential-free, started against the compose stack,
  and answered ready.
- Gate H — Activepieces boundary: holds. No Phase 5 work has started and automation
  bindings are restricted to `unassigned` / `not_provisioned`.

## 3. Repository commit and changed-file summary

Head at the time of writing: the commit subject `measure the load baseline and close OPS-228
from two sessions`, on branch `master`, whose parent is `cfc7e6d`. It is named by subject
rather than hash because amending a commit rewrites its hash, and a document that pins a hash
it cannot survive a wording fix with is a document that will be wrong. No git remote is
configured
(`git remote` reports none), which is an owner-side blocker recorded in section 19.

Recent Phase 4 commits, newest first:

| Commit    | Subject                                                           | Changed                               |
| --------- | ----------------------------------------------------------------- | ------------------------------------- |
| see §3    | measure the load baseline and close OPS-228 from two sessions     | 7 files, 629 insertions, 52 deletions |
| `766bbc6` | prove unverified invitees cannot reach an invitation (INV-141)    | 6 files, 87 insertions, 24 deletions  |
| `a1f86c9` | cover expired/revoked accept, workspace admin, token binding      | 5 files, 229 insertions, 28 deletions |
| `5050eee` | cover role-change and invitation audit trail (INV-145/150)        | 5 files, 118 insertions, 24 deletions |
| `7e4dc24` | cover concurrent acceptance, cross-tenant invite, return path     | 5 files, 206 insertions, 28 deletions |
| `de311eb` | add the generated test results document                           | 2 files, 694 insertions               |
| `af7d200` | admit the reviewed Phase 4 namespaces to the OpenAPI allowlist    | 1 file, 11 insertions, 4 deletions    |
| `56e370d` | mount the tenancy and invitation route trees in production        | 8 files, 2235 insertions, 1 deletion  |
| `6898acc` | green the integration suite at 241/241                            | integration suite repaired            |
| `02bda9a` | type the member role state as the assignable union                | web typecheck 29 → 0                  |
| `e510615` | allow the CSRF and tenant selector headers through CORS preflight | CORS relaxation, scoped               |
| `c8ef065` | stop collapsing 5xx error codes to SERVICE_UNAVAILABLE            | error mapping                         |
| `298e7b7` | two database posture defects found by asserting, not describing   | RLS / role posture                    |

Changed areas across the phase: `apps/api/src/{auth,authorization,tenancy,invitations,audit,database,cache,mail,storage,common}`,
`apps/api/migrations/0001…0006`, `apps/api/test/{unit,integration,helpers}`,
`packages/contracts/src/index.ts`, `apps/web/`, `scripts/report/`, and `docs/phase-4/`.

## 4. Phase 1–3 baseline and regression results

The Phase 1 and Phase 2 foundations were preserved and were not rebuilt.

- Phase 1 HTTP hardening, configuration validation, CORS, health, database, Redis, storage,
  shutdown, audit and tenant-scope suites still run and pass inside the integration and unit
  suites above. The OpenAPI guard `P1-API-015` is intact and was extended rather than
  weakened when Phase 4 namespaces appeared.
- Phase 2 Activepieces 0.95.0 was not upgraded, its containment settings were not relaxed,
  and no Phase 4 code writes to its database. See Gate H and section 19.
- Phase 3 is partial (section 5). No customer tenant was connected to live workflow
  execution.

Regression evidence is the four suite summaries in section 1, plus an execution of the Phase 2
and Phase 3 Activepieces suites against the running deployment, which is what `APB-239`
requires:

```
cd <repo root>
pnpm --silent vitest run --config tests/vitest.activepieces.config.ts
  Test Files  14 passed (14)
       Tests  174 passed (174)
    Duration  1172.40s
     exit     0
```

That run covers the Phase 2 backup/restore and deployment checks and the Phase 3 worker,
execution, queue, webhook, schedule, security and recovery suites, on the pinned
`ghcr.io/activepieces/activepieces:0.95.0` deployment with `AP_NETWORK_MODE=STRICT` and
`AP_EXECUTION_MODE=SANDBOX_CODE_ONLY` unchanged. No Phase 4 change was made to that stack.

## 5. Phase 3 prerequisite verification

Phase 3 is PARTIAL. Its Gate E is BLOCKED on owner-provided resources; its Gates A, B, C, D,
F, G, H and I pass. Consequence for Phase 4: identity and tenancy were built independently
of unfinished execution features, and no customer tenant was connected to live workflow
execution. `AP_NETWORK_MODE=STRICT`, `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY`, the single-host
SSRF allowlist and the Activepieces 0.95.0 pin all remain in force. This decision was
recorded before Phase 4 work began and is unchanged.

## 6. Implemented architecture and module boundaries

NestJS modules, each with one responsibility, composed in `apps/api/src/app.module.ts`:

- `auth` — registration, login, logout, verification, password reset and change, MFA,
  sessions, CSRF, rate limiting.
- `authorization` — permission catalogue, role mapping, guards, tenant/workspace selector
  resolution.
- `tenancy` — tenants, workspaces, membership, lifecycle, automation binding contract.
- `invitations` — invitation creation, delivery, acceptance, revocation, resend.
- `audit` — structured, append-only security events.
- `database` — pool, migrations runner, `withTransaction` with verified scope.
- `cache`, `mail`, `storage`, `common`, `config`, `health`, `observability` — infrastructure.

Tenant scope is a first-class argument: queries are shaped as
`findWorkspaceForTenant(tenantId, workspaceId)` rather than `findById(id)`, so scope cannot
be dropped by accident. Authorization is enforced in the guard layer via
`@RequirePermission('…')` and re-checked in services and in the database.

`tenancy`, `invitations` were registered in the production module graph at `56e370d`. Until
then they were imported only by tests.

## 7. Authentication features completed

- Registration with deterministic email normalisation and a unique normalised identity.
- Password hashing with a modern memory-hard scheme; plaintext is never stored or logged.
- Single-use, time-limited, hash-at-rest email verification tokens; resend supersedes the
  previous token; replay and expiry fail.
- Login with generic invalid-credential responses, distributed rate limiting over Redis, and
  account-status gating for pending, suspended and disabled states.
- Session creation only after every check; MFA challenge when enabled.
- Password reset with generic responses for unknown and known accounts, token hashing,
  single use, and invalidation of outstanding tokens plus all sessions.
- Authenticated password change requiring current-password step-up.
- Account suspension revokes sessions as part of the transition.
- Mail is never faked: with no provider configured the API returns `MAIL_UNAVAILABLE`
  rather than claiming delivery.

## 8. Session and MFA implementation

Sessions are opaque and server-managed. Only a hash of the session secret is stored; the
cookie is `HttpOnly` with a narrow path, `Secure` in production and an explicit `SameSite`
policy. Idle timeout and absolute lifetime both apply. The identifier rotates on
authentication, on MFA completion, on password change and on other sensitive transitions.
Logout revokes the current session; logout-all and password reset revoke every session.
Revocation is a database state change, so it takes effect across instances immediately and
a stale session claim can never substitute for current membership.

CSRF is enforced for cookie-authenticated state changes with a dedicated header constant and
a guard; Origin/Referer checking is an additional control, not the only one. CORS is a strict
allowlist and it is never combined with a wildcard when credentials are enabled.

MFA is TOTP. Enrolment begins only for an authenticated user, requires step-up, and only
becomes active after a valid code is confirmed. Secrets are encrypted at rest and never
logged. Recovery codes are single-use, hash-stored, displayed once, consumed atomically under
a row lock so concurrent use cannot succeed twice, and rate limited. WebAuthn and passkeys
are deliberately absent and no non-functional control is shown for them. Impersonation is
absent.

## 9. Tenant and workspace data model

`users`, `user_security`, `auth_sessions`, `email_verification_tokens`,
`password_reset_tokens`, `tenants`, `tenant_memberships`, `workspaces`,
`workspace_memberships`, `invitations`, `roles`, `permissions`, `role_permissions`,
`platform_staff_memberships`, `audit_events`, `automation_environment_bindings`.

Relationship rules are enforced by foreign keys and composite constraints, not only by
service code: a workspace belongs to exactly one tenant, a workspace membership carries both
`tenant_id` and `workspace_id` with a composite constraint proving they agree, and duplicate
active memberships are prevented by a unique constraint. `invitations` carries
`invitations_scope_shape`, `invitations_status_valid`, `invitations_terminal_consistent` and
`invitations_workspace_in_tenant`. `automation_environment_bindings` permits only
`unassigned` or `not_provisioned` in this phase, so a binding cannot masquerade as a
provisioned environment.

Identifiers are UUIDs and are never treated as proof of authorization.

## 10. Membership, invitation and ownership lifecycle

Tenant creation is one transaction: tenant, creator's active owner membership and the default
workspace commit together or not at all. `TEN-093` proves the failure path by holding an
exclusive lock on `workspaces` and observing the request cancelled by its own statement
timeout, leaving nothing committed.

Tenant and workspace membership support add, role change, suspend, reactivate and remove,
with paginated listing of safe fields. Duplicate active memberships are prevented at the
database. Suspending or removing a tenant membership makes workspace access unusable
immediately, because authorization re-reads current membership on every request rather than
trusting the session.

Invitations are bound to a normalised email, a tenant, optionally a workspace, and a role;
tokens are high-entropy, hashed at rest, single-use and time-limited; acceptance is atomic,
idempotent, and requires the accepting account's verified email to match. Return paths are
validated against an allowlist to prevent open redirects.

**Ownership transfer is implemented, step-up protected and race-safe.** `POST
/tenants/:tenantId/ownership/transfer` names the recipient by user id plus a step-up proof (the
current password, or a current authenticator code); no field can choose the role granted or the
role the caller keeps. The recipient is promoted to `tenant_owner` and the caller demoted to
`tenant_admin` in one transaction, promotion first, so the tenant is never momentarily ownerless.
Because both of two concurrent requests pass the permission guard before either commits, the
service re-reads the caller's membership inside the transaction and refuses the loser as no
longer the owner — the race `TEN-109` proves. The recipient must be an active, email-verified
member; a pending, suspended or unverified account is refused. The audit record carries the
tenant scope and the before/after role identifiers, never the proof.

## 11. RBAC permission matrix and enforcement points

Migration `0003_access_catalogue.sql` seeds permissions, roles and their grants — 111
catalogue rows in total — and is version controlled and idempotent under re-application.
`apps/api/src/authorization/permissions.ts` is the typed catalogue, with the assignable
tenant role set deliberately excluding `tenant_owner` so ownership cannot be granted through
a membership write.

Enforcement happens at three layers:

1. Guard layer — every protected route carries
   `@UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)` plus an explicit
   `@RequirePermission('<permission>')`.
2. Service layer — each operation re-checks tenant and workspace scope and ownership.
3. Database layer — RLS policies, section 12.

Roles are collections of permissions; there are no scattered `if (role === …)` checks in
place of a permission test. A customer role cannot grant platform authority, and platform
roles are evaluated from a separate staff membership that customer membership cannot confer.
Unknown permissions are denied by default.

The full role-to-permission matrix is in `phase-4-permission-matrix.md`.

## 12. Tenant-context and RLS design and evidence

Context resolution is deterministic and server-side: authenticate from the session record,
treat any requested tenant/workspace identifier as a selector only, read current membership
and status from the database, confirm the tenant is active, confirm the workspace belongs to
that exact tenant, then build an immutable request-scoped context. Absent, malformed, stale
or ambiguous context fails closed.

`apps/api/src/database/transaction.ts` applies context with transaction-local
`set_config('app.user_id' | 'app.tenant_id', …, true)`, then reads both values back and
compares them before any query runs, rejecting a non-UUID tenant. Because the setting is
transaction-local, a pooled connection cannot leak one request's tenant context into the
next. `FORCE ROW LEVEL SECURITY` is applied to the tenant-owned tables and the runtime role
is neither owner nor `BYPASSRLS`, so policies actually bind it.

Evidence: `RLS-171…190` exercise reads, inserts, updates, absent and malformed context,
forged selectors, pooled-connection reuse, exception rollback and direct SQL enumeration
under the real runtime role. Covered: RLS-171, 172, 173, 174, 175, 176, 177, 178, 179, 180,
181, 182, 185, 186, 190. Not covered: RLS-183 and RLS-184 (what owner and bypass roles do to
the policies), RLS-187 and RLS-188 (background-job context), RLS-189 (pagination parity).

One known defect: `/auth/me` can never report a suspended tenant membership, because the
membership query inner-joins `tenants` and the `tenants` SELECT policy hides non-active
memberships, making the `suspended` branch unreachable. This needs an RLS migration and is
not fixed.

## 13. Database migrations and database-role privileges

Forward-only, version-ordered, checksummed migrations applied one transaction each under
`pg_advisory_lock(2024050101)`:

`0001_platform_metadata`, `0002_identity_and_tenancy`, `0003_access_catalogue`,
`0004_row_level_security`, `0005_audit_platform_visibility`,
`0006_audit_hardening_and_dead_permission`.

Schema changes were made only through new migrations; no applied migration file was edited,
because a checksum mismatch breaks the runner.

Two roles: `saas_migrator` owns the database and the `public` schema and runs migrations
only. `saas_app` is the runtime role with DML privileges only, is not a table owner, is not
superuser and is not `BYPASSRLS` — which is precisely why RLS binds it. Application
connections never run as the migrator.

Recorded constraint discovered during implementation: `insert … returning` requires the new
row to pass the SELECT policy, so identifiers are generated client-side, inserted without
RETURNING, and re-read. Refusals frequently surface as `rowCount 0` rather than an exception,
which is why assertions use row counts as well as errors.

## 14. Platform staff separation

`platform_staff_memberships` is a separate table from `tenant_memberships`, with its own
permission namespace and its own evaluation. Platform authority is never derived from
customer membership and never from a frontend claim. A user may hold both, and each is
evaluated independently. Support and operations roles are narrowly scoped and do not confer
access to customer secrets or content. Privileged staff changes require MFA policy and
produce audit events. Impersonation does not exist in Phase 4.

## 15. Audit, logging and monitoring

`audit_events` records actor and actor type, tenant and workspace when applicable, action,
target, request/correlation identifier, outcome and safe structured metadata. Audited
operations include registration and verification outcomes, login success and failure,
lockout, password reset and change, MFA enable/disable/recovery use, session creation and
revocation, tenant and workspace lifecycle, membership and invitation lifecycle, role
changes, ownership-related actions, platform staff changes and denied privileged operations.

Audit rows are append-only for the application role: migration `0006` revoked `update` and
`delete` on `audit_events`, so history is corrected by appending a new event, not rewriting.
`audit_events` has no foreign key on `tenant_id`, which is a recorded deviation.

Logs are structured and redact passwords, cookies, session secrets, authorisation headers,
access and refresh tokens, verification/reset/invitation tokens, TOTP secrets and recovery
codes. The error envelope forwards only `code`, `message` and `details`, so stack traces and
SQL detail never reach the browser, and operational error codes such as `MAIL_UNAVAILABLE`
are preserved rather than collapsed.

No alert destination is configured, which is an owner-side blocker.

## 16. Security threat-model findings and mitigations

Mitigated and tested: user enumeration (generic responses on register, login and forgot
password), brute force and credential stuffing (distributed Redis rate limits and bounded
delays rather than permanent attacker-controlled lockout), session fixation (rotation on
authentication and step-up), session theft and replay (hash-at-rest, rotation, immediate
revocation), CSRF (header guard plus origin checks), token replay and expiry for verification
and reset, MFA brute force and recovery-code reuse (rate limits and atomic single-use
consumption), cross-tenant IDOR and BOLA (scope-shaped queries plus RLS plus denial tests),
tenant and workspace identifier substitution, role escalation (typed assignable role sets),
last-owner removal (blocked), RLS context leakage across pooled connections, mass assignment
(allowlisted writable fields), SQL injection (parameterised queries throughout), and
fail-closed behaviour when a session, membership or context cannot be verified.

Writing the operations cases found a third class of gap, this one in the phase's own change:
`0004` put `FORCE ROW LEVEL SECURITY` on the tenant tables, and that quietly disabled the
documented backup, because `pg_dump` ran as the schema owner and the owner is subject to the
policies like everyone else. The recovery scripts also could not carry a realistic archive
through `spawnSync` input, and a superuser restore left the runtime grants un-issuable. All
three are fixed in `infra/scripts/` and exercised end to end by `OPS-222` (`P4-KI-36`). The
important part is what was _not_ done: the policies were left alone. A backup path that needed
`BYPASSRLS` or a relaxed policy to work would have re-opened the isolation this section is
about.

Two gaps were found by writing the security cases rather than by reading the code, and both
were closed in the product rather than in the tests:

- **Invitation mail was unmetered.** Registration, login, password reset, password change and
  MFA all had a distributed budget; invitation creation had none, so an administrator session
  — or anyone holding one — could have this tenant post invitation mail to arbitrary addresses
  without limit. `InvitationsService` now spends `RateLimiter.invitationBucket(tenantId,
actorUserId)` before it writes anything, with its own policy
  (`INVITATION_RATE_LIMIT_ATTEMPTS`, default 30 per administrator per tenant per hour) because
  the credential budget of five is not the right bound for onboarding several colleagues. The
  refusal fails closed when Redis cannot answer, and `SEC-212` proves both halves: the limit
  fires, and the refused attempt leaves no invitation row. Verified in both directions — with
  the check removed, the fourth invitation answers 201 and the row is created.
- **A secret published in the repository was accepted in production.** `AUTH_MFA_ENCRYPTION_KEY`
  was validated for shape only, so the 64-character placeholder in `.env.example` — which every
  reader of this repository has — would have started a production process. Configuration
  parsing now refuses, in production-like environments, any value that matches one of the
  placeholders published in `.env.example`, plus any key that is a single repeated character.
  Both rules are literal and objective; neither fires on a generated key. `SEC-216` asserts the
  refusals and the acceptance of a generated key, and was verified in the negative direction.
- **Nothing measured the Activepieces boundary, so nothing would have noticed it moving.** The
  APB block was the phase's largest unexecuted group and every one of its cases is a negative
  ("does not write", "does not expose", "does not provision"). They are now asserted against the
  live schema and the source tree: the SaaS database shares no table with Activepieces, the API
  opens one database from one variable, the web app reads no `AP_*` variable or API key, no code
  names an Activepieces API path, the repository vendors no Activepieces or `ee` source, and both
  services stay pinned at `0.95.0`. The scan was verified in the negative direction by adding
  `process.env.AP_BASE_URL` to a source file, which failed `APB-233` and named the file and line.
- **An audit write that failed quietly would have committed an unaudited transition.**
  `AuditService.record` deliberately has no `catch`, and `AUD-200` proves the consequence: a
  tenant rename and its audit record share one transaction, the record is refused by the INSERT
  policy, and the rename is not committed — the stored name is read back unchanged under the
  tenant's own context. Verified in the negative direction: with the failure swallowed, the test
  fails at "expected promise to reject" because the transition commits without its record.

Residual findings, all recorded rather than closed:

- `SEC-217` (dependency-scanner gate) remains unexecuted: it needs a CI pipeline and the
  repository has no git remote. `SEC-220` is now proven instead of described — a session that a
  healthy instance accepts (200 on its own tenant) is refused by an instance whose database is
  a closed port, so the refusal cannot be explained by a missing fixture.
- `/auth/me` cannot express a suspended tenant membership (section 12).
- A pending MFA seed is carried in Redis (`auth:mfa-pending:<userId>`, TTL 600 s, sealed)
  rather than only in the database.
- `auth_sessions` has no IP column; the deviation is deliberate for data minimisation but
  reduces forensic capability.
- After rotation the old cookie reports `UNAUTHENTICATED` rather than `SESSION_EXPIRED`.
- No permission caching, so permission evaluation hits the database per request.
- TOTP codes are not replay-cached within their 30-second step.
- `apps/web/lib/browser-client.ts` configures `baseUrl: ''` with no `rewrites()`,
  no `middleware.ts` and no route handler, so no proxy to the API exists (`P4-KI-33`).
- The permission-matrix and two runbooks contain encoding artefacts (`P4-KI-10`, `-11`);
  cosmetic, no gate affected.

## 17. Test catalogue results

Measured: 238 of 240 catalogue scenarios have a test that names them; 2 do not. Those two
(`RLS-187`, `RLS-188`) are **deferred by owner decision**, not passed, not skipped silently and
not replaced by a fabricated scheduler; `phase-4-carry-over-register.md` holds their dependency
and the evidence required to close them. Per-ID
status, reason, release-blocking verdict, remediation and owning module for every
non-passing scenario are in `phase-4-test-results.md`, generated from the coverage matrix.

By category:

| Category                                        | Passing | Total |
| ----------------------------------------------- | ------- | ----- |
| Registration and identity (REG)                 | 15      | 15    |
| Login and credential abuse (LOG)                | 20      | 20    |
| Session security (SES)                          | 15      | 15    |
| Email verification (VER)                        | 10      | 10    |
| Password reset and change (PWD)                 | 15      | 15    |
| MFA and recovery (MFA)                          | 15      | 15    |
| Tenant lifecycle and boundaries (TEN)           | 20      | 20    |
| Workspace lifecycle and boundaries (WSP)        | 20      | 20    |
| Invitations and memberships (INV)               | 20      | 20    |
| RBAC and authorization (RBAC)                   | 20      | 20    |
| Tenant context and RLS (RLS)                    | 18      | 20    |
| Audit and platform staff separation (AUD)       | 10      | 10    |
| Application and API security (SEC)              | 20      | 20    |
| Resilience, concurrency, migration (OPS)        | 10      | 10    |
| Activepieces boundary and licensing guard (APB) | 10      | 10    |

The migration and recovery group was executed this round rather than described: `OPS-221`
applies the whole set to a clean disposable database and asserts the RLS posture it creates,
`OPS-222` takes a real backup, restores it into a throwaway database, compares it with the live
one and drops it, `OPS-223` kills a migration mid-run and proves the applied set is a prefix and
a plain re-run completes it, and `OPS-224` tampers with a recorded checksum, watches the status
command refuse it, and clears it with the documented remedy. Executing them found two defects in
the documented recovery scripts — forced RLS hid the dump from its own owner, and both scripts
piped the archive through `spawnSync` input — which are fixed as `P4-KI-36`.

The remaining gaps:

The privileged-role and dependency questions, previously written off as unreachable, are now
measured rather than argued:

- **`RLS-183`/`RLS-184`** connect as the real table owner and as the bootstrap superuser — with
  the credentials read from the ignored local configuration, exactly as §13.1 permits, and never
  written down. The owner is filtered by the policies (`FORCE` applies to owners), a superuser
  sees every tenant's rows with no context at all, and the runtime role is neither superuser nor
  `BYPASSRLS` and owns no public table. That contrast is the reason the deployment rule exists,
  and it is now evidence instead of prose.
- **`SEC-217`** is a real gate (`scripts/security/dependency-audit.mjs`) over the installed graph:
  588 direct, dev and optional dependencies, no advisories, and a positive control that feeds it a
  synthetic high-severity finding and watches it fail and name the advisory. An acceptance must
  carry a justification and a review date in `docs/phase-4/accepted-advisories.json`, which is
  empty because nothing is currently accepted.
- **`OPS-230`** is executed: `infra/scripts/verify-api-image.mjs` builds the documented image,
  proves it bakes in no credential and no `.env`, starts it against the compose stack and polls
  readiness to 200. The default BuildKit instance on this host cannot commit the pnpm layer; a
  dedicated `docker-container` builder can, which is a host fact, not a product change.
- **RLS-187, 188.** Background-job tenant context. Phase 4 has no background job at all — a grep
  for schedulers, interval loops and queue processors across `apps/api/src` matches nothing — so
  there is no trusted job record to establish context from and no untrusted payload to reject.
  The only worker pool in the system belongs to the Phase 2/3 Activepieces deployment, which
  never writes SaaS tenant tables (APB-231 measures that). Release blocking only in the sense
  that the case cannot pass until a later phase introduces jobs; when it does, the rule is
  already written down: context comes from the persisted job record, never from the payload.
  Owner: the phase that introduces background work.
- **OPS-228 — now executed.** Previously recorded as satisfied by `INV-146`, which was the wrong
  call: INV-146 races two requests through _one_ session, which a per-session lock could
  serialise on its own. `OPS-228` in `invitations-lifecycle.test.ts` now races the same token
  from **two independent sessions of one user**, then replays it from a third session after
  success, and asserts exactly one active membership plus the owner. The loser is refused with
  `410 Gone` — a consumed invitation, not a duplicate and not a 500.

Corrected test assumptions, preserved as the brief requires:

- `TEN-093` originally asserted no tenant was committed on workspace-creation failure without
  proving the request ever reached the workspace insert, so it would have passed against a 404. It was rewritten around an exclusive lock and a statement timeout and now proves the
  transaction aborted at the intended step.
- The Phase 4 route tree returned 404 in production while 241 tests passed, because the
  feature modules were reachable only via the test-only `extraModules` seam. Fixed at
  `56e370d` and guarded by `module-wiring.test.ts`, verified both ways (2 failed with the fix
  reverted, 2 passed with it).

- `RLS-175` was reported as uncovered while its assertions already existed: the DELETE
  isolation cases were folded into a single test titled `P4-RLS-174/175`, so the ID never
  appeared on its own. The case was split in two and the DELETE test strengthened to re-read
  the row under its own tenant afterwards, because `rowCount 0` only proves the statement
  matched nothing at the time it ran. RLS-183/184 remain genuinely uncovered in part — the
  prohibition is asserted by RLS-185, but what the owner and bypass roles actually do to the
  policies is not demonstrated.

- The first version of `SEC-220` sent unauthenticated requests to an instance with no database
  and asserted that none of them succeeded. It passed, and it would have passed against a
  product that fails open: without a session those endpoints are refused whether or not the
  store is up, so the outage was not what the test was measuring. It was rewritten around a
  real session — created on a healthy instance, shown to work there (200), then presented to the
  broken instance and refused. The same trap was avoided in `OPS-226`, where the first version
  assumed the outage would appear as a refusal at request time; the probe showed the API
  refuses to _start_ without Redis, so the case now asserts the startup refusal and the
  dead-store contract separately.
- The first `APB` draft compared normalised paths with `path.relative`, which yields
  backslashes on Windows, and matched the handover wording with a regex that the report's own
  Markdown emphasis defeated. Both were test bugs; both were fixed by normalising the value
  being compared rather than loosening the assertion.

These were false-positive test assumptions, not product failures, and are recorded as such.

## 18. Performance and load test results

**Measured.** `apps/api/test/integration/load-baseline.test.ts` drives 100 users across 10
tenants (3 workspaces each) over real HTTP against the real application, database (runtime
role, RLS enforced) and Redis, with a bounded 16-way concurrency, and writes
`artifacts/phase4-load-baseline.json`. It replaces the earlier "not measured" statement in
this section.

Reproduce with:

```
cd apps/api
pnpm --silent vitest run --config vitest.integration.config.ts test/integration/load-baseline.test.ts
```

Environment: Node v24.22.0 on Windows 11 (win32), single developer host; PostgreSQL
18.7-alpine3.25 container, Redis 8.12.2 container, API in-process via `supertest` (no
reverse proxy, no TLS), one API instance, `NODE_ENV=test`.

| Operation                                        | n   | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
| ------------------------------------------------ | --- | -------- | -------- | -------- | -------- |
| register (serial)                                | 100 | 85       | 98       | 222      | 222      |
| email verification confirm                       | 100 | 56       | 88       | 108      | 108      |
| login (concurrent, real credential verification) | 100 | 273      | 378      | 443      | 443      |
| session validation (`GET /auth/me`)              | 100 | 106      | 130      | 145      | 145      |
| tenant list (`GET /tenants`)                     | 100 | 95       | 116      | 127      | 127      |
| workspace list (as tenant owner)                 | 100 | 133      | 202      | 230      | 230      |
| member list, `limit=25` (as tenant owner)        | 100 | 157      | 315      | 342      | 342      |
| cross-tenant workspace list attempt              | 100 | 88       | 123      | 127      | 127      |

- **Errors: 0.** Every request reached its expected outcome; the 100 cross-tenant attempts
  were each refused with `MEMBERSHIP_REQUIRED` (403) and no refusal body contained the other
  tenant's workspace metadata. The test fails if any of those conditions breaks.
- **Connection pool:** 10 runtime-role connections open at the end of the run
  (`pg_stat_activity`, `usename = current_user`), i.e. the pool was reused across tenants and
  users rather than growing per simulated user.
- **What dominates:** login is the only operation whose p50 exceeds 100 ms, and it is
  dominated by Argon2id verification — the cost that makes credential stuffing expensive.
  Reads that carry a session, a tenant resolution and an RLS-scoped query land between 95 and
  160 ms at p50.

This is a baseline verification target, not a capacity claim: no reverse proxy, TLS
termination, multiple API instances, PgBouncer, or external load generator was in the path.
The assertions bound only what a load test can honestly enforce on a developer host — zero
errors and a p95 ceiling of 2 s per operation — so the numbers above are evidence, and the
pass/fail result is an absence of failure rather than a performance grade.

What remains unquantified: mixed write traffic (membership updates, ownership transfer) was
not part of this run; §15's "mixed read/write membership operations" is exercised for
correctness by the tenancy, ownership-transfer and invitation suites rather than timed here.
Permission evaluation is uncached, so it adds one database round trip per authorised request
— visible in the read latencies above and the most likely first bottleneck under real load.

## 19. Known limitations, open decisions and risks

Release blocking:

1. 2 catalogue scenarios deferred (Gate G): RLS-187 and RLS-188, **deferred by owner decision
   in Round 45**, tracked in `phase-4-carry-over-register.md`. Neither can be closed by a code
   change in this phase: they describe a background-job path Phase 4 does not contain
   (`grep -E "@Cron|setInterval|SchedulerRegistry|BullMQ|@Processor|worker" apps/api/src`
   matches nothing), and the owner's instruction is explicit — do not invent a scheduler to
   satisfy two test ids. The rule they encode is recorded for the phase that does: context comes
   from the persisted job record, never from an untrusted payload. `OPS-228` was previously in
   this list and is now executed (two sessions of one user racing one invitation token).
2. The documented recovery scripts were wrong until this round (`P4-KI-36`). The backup dumped as
   the schema owner, which forced RLS hides tenant rows from, and both scripts piped the archive
   through `spawnSync` input, which fails at a realistic size. Both are fixed and `OPS-222`
   exercises the whole sequence; any older backup recorded with the previous script should be
   re-verified before it is trusted.

Owner-side blockers — none of which may be worked around by fabrication:

- No git remote, so no CI pipeline and no dependency-scanner release gate (`SEC-217`).
- No mail provider credentials. The API returns `MAIL_UNAVAILABLE` rather than pretending to
  send; verification and invitation mail cannot be exercised end to end until credentials
  exist.
- No staging domain, DNS or TLS, so the production cookie and origin configuration cannot be
  verified against a real deployment.
- No alert destination, so metrics and alerts are defined but unshipped.

Activepieces constraints carried forward from Phase 2, unresolved:

- The free plan rejects a second team project with 402 `FEATURE_DISABLED`.
- Cross-project API keys require a Platform/Enterprise capability that is unverified.
- No vendor confirmation exists that enterprise (`ee`) code may be shipped in a commercial
  distribution.
- Code steps intentionally have no network, filesystem or environment access; this
  containment must not be relaxed.

Other recorded deviations: pending MFA seed in Redis; no IP column on `auth_sessions`; no
permission caching; no TOTP replay cache; `audit_events` has no FK on `tenant_id`;
WebAuthn/passkeys and impersonation deliberately absent; corrupt documentation artefacts;
no API proxy in the web client.

## 20. Handover instructions

Phase 4 is **NOT COMPLETE** and must not be treated as a released identity foundation for
customer traffic. Phase 5 has **not been started**: no Activepieces adapter, no
customer-facing embedded editor, no project provisioning, no workflow lifecycle integration.

To continue:

1. Read `docs/phase-4/phase-4-completion-report.md` (this file),
   `phase-4-test-results.md` and `phase-4-known-issues.md` first.
2. Bring up the stack and confirm the baseline still holds before changing anything:
   `cd apps/api && pnpm --silent vitest run --config vitest.integration.config.ts` should
   report `Tests 315 passed (315)` over 29 files, and the unit config 333 over 23 files. Two of
   those files need more than the compose stack: `container-rebuild.test.ts` builds and boots the
   documented image (minutes on a cold layer cache), and `dependency-audit.test.ts` needs registry
   access. The
   Activepieces regression suite is `pnpm --silent vitest run --config
tests/vitest.activepieces.config.ts` from the repository root: 174 over 14 files, about 20
   minutes, and it needs the `activepieces` compose project healthy.
3. Gate C is closed: INV-149 now runs against a second application instance with
   `MAIL_DRIVER=disabled` (`test/integration/mail-outage.test.ts`). The one fixture step that
   test needs — activating an account that registration left unverified — is an explicit SQL
   statement in the file, because the product path to verification is the mail that cannot be
   sent. Reuse `createAuthHarness({ MAIL_DRIVER: 'disabled' })` for any further outage work.
4. The RLS surface is closed for everything that can run without a privileged credential
   (RLS-187/188 have no Phase 4 subject: no background job exists). `RLS-183`/`184` are executed
   against the real privileged roles. The migration and recovery matrix is closed:
   `OPS-221`…`224` and `OPS-230` have executed evidence. Two disposable-database suites own that
   ground: `test/integration/migration-lifecycle.test.ts` and
   `test/integration/deployment-config.test.ts`. They create and drop their own databases, so
   run them without a shared-database assumption.
5. Gate the build on `node scripts/security/dependency-audit.mjs` (exit code is the gate) and
   smoke-test a rebuilt image with `node infra/scripts/verify-api-image.mjs`, which builds,
   starts, polls readiness and cleans up. The CI wiring for both is still blocked by the missing
   git remote; the commands are not.
6. Re-run all suites, regenerate the coverage and results documents with
   `node scripts/report/phase4-test-coverage.mjs` and
   `node scripts/report/phase4-test-results.mjs`, and only then reassess the gates. The load
   baseline is a separate measurement and is re-run on its own:
   `cd apps/api && pnpm --silent vitest run --config vitest.integration.config.ts
test/integration/load-baseline.test.ts` (about 42 s, 100 users / 10 tenants, writes
   `artifacts/phase4-load-baseline.json`).

Do not declare Phase 4 complete until every gate in the brief has objective evidence. A
green suite proves the scenarios it contains, not that the required scenarios are among them
— which is exactly the failure this phase found and fixed once already.
