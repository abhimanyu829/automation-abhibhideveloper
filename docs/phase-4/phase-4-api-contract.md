# Phase 4 — API contract

- **Phase:** 4
- **Prefix:** every route in this document is served under `API_V1_PREFIX` = `/api/v1`
  (`packages/contracts/src/index.ts`), applied by `app.setGlobalPrefix(GLOBAL_PREFIX)` in
  `apps/api/src/bootstrap.ts`. Full paths are written out below.
- **Scope:** only endpoints that exist as controllers in this checkout. The tenancy module
  (`apps/api/src/tenancy/`) is not present, so no tenant or workspace endpoint is documented
  here; see §8.
- **Related:** `phase-4-architecture.md`, `phase-4-known-issues.md`

---

## 1. Error envelope

Every failure, including 4xx produced by middleware, by a guard, by the validation pipe or by a
service, is rendered by `AllExceptionsFilter`
(`apps/api/src/common/filters/all-exceptions.filter.ts`) and parsed against
`apiErrorEnvelopeSchema` before it is sent:

```json
{
  "error": {
    "code": "INVALID_CREDENTIALS",
    "message": "Email or password is incorrect",
    "requestId": "0f0d6f9c-2f0a-4a0a-9d9e-7e2e5c3f1a11",
    "details": [{ "path": "session", "message": "session_unknown" }]
  }
}
```

| Field       | Guarantee                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `code`      | One of `API_ERROR_CODES` (`packages/contracts/src/index.ts`). Clients must branch on this, never on `message`.                                                                                                                                                                 |
| `message`   | Fixed wording per refusal class. Never contains the submitted credential, a token, a hash, SQL, a stack trace or a driver message (`mapExceptionToError`).                                                                                                                     |
| `requestId` | The correlation id actually used for this request, or `null`. Also echoed in the `x-request-id` response header.                                                                                                                                                               |
| `details`   | Optional array of `{path, message}`. `path` names the area (`session`, `mfa`, `token`, `tenant`, `workspace`, `catalogue`, `authorization`, `permission`, `origin`, `csrf`, `dependency`, `retry_after_seconds`); `message` is a machine-readable reason token, never a value. |

`details` is the only structured field that survives the mapper —
`apps/api/src/common/filters/exception-mapper.ts` forwards `code`, `message` and `details` and
drops every other top-level field. Both `apps/api/src/auth/auth-errors.ts` and
`apps/api/src/auth/csrf.ts` repeat their reason token inside `details` for exactly that reason.

### Status-code policy

The refusal vocabulary is defined once in `apps/api/src/auth/auth-errors.ts`:

| Status | Meaning here                                                                                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | Read succeeded, or a state change that returns a body (`login`, `mfa/verify`, enrolment).                                                                                                       |
| 202    | Request accepted with a fixed, enumeration-safe answer (`register`, verification request, forgot password). Identical for every input.                                                          |
| 204    | State change with no body (`logout`, `logout-all`, session revoke, password reset/change, MFA disable).                                                                                         |
| 400    | Malformed request (`VALIDATION_ERROR` from the zod pipe) or an unusable one-time token / MFA code.                                                                                              |
| 401    | Not authenticated, or no longer authenticated (`UNAUTHENTICATED`, `SESSION_EXPIRED`, `INVALID_CREDENTIALS`).                                                                                    |
| 403    | Authenticated but the account state or the request origin forbids the action (`EMAIL_UNVERIFIED`, `ACCOUNT_SUSPENDED`, `MFA_REQUIRED`, `FORBIDDEN` from CSRF / step-up, `MEMBERSHIP_REQUIRED`). |
| 404    | A session id that does not belong to the caller or does not exist — never "forbidden", so ids cannot be probed.                                                                                 |
| 429    | Rate-limit refusal; `details` carries `retry_after_seconds`.                                                                                                                                    |
| 503    | A dependency needed to complete the operation did not answer (mail, Redis). See §6 for the code-collapse caveat.                                                                                |

The tenancy refusal vocabulary is separate and lives in `apps/api/src/tenancy/tenancy.errors.ts`,
because it describes _state_ rather than _authority_. Its codes are already in
`API_ERROR_CODES` and would apply to whichever controller exposes these services:

| Status | Codes and reasons                                                                                                                                                                                                                                                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 404    | `NOT_FOUND` — `TenantNotFoundError`, `MemberNotFoundError`, `TenancyWorkspaceNotFoundError` (`tenant_not_found`, `member_not_found`, `workspace_not_found`)                                                                                                                                                                                                                           |
| 409    | `CONFLICT` — `MembershipExistsError` (`membership_exists`), `SlugTakenError` (`slug_taken`), `TargetNotTenantMemberError` (`target_not_tenant_member`); `LAST_OWNER_REQUIRED` — `LastOwnerRequiredError`; `WORKSPACE_ARCHIVED` — `WorkspaceArchivedError`; `INVALID_STATUS_TRANSITION` — `InvalidStatusTransitionError`; `AUTOMATION_BINDING_LOCKED` — `AutomationBindingLockedError` |
| 503    | `DEPENDENCY_UNAVAILABLE` from `TenancyUnavailableError` — sent as `SERVICE_UNAVAILABLE` for the reason in §6                                                                                                                                                                                                                                                                          |

---

## 2. Authentication and CSRF requirement legend

| Column value           | Meaning                                                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public`               | No session cookie is read. The handler still runs `CsrfGuard`, so the request must carry an allowlisted `Origin` (or `Referer`).                                      |
| `public + SkipCsrf`    | `@SkipCsrf()` skips only the double-submit comparison, because no session exists to bind a token to. Origin validation still applies — login is itself a CSRF target. |
| `session`              | `AuthGuard` requires a valid session at `auth_level = 'mfa'` (the default).                                                                                           |
| `session (primary ok)` | `@AllowPrimaryAuth()` — an unfinished MFA challenge may reach this route.                                                                                             |
| `session + step-up`    | `AuthGuard` at `auth_level='mfa'` and the handler additionally re-proves identity (current password or a current TOTP code).                                          |
| CSRF yes               | `CsrfGuard` runs the full check: allowlisted origin, cookie value equals `x-csrf-token`, and `hash(cookie)` equals `csrf_secret_hash` on the session row.             |
| CSRF origin-only       | `@SkipCsrf()` with `CsrfGuard` still mounted.                                                                                                                         |

Permission column: no route in this build declares `@RequirePermission(...)` or
`@PlatformStaff()`, because the only controller registered is `AuthController`. Every
`account.*` operation is authorized by the session itself (`auth.controller.ts` handler comment:
account-only routes are the authentication module's surface). Tenant/workspace/platform
permission checks exist in `apps/api/src/authorization/guards/` but nothing routes through them
yet. The tenancy request schemas in `packages/contracts/src/index.ts` are therefore consumed by no
HTTP handler: `TenantService` exists but is registered in no module, so a permission column would
be describing an intention rather than a route.

---

## 3. Endpoint table

All paths below are complete, i.e. prefixed with `/api/v1`.

| #   | Method and path                                   | Auth                 | CSRF        | Request body schema                       | Success                                                  | Errors                                                                                                                                                                       |
| --- | ------------------------------------------------- | -------------------- | ----------- | ----------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `POST /api/v1/auth/register`                      | public               | origin-only | `registerRequestSchema`                   | 202, `{status:"pending_verification"}`                   | `VALIDATION_ERROR` 400, `FORBIDDEN` 403, `RATE_LIMITED` 429, 503 (§6)                                                                                                        |
| 2   | `POST /api/v1/auth/login`                         | public               | origin-only | `loginRequestSchema`                      | 200, `loginResponseSchema`                               | `VALIDATION_ERROR` 400, `INVALID_CREDENTIALS` 401, `EMAIL_UNVERIFIED` 403, `ACCOUNT_SUSPENDED` 403, `FORBIDDEN` 403, `RATE_LIMITED` 429                                      |
| 3   | `POST /api/v1/auth/logout`                        | session (primary ok) | yes         | —                                         | 204                                                      | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `ACCOUNT_SUSPENDED` 403, `FORBIDDEN` 403                                                                                       |
| 4   | `POST /api/v1/auth/logout-all`                    | session              | yes         | —                                         | 204                                                      | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `ACCOUNT_SUSPENDED` 403, `MFA_REQUIRED` 403, `FORBIDDEN` 403                                                                   |
| 5   | `GET /api/v1/auth/me`                             | session              | — (GET)     | —                                         | 200, `currentUserResponseSchema`                         | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `ACCOUNT_SUSPENDED` 403                                                                                                        |
| 6   | `GET /api/v1/auth/sessions`                       | session              | — (GET)     | —                                         | 200, `sessionListResponseSchema`                         | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `ACCOUNT_SUSPENDED` 403                                                                                                        |
| 7   | `DELETE /api/v1/auth/sessions/:sessionId`         | session              | yes         | — (path id must be a UUID)                | 204                                                      | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `ACCOUNT_SUSPENDED` 403, `FORBIDDEN` 403, `NOT_FOUND` 404                                                  |
| 8   | `POST /api/v1/auth/email/verification/request`    | public               | origin-only | `emailVerificationRequestSchema`          | 202, `{status:"accepted"}`                               | `VALIDATION_ERROR` 400, `FORBIDDEN` 403, `RATE_LIMITED` 429, 503 (§6)                                                                                                        |
| 9   | `POST /api/v1/auth/email/verification/confirm`    | public               | origin-only | `emailVerificationConfirmSchema`          | 200, `{status:"verified"}`                               | `VALIDATION_ERROR` 400 (also for an expired/consumed/superseded token), `FORBIDDEN` 403                                                                                      |
| 10  | `POST /api/v1/auth/password/forgot`               | public               | origin-only | `passwordForgotRequestSchema`             | 202, `{status:"accepted"}`                               | `VALIDATION_ERROR` 400, `FORBIDDEN` 403, `RATE_LIMITED` 429, 503 (§6)                                                                                                        |
| 11  | `POST /api/v1/auth/password/reset`                | public               | origin-only | `passwordResetRequestSchema`              | 204                                                      | `VALIDATION_ERROR` 400 (also bad/expired token), `FORBIDDEN` 403, `RATE_LIMITED` 429                                                                                         |
| 12  | `POST /api/v1/auth/password/change`               | session + step-up    | yes         | `passwordChangeRequestSchema`             | 204 (rotated session re-issued in `Set-Cookie`)          | `VALIDATION_ERROR` 400, `INVALID_CREDENTIALS` 401, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `FORBIDDEN` 403, `RATE_LIMITED` 429                                            |
| 13  | `POST /api/v1/auth/mfa/enrollment`                | session              | yes         | —                                         | 200, `mfaEnrollmentResponseSchema`                       | `UNAUTHENTICATED` 401, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `MFA_INVALID` 400 (`already_enrolled`), `FORBIDDEN` 403, 503 (§6, cache down)                              |
| 14  | `POST /api/v1/auth/mfa/enrollment/confirm`        | session              | yes         | `mfaConfirmRequestSchema`                 | 200, `mfaRecoveryCodesResponseSchema`                    | `MFA_INVALID` 400 (`no_pending_enrolment`, `code_invalid`), `VALIDATION_ERROR` 400, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `FORBIDDEN` 403, `RATE_LIMITED` 429, 503 (§6) |
| 15  | `POST /api/v1/auth/mfa/verify`                    | session (primary ok) | yes         | `mfaVerifyRequestSchema`                  | 200, `loginResponseSchema` with `status:"authenticated"` | `MFA_INVALID` 400 (`not_enrolled`, `code_invalid`), `VALIDATION_ERROR` 400, `SESSION_EXPIRED` 401 (`rotated_elsewhere`), `FORBIDDEN` 403, `RATE_LIMITED` 429                 |
| 16  | `POST /api/v1/auth/mfa/disable`                   | session + step-up    | yes         | `mfaDisableRequestSchema`                 | 204                                                      | `VALIDATION_ERROR` 400, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `FORBIDDEN` 403 (`step_up_failed`), `RATE_LIMITED` 429                                                    |
| 17  | `POST /api/v1/auth/mfa/recovery-codes/regenerate` | session + step-up    | yes         | `mfaRecoveryCodesRegenerateRequestSchema` | 200, `mfaRecoveryCodesResponseSchema`                    | `MFA_INVALID` 400 (`not_enrolled`), `VALIDATION_ERROR` 400, `SESSION_EXPIRED` 401, `MFA_REQUIRED` 403, `FORBIDDEN` 403, `RATE_LIMITED` 429                                   |

Sources: routes and decorators in `apps/api/src/auth/auth.controller.ts`; request and response
shapes in `packages/contracts/src/index.ts`; refusal codes in `apps/api/src/auth/auth-errors.ts`
and `apps/api/src/auth/csrf.ts`.

---

## 4. Endpoint detail

### 4.1 `POST /api/v1/auth/register` → 202

Request: `{ email, password, displayName? }`, `.strict()` — any extra field is a
`VALIDATION_ERROR`, so `role`, `status` or `tenantId` in the body is impossible rather than
ignored.

- Body: `{ "status": "pending_verification" }`.
- Identical for a duplicate address. No mail is sent on the duplicate path and the attempt is
  recorded against the _existing_ account (`auth.register.duplicate`, outcome `denied`).
- No session is minted and no existing cookie is touched.
- Password is hashed before the insert is attempted, so the duplicate path costs the same.
- If the verification mail cannot be delivered the handler throws `mailUnavailable()` and the
  audit event `auth.register.mail_unavailable` is written.

### 4.2 `POST /api/v1/auth/login` → 200

Request: `{ email, password }`, `.strict()`.

```json
{
  "status": "authenticated" | "mfa_required",
  "user": { "id": "<uuid>", "email": "...", "displayName": null, "emailVerified": true, "mfaEnabled": false }
}
```

- Two `Set-Cookie` headers: `AUTH_SESSION_COOKIE_NAME` (`HttpOnly`) and
  `AUTH_CSRF_COOKIE_NAME` (readable). The secret exists only in those headers.
- `mfa_required` still sets a real session cookie: a `primary` session with a 10-minute idle
  bound that only `POST /auth/mfa/verify` (and `logout`) accept.
- Order is deliberate: rate limit → credential verification → account state. `EMAIL_UNVERIFIED`
  and `ACCOUNT_SUSPENDED` are only revealed to a caller who already proved the password.
- Any session the request presented and that belongs to this account is revoked
  (`superseded_by_login`) before the new row is created.

### 4.3 `POST /api/v1/auth/logout` → 204, `POST /api/v1/auth/logout-all` → 204

- `logout` revokes the caller's session (`reason: 'logout'`) and clears both cookies.
  Idempotent: a replayed logout is a 204-shaped no-op only while the cookie still validates;
  once revoked, the guard answers `SESSION_EXPIRED`.
- `logout-all` revokes every live session of the account **including the caller's own**, then
  clears the cookies. There is no "all but mine" variant.

### 4.4 `GET /api/v1/auth/me` → 200

```json
{
  "user": { "id", "email", "displayName", "emailVerified", "status", "mfaEnabled", "createdAt" },
  "memberships": [{ "tenantId", "tenantName", "tenantSlug", "roleId", "status": "active" | "suspended" }],
  "platformRole": "platform_super_admin" | null
}
```

`memberships` contains only rows row-level security is willing to show this user without a
tenant context (active or suspended memberships in visible tenants). `platformRole` is read
from `platform_staff_memberships` filtered to `status='active'`; it is informational, not
authority.

### 4.5 `GET /api/v1/auth/sessions` → 200

```json
{ "sessions": [{ "id", "createdAt", "lastSeenAt", "current": true, "clientLabel": "Chrome on Windows" }] }
```

Metadata only — no `token_hash`, no `csrf_secret_hash`. The query bounds the result at 200 rows
and filters to rows that are neither revoked nor expired.

### 4.6 `DELETE /api/v1/auth/sessions/:sessionId` → 204

- `:sessionId` is validated by hand against a UUID pattern; anything else is `NOT_FOUND`
  (`sessionNotFound()`), which is also the answer for a well-formed id belonging to another
  account — an id is never confirmed to exist.
- Revoking the caller's own session also clears both cookies.
- Audit action `auth.session.revoked`, outcome `success` or `denied` with `reason: 'not_found'`.

### 4.7 Email verification

`POST /api/v1/auth/email/verification/request` → `{ status: "accepted" }` for every input
(unknown address, already-verified address, and a real resend). A new link supersedes the
previous one inside the same transaction. A delivery failure is a 503 and an audit event, never
a false 202.

`POST /api/v1/auth/email/verification/confirm` → `{ status: "verified" }`. Body
`{ token }` (20–256 chars). Consumption is single-use. An unknown, expired, superseded or
already-consumed token all answer `VALIDATION_ERROR` with `details[0].path = "token"` and a
reason of `unknown` | `already_consumed` | `superseded` | `expired`. Confirming an address
does **not** lift a suspension: `status` only advances out of `pending_verification`.

### 4.8 Password reset and change

- `POST /api/v1/auth/password/forgot` → 202 `{status:"accepted"}` for every input; no mail and
  no different body for an unknown address.
- `POST /api/v1/auth/password/reset` → 204. Consumes the token, stores the new Argon2id hash,
  invalidates every other outstanding reset token and revokes **every** session of the account,
  in one transaction. Argon2 runs before the token is inspected so the answer time does not
  depend on token validity.
- `POST /api/v1/auth/password/change` → 204. Requires the current password
  (`INVALID_CREDENTIALS` otherwise), revokes every other session and rotates the caller's own
  session — the new secret is returned in `Set-Cookie`, so the client must replace both cookies.

### 4.9 MFA

- `POST /api/v1/auth/mfa/enrollment` → `{ otpauthUri, manualEntryKey, recoveryCodes: [] }`.
  Returned once. The seed is parked sealed in Redis for 600 s; MFA remains disabled until
  confirmation. `already_enrolled` if a factor is already active (replacing a working factor
  must go through `disable`).
- `POST /api/v1/auth/mfa/enrollment/confirm` → `{ recoveryCodes: [...] }` (10 codes, shown once).
  `no_pending_enrolment` if the parked seed expired or Redis lost it; `code_invalid` if the code
  does not match.
- `POST /api/v1/auth/mfa/verify` → `loginResponseSchema` with `status:"authenticated"` and a
  rotated session cookie. Accepts a 6-digit TOTP code or a recovery code (body schema allows
  6–32 characters). A spent recovery code cannot be reused; two concurrent submissions of the
  same code cannot both succeed.
- `POST /api/v1/auth/mfa/disable` → 204. Body is `{password?, code?}` with at least one
  required. A wrong proof is `FORBIDDEN` with `details[0]` = `{path:"step_up", message:"step_up_failed"}`.
  A recovery code is not accepted as step-up.
- `POST /api/v1/auth/mfa/recovery-codes/regenerate` → new 10 codes; every previous code stops
  working immediately. Same step-up rule.

---

## 5. Request and correlation id propagation

1. `requestIdMiddleware` (`apps/api/src/common/middleware/request-id.middleware.ts`) resolves the
   id: an inbound `x-request-id` is trusted only when it matches `REQUEST_ID_PATTERN`
   (`^[A-Za-z0-9._:-]{8,128}$`), otherwise a UUID replaces it.
2. The id is written to the response header unconditionally and into an async-local context
   (`runWithRequestContext`), so pino lines and service code can read it via `getRequestId()`.
3. Services pass `getRequestId() ?? null` into audit events; `audit_events.request_id` has a
   `check` constraint with the same shape, so a malformed id cannot be stored.
4. `AllExceptionsFilter` puts the same id in `error.requestId` and re-sets the response header.

No other correlation header is read or emitted.

---

## 6. Note on 5xx codes: `MAIL_UNAVAILABLE` does not reach the client

The intent, stated in `apps/api/src/auth/auth-errors.ts`, `apps/api/src/mail/mail.service.ts`
and `phase-4-threat-model.md` §4, is that a failed delivery surfaces as `MAIL_UNAVAILABLE`
(503). The code does not currently produce that code on the wire: `mapExceptionToError`
(`apps/api/src/common/filters/exception-mapper.ts`) overrides the `code` of every exception with
status ≥ 500 by `codeForStatus(status)`, so:

- `mailUnavailable()` (503, `MAIL_UNAVAILABLE`) is sent as `code: "SERVICE_UNAVAILABLE"`,
  `message: "Service temporarily unavailable"`;
- `AuthorizationUnavailableError` (503, `DEPENDENCY_UNAVAILABLE`) is sent the same way, as is
  `dependencyUnavailable('cache')` from `auth-errors.ts`;
- `CatalogueUnavailableError` (503) already intends `SERVICE_UNAVAILABLE`, so it is unaffected.

Everything else in this document describes what the code emits. The distinction is a real one
to lose — a client cannot tell "the mail provider is down, retry later" from "the platform is
broken" — and it is registered in `phase-4-known-issues.md`. This document does not claim the
`MAIL_UNAVAILABLE` code exists on the wire.

---

## 7. No OpenAPI document is generated

There is no OpenAPI document in this repository: no `openapi.json`/`openapi.yaml` is committed,
none is produced by a build or CI step, and `packages/contracts` holds zod schemas, not an
exported specification.

What does exist: `apps/api/src/bootstrap.ts` calls `SwaggerModule.createDocument` and mounts the
result at `/api/v1/docs` with the JSON form at `/api/v1/docs-json`, but only when
`config.enableApiDocs` is true. `ENABLE_API_DOCS` defaults to true outside staging and production
and is refused when set true there (`apps/api/src/config/parse-env.ts`), so the document exists in
a development process only and is never an artifact. It is generated from decorators (`@ApiTags('auth')`,
`@ApiOperation`, `@ApiResponse` in `apps/api/src/auth/auth.controller.ts`), is never written to
disk, and its description text still reads "Phase 1 infrastructure surface only" — it has not
been updated for the Phase 4 routes. It is therefore not a contract artifact and is not the
source of this document; this document is maintained by hand from the code.

---

## 8. Endpoints that do not exist

Listed so the absence is explicit rather than an omission:

| Area                                                    | Status                                                                                                                                                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant CRUD, tenant settings, tenant suspend/reactivate | Request and response schemas exist in `packages/contracts/src/index.ts` and `TenantService` implements the operations, but there is no controller and `TenantService` is registered in no module. No route. |
| Workspace CRUD, archive/restore, workspace members      | Contracts exist (`createWorkspaceRequestSchema` … `updateWorkspaceMemberRequestSchema`); no service implements them beyond creating the default workspace during tenant bootstrap. No route.                |
| Invitations (create, accept, revoke)                    | Table, RLS policies and `MailService.sendInvitationEmail` exist; no endpoint and no caller of the mail method.                                                                                              |
| Membership and role administration                      | `TenantService` implements list, role change, remove and suspend/reactivate members; no controller.                                                                                                         |
| Platform staff administration, platform tenant browsing | No endpoint; staff rows are provisioned out of band with the migration role (`phase-4-migration-runbook.md` §8).                                                                                            |
| Audit read API                                          | No endpoint.                                                                                                                                                                                                |
| `GET`/`POST` on any tenant-scoped path                  | `TenantGuard` and `PermissionGuard` are implemented and unit/integration tested, but no route declares `@TenantScoped()` or `@RequirePermission(...)`.                                                      |

Pagination: `packages/contracts/src/index.ts` now fixes an offset convention —
`memberPageQuerySchema` (`limit` 1–100, default 20; `offset` 0–100 000, default 0) with a
`pageInfoSchema` body field `{limit, offset, total}` on `tenantMembersResponseSchema`. Nothing
serves it yet, and no other list adopts it: `GET /api/v1/auth/sessions` still returns at most 200
rows with no page metadata, and `workspaceMembersResponseSchema` / `workspaceListResponseSchema`
are capped arrays with no envelope. So the convention exists on paper for one resource only, and
that is recorded in `phase-4-known-issues.md`.
