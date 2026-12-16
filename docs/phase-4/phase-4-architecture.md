# Phase 4 — Architecture as built

- **Phase:** 4
- **Scope:** identity, tenancy, sessions, authorization, row-level security, audit
- **Status:** describes the code in this checkout, read on the date of writing. Where a
  behaviour named in `phase-4-implementation-plan.md` has no implementation yet, it is listed
  in §13 rather than described as if it existed.
- **Migrations covered:** `0002` – `0006`. `0006_audit_hardening_and_dead_permission.sql` landed
  during the writing of this document and is reflected in §6.1 and §8.
- **Related:** ADR-011 … ADR-015, `phase-4-database-model.md`, `phase-4-permission-matrix.md`,
  `phase-4-api-contract.md`, `phase-4-security-runbook.md`, `phase-4-known-issues.md`

Every claim below is traceable to a file read while writing this document; paths are cited
inline. Nothing here is inferred from `package.json` alone.

---

## 1. System context and trust boundaries

```text
browser ──HTTP(S)──▶ SaaS API (NestJS on Express)
                       │
                       ├──▶ PostgreSQL as saas_app  (RLS ENABLE + FORCE on 7 tables)
                       ├──▶ Redis as cache client  (rate-limit windows, pending MFA seeds)
                       ├──▶ SMTP or capture sink   (EmailSender port; may be `disabled`)
                       └──✗ never ─▶ Activepieces PostgreSQL / admin API

operator ──out-of-band, migration role──▶ schema, permission catalogue, platform staff rows
```

What crosses each boundary and the rule applied:

| Boundary              | Trust rule                                                                                                                                             | Where enforced                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Browser → API         | Cookies, headers, path/query parameters and JSON bodies are untrusted. `x-tenant-id`, `x-workspace-id` and route ids are _selectors_, never authority. | `apps/api/src/authorization/selectors.ts`, `apps/api/src/authorization/authorization.service.ts`                                         |
| Browser → API (write) | State-changing requests need an allowlisted `Origin` _and_, when a session exists, a double-submit token bound to the session row.                     | `apps/api/src/auth/csrf.ts`                                                                                                              |
| API → PostgreSQL      | Connection is the non-owner, `NOBYPASSRLS`, no-`CREATE` runtime role; tenant context is transaction-local and written in one module.                   | `apps/api/src/database/transaction.ts`, `infra/docker/postgres/init/01-init-roles.sh`, `apps/api/migrations/0004_row_level_security.sql` |
| API → Redis           | Unavailable store ⇒ refuse the attempt, never unlimited.                                                                                               | `apps/api/src/auth/rate-limit.service.ts`                                                                                                |
| API → mail            | No delivery is ever claimed that did not happen; `unavailable` and `failed` are distinct outcomes.                                                     | `apps/api/src/mail/mail.service.ts`                                                                                                      |
| API → Activepieces    | Does not exist in Phase 4; the binding table can only hold `unassigned`/`not_provisioned` with a null external reference.                              | `apps/api/migrations/0002_identity_and_tenancy.sql` (`automation_bindings_no_ref_until_provisioned`)                                     |
| Operator → PostgreSQL | DDL, catalogue seeds and staff grants happen only through the migration role; the application role cannot perform those writes.                        | `apps/api/migrations/0004_row_level_security.sql` (revoke block), `phase-4-migration-runbook.md` §8                                      |

---

## 2. Module inventory

`apps/api/src/app.module.ts` imports, in order: `PlatformConfigModule`, `LoggingModule`,
`ObservabilityModule`, `DatabaseModule`, `AuditModule`, `MailModule`, `CacheModule`,
`StorageModule`, `AuthModule`, `AuthorizationModule`, `HealthModule`.

| Module                                                          | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                | Inbound contract                                                                             | Outbound contract                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/config/config.module.ts` (`PlatformConfigModule`) | Validated `AppConfig` under the `APP_CONFIG` token; every other module injects it by that token.                                                                                                                                                                                                                                                                                                              | `EnvSource` from the process environment                                                     | `AppConfig` (§12)                                                                                                            |
| `apps/api/src/common/logging/logging.module.ts`                 | Root pino `Logger` under the `ROOT_LOGGER` token; request-scoped correlation id via `runWithRequestContext`.                                                                                                                                                                                                                                                                                                  | `createLogger`                                                                               | child loggers, `getRequestId()`                                                                                              |
| `apps/api/src/database/database.module.ts`                      | `pg` `Pool` with validated connection settings.                                                                                                                                                                                                                                                                                                                                                               | `DATABASE_URL` etc.                                                                          | `DatabaseService.connect()` handing out `PoolClient`                                                                         |
| `apps/api/src/database/transaction.ts`                          | The only writer of `app.user_id` / `app.tenant_id`; verifies the context landed before running work.                                                                                                                                                                                                                                                                                                          | `PoolClient`, `RequestScope`, work function                                                  | `Transaction` (`query`, `scope`)                                                                                             |
| `apps/api/src/audit/audit.module.ts` / `audit.service.ts`       | Append-only security record; metadata allow-list; in-transaction and detached writes.                                                                                                                                                                                                                                                                                                                         | `AuditEvent`                                                                                 | row id, or a swallowed failure on the detached path                                                                          |
| `apps/api/src/auth/auth.module.ts`                              | Registers `AuthController` and the seven auth providers; exports them for later modules.                                                                                                                                                                                                                                                                                                                      | HTTP requests                                                                                | exports `SessionService`, `AuthService`, `AuthGuard`, `CsrfGuard`, `PasswordService`, `MfaSecretService`, `RateLimitService` |
| `apps/api/src/auth/*`                                           | Registration, verification, login, logout, session lifecycle, password reset/change, TOTP MFA, rate limiting, cookie serialisation, CSRF.                                                                                                                                                                                                                                                                     | shared zod request schemas from `@saas/contracts`                                            | HTTP 200/202/204 responses, `Set-Cookie`, JSON error envelopes                                                               |
| `apps/api/src/authorization/authorization.module.ts`            | Registers `AuthorizationService`, `TenantGuard`, `PermissionGuard`; exports `AUTHORIZATION_GUARDS = [TenantGuard, PermissionGuard]`. **Registers no controllers.**                                                                                                                                                                                                                                            | `request.auth` written by `AuthGuard`                                                        | `request.tenantContext` / `workspaceContext` / `platformContext`, or a typed refusal                                         |
| `apps/api/src/authorization/permissions.ts`                     | Typed mirror of the seeded catalogue (`0003_access_catalogue.sql`); the source of the `Permission` union and the `platform.*` / non-`platform.*` split.                                                                                                                                                                                                                                                       | — (pure data)                                                                                | `Permission`, `RoleId`, `ROLE_PERMISSIONS`, `PERMISSION_SCOPE`                                                               |
| `apps/api/src/authorization/contexts.ts`                        | Immutable context value objects and the pure decision function `evaluatePermission`.                                                                                                                                                                                                                                                                                                                          | role id + permission set                                                                     | `PermissionVerdict`                                                                                                          |
| `apps/api/src/authorization/authorization.service.ts`           | Resolves tenant, workspace and platform contexts from the database per request; records every denial.                                                                                                                                                                                                                                                                                                         | `userId`, optional tenant/workspace id                                                       | `TenantContext` / `WorkspaceContext` / `PlatformContext`, or `HttpException`                                                 |
| `apps/api/src/cache/cache.module.ts` / `cache.service.ts`       | `ioredis` client with `REDIS_KEY_PREFIX`; `ready()` / `getClient()`.                                                                                                                                                                                                                                                                                                                                          | `REDIS_URL`, prefix                                                                          | raw client operations                                                                                                        |
| `apps/api/src/tenancy/*`                                        | Tenant lifecycle service layer: `TenantService` (create with bootstrap, list/read/update, suspend/reactivate, member role and status), pure lifecycle predicates, slug allocation, the automation-binding refusal guard, and `runScoped` / `assertRowWritten` / `isUniqueViolation`. **Not registered in any module and no controller** — nothing outside `apps/api/src/tenancy/` references `TenantService`. | `TenantContext` from the authorization layer, validated request types from `@saas/contracts` | `TenantSummary` / `TenantMembersResponse`, audit rows, the typed refusals in `tenancy.errors.ts`                             |
| `apps/api/src/mail/mail.module.ts` / `mail.service.ts`          | The `EmailSender` port: verification, password-reset and invitation templates over `disabled` / `capture` / `smtp` drivers.                                                                                                                                                                                                                                                                                   | rendered content                                                                             | `MailOutcome`                                                                                                                |
| `apps/api/src/health/*`, `storage/*`, `observability/*`         | Phase 1 surface; unchanged by Phase 4 apart from being joined by the modules above.                                                                                                                                                                                                                                                                                                                           | —                                                                                            | —                                                                                                                            |

The authorization layer is wired into the root module but exposes no routes: no controller in
the tree consumes `AUTHORIZATION_GUARDS`, so in this build every permission check is reachable
only from tests. The tenancy services are one step further back: they are not in the module graph
at all. Both facts are restated in §13 and tracked in `phase-4-known-issues.md`.

---

## 3. Request lifecycle, HTTP to database

Registration order in `apps/api/src/bootstrap.ts` (`createApplication`) is the middleware
order; Nest then routes, runs guards in the order they are declared on the handler, then pipes,
handler and service.

```mermaid
flowchart TD
  A[client request] --> B[requestIdMiddleware<br/>x-request-id resolved or replaced]
  B --> C[request logging middleware]
  C --> D[security headers middleware]
  D --> E[express.json<br/>bodyLimit from config]
  E --> F[body-parser error handler]
  F --> G[CORS allowlist<br/>credentialed]
  G --> H[global prefix api/v1]
  H --> I[Nest route match<br/>for /api/v1/auth/*]
  I --> J{guards, declared order}
  J --> J1[AuthGuard<br/>session cookie → request.auth]
  J1 --> J2[CsrfGuard<br/>Origin, then token vs session hash]
  J2 --> K[ZodValidationPipe<br/>strict request schema]
  K --> L[controller handler]
  L --> M[service<br/>AuthService / SessionService / AuditService]
  M --> N[withTransaction client, scope]
  N --> N1[set_config app.user_id + app.tenant_id, is_local]
  N1 --> N2[read back both settings, compare, else abort]
  N2 --> O[(SQL under FORCE RLS)]
  O --> P[commit]
  P --> Q[response body + Set-Cookie via cookies.ts]
  J -.refusal.-> R[AllExceptionsFilter]
  K -.refusal.-> R
  M -.refusal.-> R
  O -.error.-> N3[rollback] --> R
  R --> S[error envelope<br/>code, message, requestId, details]
```

Notes that the diagram compresses:

- **Correlation id first.** `apps/api/src/common/middleware/request-id.middleware.ts` accepts an
  inbound `x-request-id` only when it matches `REQUEST_ID_PATTERN`
  (`packages/contracts/src/index.ts`), otherwise generates a UUID, and always echoes the id it
  used.
- **Trust proxy.** `expressInstance.set('trust proxy', 1)` is applied only when
  `config.http.trustProxy` is true (`apps/api/src/bootstrap.ts`), so `request.ip` — the only
  input to rate-limit bucketing — is as trustworthy as that flag.
- **Guards are per-route, not global.** The auth controller declares them explicitly, e.g.
  `@UseGuards(AuthGuard, CsrfGuard)` on `logout`, `@UseGuards(AuthGuard)` on `me`
  (`apps/api/src/auth/auth.controller.ts`). Order matters and is documented in
  `apps/api/src/auth/auth.guard.ts`: reversing the pair makes every state-changing request fail
  as `session_mismatch`.
- **No request-scoped DI for tenant context.** `DatabaseService.connect()` +
  `withTransaction(client, scope, work)` is opened by the service that needs it
  (`apps/api/src/auth/auth.service.ts` `runScoped`, `apps/api/src/auth/session.service.ts`
  `DatabaseSessionRunner`, `apps/api/src/authorization/authorization.service.ts` `inScope`),
  and the client is released in a `finally`. There is no ambient connection.
- **Global exception boundary.** `AllExceptionsFilter` (`apps/api/src/common/filters/`) builds
  the single envelope and echoes the correlation id; `mapExceptionToError`
  (`apps/api/src/common/filters/exception-mapper.ts`) is what decides the public `code`.

---

## 4. Session and cookie design

One mechanism, no second token system (ADR-011 §7).

| Aspect                          | As built                                                                                                                                      | Source                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Credential                      | 256-bit random base64url secret in a cookie; the database stores only its SHA-256 in `auth_sessions.token_hash`                               | `apps/api/src/auth/secret.ts`, `apps/api/src/auth/session.service.ts`      |
| Second stored hash              | `csrf_secret_hash`, SHA-256 of a second secret minted with the session                                                                        | `apps/api/migrations/0002_identity_and_tenancy.sql`, `session.service.ts`  |
| Session cookie                  | `AUTH_SESSION_COOKIE_NAME`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, `Max-Age` = absolute lifetime in seconds                       | `apps/api/src/auth/cookies.ts`                                             |
| CSRF cookie                     | `AUTH_CSRF_COOKIE_NAME`, same attributes except `HttpOnly: false` (the client must echo it)                                                   | `apps/api/src/auth/cookies.ts`                                             |
| Clearing                        | `Max-Age=0` with the same attributes, `HttpOnly` mirrored per cookie                                                                          | `serializeClearedCookie`                                                   |
| Duplicate name in header        | Rejected outright — two `name=` segments in `Cookie` yield `null`, never "pick one"                                                           | `readCookieSecret`                                                         |
| Levels                          | `auth_level` is `primary` (one factor) or `mfa` (fully authenticated); `AuthGuard` defaults to requiring `mfa`                                | `apps/api/src/auth/auth.guard.ts`                                          |
| Expiry bounds                   | `idle_expires_at` slides on use, clamped by `least(..., absolute_expires_at)` in SQL **and** in JS; `absolute_expires_at` fixed at creation   | `session.service.ts` `RENEW_SQL`, `planSessionCreation`                    |
| Refusal order                   | `revoked` → `user_not_active` → unknown level → `expired_absolute` → `expired_idle`                                                           | `evaluateSession`                                                          |
| Renewal is trusted by row count | A renewal matching no row is refused as `revoked`, so a logout racing a request wins                                                          | `validateIn`                                                               |
| Rotation                        | One guarded `UPDATE` whose `where` may include the old hash and which moves `auth_level` in the same statement                                | `ROTATE_SQL`, `rotateIn`                                                   |
| Rotation sites                  | MFA challenge satisfied, password change (caller's own session)                                                                               | `apps/api/src/auth/auth.service.ts` `verifyMfaChallenge`, `changePassword` |
| Login fixation                  | Any session the login request presented (and which belongs to that account) is revoked as `superseded_by_login`; login always mints a new row | `revokeSupersededSession`                                                  |
| Pre-MFA challenge session       | Real row at `auth_level='primary'` with `MFA_CHALLENGE_IDLE_MINUTES = 10`, which can only shorten the configured idle window                  | `planSessionCreation`, `MFA_CHALLENGE_IDLE_MINUTES`                        |
| Listing                         | Metadata only (`id`, `created_at`, `last_seen_at`, `client_label`), `limit 200`, no hash selected                                             | `LIST_SQL`, `listForUser`                                                  |
| Client label                    | Derived from `User-Agent` (`<browser> on <platform>`), header bounded to 512 bytes                                                            | `describeClient`, `readUserAgent`                                          |

Consequence an operator must know: after a rotation the presented secret matches no row at
all, so a client still sending it is refused as `unknown` → `UNAUTHENTICATED`, not as
`revoked` → `SESSION_EXPIRED`. Both are 401 and the client drops the cookie either way
(`apps/api/src/auth/session.service.ts`, `rotate` doc comment).

---

## 5. MFA design

TOTP only. `otplib` functional API (`generateSecret`, `generateURI`, `verifySync`), 6 digits,
30-second step, `epochTolerance: 30` seconds, inputs must match `^\d{6}$` before verification
(`apps/api/src/auth/auth.service.ts`). Verification never throws: a malformed token or a seed
that cannot be opened is a refusal, not a 500 (`verifyTotp`, `openSealed`).

| Stage             | Behaviour                                                                                                                                                                                                                                                     | Source                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Begin enrolment   | Generates a seed, seals it with AES-256-GCM, parks the sealed record in Redis under `auth:mfa-pending:<userId>` with a 600 s TTL, returns `otpauthUri` + `manualEntryKey` once, `recoveryCodes: []`. MFA stays **disabled**. Refused if already enrolled.     | `beginMfaEnrollment`                                                                       |
| Confirm enrolment | Requires a valid code from the parked seed, then in one transaction writes `user_security` (enabled + sealed columns), consumes any previous recovery codes and inserts 10 new hashed codes; drops the pending seed afterwards; resets the rate-limit bucket. | `confirmMfaEnrollment`                                                                     |
| Challenge         | `login` with MFA on returns `mfa_required` and a `primary` session. `POST /auth/mfa/verify` accepts a TOTP code **or** a single-use recovery code, then rotates the session to `auth_level='mfa'`.                                                            | `login`, `verifyMfaChallenge`                                                              |
| Recovery code use | `update mfa_recovery_codes set consumed_at = … where code_hash = $1 and user_id = $3 and consumed_at is null`, row count is the verdict — two concurrent uses cannot both win.                                                                                | `verifyMfaChallenge`                                                                       |
| Step-up           | Password **or** current TOTP code. Recovery codes are deliberately not accepted for step-up, so a failed step-up cannot silently spend the account's recovery options.                                                                                        | `requireStepUp`                                                                            |
| Disable           | Requires step-up; clears `mfa_enabled`, `mfa_confirmed_at` and all four seed columns in one statement (the table's consistency constraint forbids a partial clear) and consumes live recovery codes.                                                          | `disableMfa`                                                                               |
| Regenerate codes  | Requires step-up; consumes the old set, mints 10 new, hashes only.                                                                                                                                                                                            | `regenerateRecoveryCodes`                                                                  |
| Privileged routes | `@RequireAuthLevel('mfa')` is declared explicitly on the step-up routes; `PermissionGuard` separately refuses a `platform.*` permission when `authLevel !== 'mfa'`.                                                                                           | `apps/api/src/auth/auth.guard.ts`, `apps/api/src/authorization/guards/permission.guard.ts` |

Seed sealing (`apps/api/src/auth/mfa-secret.service.ts`): AES-256-GCM, fresh 12-byte nonce per
seal, associated data `mfa-totp-seed|<keyId>`, and `open()` throws when the record is
incomplete or when `keyId !== configured keyId`. Exactly one key id can be configured at a
time; there is no dual-key reader and no re-seal job in the code, which is the constraint the
security runbook works around.

Recovery code format: 12 characters from a 32-character unambiguous alphabet, formatted
`xxxx-xxxx-xxxx`, normalised (lower-case, non-alphanumerics stripped) before hashing
(`generateRecoveryCode`, `normaliseRecoveryCode` in `apps/api/src/auth/secret.ts`).

---

## 6. Authorization model

### 6.1 Catalogue, roles and scopes

- 28 permissions across four evaluation scopes — `tenant`, `workspace`, `account`,
  `platform` — and 10 roles across three grantable scopes (`tenant`, `workspace`,
  `platform`). The runtime source of truth is `apps/api/migrations/0003_access_catalogue.sql`;
  `apps/api/src/authorization/permissions.ts` is a typed mirror, and a test compares the two
  in both directions.
- Migration `0006` corrected one catalogue defect: `workspace.delete_request` was seeded in
  `0003` but granted to no role, so it could never be satisfied. It is now granted to
  `tenant_owner`, `tenant_admin` and `workspace_admin`, and the mirror plus the drift test were
  updated with it.
- Roles are bundles of permissions. **No service checks a role name** — the only place a role
  id is read is context construction and catalogue loading.
- `tenant.workspaces.admin_all` is the single documented tenant-level permission that confers
  workspace authority without a workspace membership; the expansion happens once, in
  `createWorkspaceContext` (`apps/api/src/authorization/contexts.ts`).
- `platform.*` is a separate namespace with a separate resolver reading a separate table. A
  tenant context can never satisfy a `platform.*` key and a platform context can never satisfy
  a `tenant.*` key: both are `scope_mismatch`
  (`evaluatePermission`, `resolvePlatformStaff`).

### 6.2 Evaluation order

`evaluatePermission(context, permission)` in `apps/api/src/authorization/contexts.ts` applies,
in order:

1. **Unknown key ⇒ deny** (`unknown_permission`). Deny-by-default means "no" for questions the
   catalogue cannot answer.
2. **Unfaithful context ⇒ deny** (`catalogue_unavailable`). `isContextFaithful` re-derives the
   maximum grants the context's own role could hold — including the
   `tenant.workspaces.admin_all` expansion — and refuses a permission set that does not
   reconcile. A context minted from a token, a stale cache entry or a hand-built stub therefore
   denies rather than allows.
3. `platform.*` ⇒ answered only by a platform context.
4. `tenant.*` ⇒ answered by the tenant role's grants; a platform context is refused.
5. `workspace.*` ⇒ answered by the tenant role's grants first, then the workspace authority;
   a tenant context without a workspace authority yields `workspace_context_required`.
6. `account.*` ⇒ answered by whichever context is present.

The default branch of the scope switch denies, so a scope added without a rule fails closed.

### 6.3 Fail-closed points

| Situation                                                    | Outcome                                                                              | Source                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Role id not in the catalogue                                 | `CatalogueUnavailableError('unknown_role')` → 503                                    | `loadRolePermissions`                             |
| Stored role scope contradicts the table it was read from     | `CatalogueUnavailableError('role_scope_mismatch')` → 503                             | `loadRolePermissions`, `resolvePlatformStaff`     |
| Catalogue contains a permission key this build does not know | `CatalogueUnavailableError('unknown_permission_key')` → 503                          | `loadRolePermissions`                             |
| Membership/workspace store unreadable                        | 503 (`AuthorizationUnavailableError`)                                                | `resolveTenantContext`, `resolveWorkspaceContext` |
| Tenant row not visible though the membership is active       | `MembershipRequiredError('tenant_unverifiable')`                                     | `buildTenantContext`                              |
| Tenant status not `active`                                   | `AuthorizationDeniedError('tenant_not_active')`                                      | `buildTenantContext`                              |
| No membership and no requested tenant                        | `MembershipRequiredError('no_membership')`                                           | `selectMembership`                                |
| Two active memberships and no selector                       | `MembershipRequiredError('ambiguous_tenant_selection')` — there is no default tenant | `selectMembership`                                |

### 6.4 Deliberate absence of caching

Permission sets are re-read from the database on every request
(`apps/api/src/authorization/authorization.service.ts`, "Staleness" section). There is no cache
and therefore no invalidation problem: a revoked membership or a changed role is denied on the
next request from an existing session. The cost is one indexed read per request.

---

## 7. Tenancy model and tenant-context resolution

```mermaid
flowchart LR
  U[users<br/>global identity] --> TM[tenant_memberships<br/>role_id, status]
  T[tenants<br/>FORCE RLS] --> TM
  T --> W[workspaces<br/>FORCE RLS<br/>unique id+tenant_id]
  W --> WM[workspace_memberships<br/>FORCE RLS<br/>FK workspace_id+tenant_id]
  U --> WM
  T --> I[invitations<br/>FORCE RLS]
  T --> AE[audit_events<br/>FORCE RLS, append-only]
  W --> AB[automation_environment_bindings<br/>FORCE RLS, unassigned only]
  U --> PSM[platform_staff_memberships<br/>global, app writes revoked]
  T -. never .-> PSM
```

The two constraints that carry the model are in
`apps/api/migrations/0002_identity_and_tenancy.sql`: `workspaces_id_tenant_unique
unique (id, tenant_id)` and the composite foreign key
`workspace_memberships_workspace_in_tenant foreign key (workspace_id, tenant_id)`. A workspace
membership whose tenant disagrees with its workspace is unrepresentable, so a substituted
`workspace_id` cannot resolve to another customer's row.

Resolution steps as implemented, in `apps/api/src/authorization/guards/tenant.guard.ts` and
`apps/api/src/authorization/authorization.service.ts`:

1. **Is this route tenant-scoped at all?** True when the handler carries `@TenantScoped()` or
   requires a `tenant.*` / `workspace.*` permission; otherwise the guard passes and no tenant
   is resolved.
2. **Read selectors.** `readSelector` (`apps/api/src/authorization/selectors.ts`) collects
   `x-tenant-id` and `:tenantId`. Two different values ⇒ `conflicting_tenant_selector`
   (403), never a precedence rule. Values are trimmed and lower-cased.
3. **Reject a malformed selector.** A tenant id that is not a UUID is refused before any
   statement runs (`MembershipRequiredError('invalid_tenant_id')`).
4. **Read the caller's own memberships** inside a transaction scoped to
   `{ userId, tenantId: null }`, so RLS exposes only rows the user may see for itself.
5. **Select exactly one** membership: with a requested tenant an active membership in that
   tenant is mandatory (`no_membership` / `membership_removed` / `membership_suspended`);
   without one, exactly one active membership is required.
6. **Verify the tenant row.** A `null` tenant status is a contradiction and refused; a status
   other than `active` is `tenant_not_active`.
7. **Verify role namespace and load grants** from `roles` + `role_permissions`.
8. **Workspace, when the route names one.** `resolveWorkspaceContext` reads the workspace and
   this caller's membership in one statement constrained by `tenant_id`; an unknown or
   other-tenant workspace is the same 404 (`WorkspaceNotFoundError`). `suspended` is refused;
   membership `removed`/`suspended` is refused unless the tenant context holds
   `tenant.workspaces.admin_all`.
9. **Attach** `request.tenantContext` / `request.workspaceContext`; `PermissionGuard` then
   decides, and picks the context that matches each permission's scope — a missing context is
   `context_required`, not a reason to try a more permissive one.

`GET /auth/me` shows the same visibility from the other side: `MEMBERSHIPS_SQL`
(`apps/api/src/auth/auth.service.ts`) reads `tenant_memberships` joined to `tenants` with no
tenant context, and RLS is what keeps the result to the caller's own rows.

### 7.1 Lifecycle invariants as built

`apps/api/src/tenancy/lifecycle.ts` holds the state rules as pure functions, and
`apps/api/src/tenancy/tenant.service.ts` re-checks them inside the transaction that performs the
change — the predicate answers "is this allowed from that state", the locked read answers "is
that still the state".

| Rule                   | Behaviour                                                                                                                                                                                                                                                                                                              | Source                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Tenant status          | `active ⇄ suspended` only. `closed` is terminal and unreachable from this surface.                                                                                                                                                                                                                                     | `canTransitionTenantStatus`                                      |
| Workspace status       | `active ⇄ archived` only. Operator-only `suspended` is refused in both directions.                                                                                                                                                                                                                                     | `canTransitionWorkspaceStatus`                                   |
| Membership status      | Any change except out of `removed`, and except a no-op. `removed` is terminal here; re-invitation is a separate flow.                                                                                                                                                                                                  | `canTransitionMembershipStatus`                                  |
| Last owner             | A change that would leave zero active owners is refused with `LAST_OWNER_REQUIRED`, checked under `select … for update` on the tenant's active owners                                                                                                                                                                  | `refusesOwnerLoss`, `lockActiveOwners`, `countOtherActiveOwners` |
| Reactivation authority | Suspending needs a tenant context; reactivating cannot have one, because `resolveTenantContext` refuses a non-active tenant (`tenant_not_active`). Reactivation is therefore gated on the role `tenant_owner` (`TENANT_RECOVERY_ROLE`), not on a permission — an administrator may suspend, only an owner may undo it. | `lifecycle.ts` comment, `reactivateTenant`                       |
| Dropped writes         | Under `FORCE` RLS a refused insert/update reports `rowCount 0` instead of raising, so every tenant-owned write asserts `rowCount === 1` and refuses with `TenancyUnavailableError` otherwise.                                                                                                                          | `assertRowWritten`                                               |
| Slug collisions        | The unique index is the authority, not a prior `select`: a `23505` on the named constraint becomes `SlugTakenError`, and a derived slug is disambiguated instead.                                                                                                                                                      | `isUniqueViolation`, `slug.ts`                                   |
| Automation binding     | The service refuses any state other than `unassigned`/`not_provisioned` and any non-null project reference with `AUTOMATION_BINDING_LOCKED`.                                                                                                                                                                           | `automation-binding.ts`                                          |

None of this is reachable over HTTP: see §13.

---

## 8. Row-level security strategy

- Seven tenant-owned tables are `enable` **and** `force` row level security: `tenants`,
  `tenant_memberships`, `workspaces`, `workspace_memberships`, `invitations`, `audit_events`,
  `automation_environment_bindings` (`apps/api/migrations/0004_row_level_security.sql`).
- Two accessors read the transaction settings: `app_current_user_id()` and
  `app_current_tenant_id()`, each `nullif(current_setting(name, true), '')::uuid`. An unset
  setting becomes `NULL`, `NULL` matches nothing, and a malformed value raises rather than
  comparing unequal.
- The **owner/non-owner split** is the point of `FORCE`: the table owner (`saas_migrator`) is
  still bound by the policies during normal access. Only a superuser or a `BYPASSRLS` role
  bypasses, and the runtime role `saas_app` is neither, does not own the tables, and has no
  `CREATE` (`infra/docker/postgres/init/01-init-roles.sh`).
- Global tables (`users`, `user_security`, `mfa_recovery_codes`, `auth_sessions`, the two
  one-time-token tables, `roles`, `permissions`, `role_permissions`,
  `platform_staff_memberships`) carry no tenant policy because they are not tenant-owned. Their
  protection is a revoke: `insert, update, delete` are removed from every grantee except the
  migration role for the four catalogue/staff tables.
- `audit_events` is append-only by policy _and_ by trigger:
  `audit_events_no_update_or_delete` (row) and `audit_events_no_truncate` (statement) raise
  `insufficient_privilege`. Migration `0006` also removed the `UPDATE`/`DELETE` grants on that
  table from the runtime role and from `PUBLIC`, so the guarantee no longer rests on the policy
  configuration alone: the privilege is gone rather than merely unused.
- Writes that would create a row the writer cannot see avoid `insert ... returning`; the id is
  generated in the application and the insert returns nothing
  (`apps/api/src/audit/audit.service.ts` `record`, ADR-013 §6).
- `app_is_platform_staff()` (`apps/api/migrations/0005_audit_platform_visibility.sql`) is
  `security definer` with a fixed `search_path`, so platform staff can read tenant-less events
  without the application holding `SELECT` on the staff table.

---

## 9. The audit path

`apps/api/src/audit/audit.service.ts` provides two entry points:

| Method                  | Transaction | Failure behaviour                    | Used for                                                                                                                                                                  |
| ----------------------- | ----------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record(tx, event)`     | caller's    | throws with the caller's transaction | every state change where the record must commit with the change (`register`, `email.verified`, `login`, `logout`, session revoke, password reset/change, MFA transitions) |
| `recordDetached(event)` | own         | logged as a warning and swallowed    | refusals with no business transaction around them (denied logins, rate-limit refusals, permission denials)                                                                |

Metadata is filtered, not trusted: `sanitizeMetadata` replaces any key matching
`pass|secret|token|seed|recovery|otp|hash|cookie|authorization|credential` with `[redacted]`,
drops objects and arrays to `[omitted]`, bounds keys to 24, values to 256 characters and the
whole payload to 4096 bytes. `audit_events` has no `reason` column, so `AuditService` folds
`reason` into `metadata.reason` — otherwise the cause of a denial would be silently lost.

Denials from the authorization layer use the single action
`authorization.permission_denied` with `metadata.permission`, `metadata.permissionScope` and
`metadata.reason` (`apps/api/src/authorization/authorization.service.ts`). Refusals raised
directly by `TenantGuard` / `PermissionGuard` before a context exists
(`MembershipRequiredError`, `WorkspaceAccessDeniedError`, `StepUpRequiredError`) write **no**
audit row — noted in `phase-4-known-issues.md`.

---

## 10. The mail port and its honest failure mode

`apps/api/src/mail/mail.service.ts` exposes `MailOutcome`:

- `delivered`
- `unavailable` with reason `disabled` | `not_configured` — no delivery was attempted
- `failed` with reason `rejected` | `timeout` | `transport_error` — an attempt was made

Rules the code enforces:

- `MAIL_DRIVER=disabled` returns `unavailable/disabled` before the recipient is inspected.
- An undeliverable recipient is `failed/rejected` before any I/O; the pattern refuses commas
  and semicolons so a reset link cannot be widened to several recipients.
- `capture` writes one `0o600` file per message under `MAIL_CAPTURE_DIR`; outside
  development/test the driver itself is refused by configuration validation, and the service
  double-checks `isProductionLike` and reports `unavailable/not_configured`.
- SMTP builds one transport (connection reuse), refuses to send when `MAIL_FROM_ADDRESS` or
  `MAIL_SMTP_HOST` is missing (`unavailable/not_configured`), races each send against a 10 s
  deadline, treats per-recipient `rejected[]` as a failure, and classifies transport errors
  into the three stable reasons without logging provider text.
- Logging is one line per message with `mailId`, `outcome`, `reason` and `providerMessageId`
  only — never the recipient, never the credentials.

Callers (`apps/api/src/auth/auth.service.ts` `register`, `requestEmailVerification`,
`forgotPassword`) treat any non-`delivered` outcome as a failure: they write an audit event and
throw `mailUnavailable()`, which is a 503. The verification/reset token row has already
committed by then, so the user can resend and supersede it. There is no queue and no retry in
the code.

Known gap: `MailService.sendInvitationEmail` exists and no code calls it — there is no
invitation flow in this build (`phase-4-known-issues.md`).

---

## 11. Configuration surface

Read and validated in `apps/api/src/config/parse-env.ts`. Auth-relevant names, defaults and the
failure behaviour are tabulated in `phase-4-security-runbook.md` §12; the architecture-relevant
facts are:

- The MFA encryption key is **required** with no default: a missing key stops the process
  rather than silently disabling seed encryption. `mfa-secret.service.ts` additionally asserts
  the decoded key is exactly 32 bytes.
- `AUTH_SESSION_COOKIE_SECURE` defaults to true in staging/production and the validator refuses
  a `Secure` cookie combined with a plain-`http` `API_PUBLIC_BASE_URL`.
- `MAIL_DRIVER=disabled` and `MAIL_DRIVER=capture` are refused in staging/production.
- `AUTH_EMAIL_LINK_BASE_URL` is required in staging/production and otherwise falls back to the
  first `WEB_ALLOWED_ORIGINS` entry.
- `ENABLE_API_DOCS` must be false outside development/test.
- `TRUST_PROXY` (default false) is what makes `request.ip` meaningful behind the ingress.

---

## 12. Request-scoped facts and their immutability

- `request.auth` is installed by `attachAuth` as a frozen, non-writable, non-configurable
  property (`apps/api/src/auth/request-context.ts`), so no later middleware or handler can
  rewrite `userId` or upgrade `authLevel`.
- `@CurrentAuth()` reads it and throws `UNAUTHENTICATED` when absent, so a route that forgot the
  guard refuses instead of running with an undefined user.
- Tenant/workspace/platform contexts are frozen objects with a permission `Set` whose `add`,
  `delete` and `clear` are replaced with a throwing stub
  (`immutablePermissionSet`), so `Object.freeze` is not the only defence.
- The client address (`readClientIp`) is used only to key rate-limit buckets. It is not stored
  on the session row (there is no address column in `auth_sessions`) and not written to audit
  events.

---

## 13. Deliberately absent

Each of these is absent in the code, not hidden behind a disabled control:

| Not built                                                                                         | Why it is stated here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebAuthn / passkeys                                                                               | ADR-014 §6 records it as a future extension; no endpoint, no UI, no dependency.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| SAML, SCIM, social login                                                                          | No provider configuration, no routes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Impersonation / break-glass support sessions                                                      | ADR-015 §4; no permission exists for it and no code path merges a staff context into a tenant context.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Activepieces project provisioning and any binding state other than `unassigned`/`not_provisioned` | The check constraint makes a non-null `external_project_ref` unrepresentable (`0002`); Phase 5 owns the adapter.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Some tenant behaviour without a route                                                             | `apps/api/src/tenancy/` now exists as a service layer (create, list, read, update, suspend/reactivate, member role and status, lifecycle predicates, automation-binding guard) but is registered in no module and has no controller, so none of it is reachable over HTTP. `AuthorizationModule` likewise registers guards and a service and no controller. Request schemas for tenancy exist in `packages/contracts/src/index.ts`; workspaces have schemas but no service beyond the bootstrap workspace. See `phase-4-known-issues.md`. |
| Workspace lifecycle operations                                                                    | Contracts define create/update/archive/restore and workspace members, and `lifecycle.ts` holds the archive/restore predicates, but `TenantService` implements no workspace operation beyond creating the default workspace during tenant bootstrap.                                                                                                                                                                                                                                                                                       |
| Tenant closure                                                                                    | `canTransitionTenantStatus` refuses `closed` in both directions: closure is not in this slice, and `tenants_closed_consistent` ties the status to `closed_at`.                                                                                                                                                                                                                                                                                                                                                                            |
| Invitation acceptance flow                                                                        | `invitations` table, RLS policy and `sendInvitationEmail` template exist; nothing creates an invitation row or sends that mail.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Permission caching                                                                                | Deliberate; see §6.4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Audit/security notification email                                                                 | ADR-014 §5 describes a notification on MFA transitions; `mail-templates.ts` exports only verification, password-reset and invitation templates, and no service sends a notification.                                                                                                                                                                                                                                                                                                                                                      |
| Exported OpenAPI document                                                                         | `ENABLE_API_DOCS` builds a runtime document with `SwaggerModule.createDocument` in `apps/api/src/bootstrap.ts`, but no document is exported to the repository or to CI. See `phase-4-api-contract.md` §7.                                                                                                                                                                                                                                                                                                                                 |
| Session/audit retention job, IP column, TOTP replay cache                                         | See the accepted items in `phase-4-known-issues.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
