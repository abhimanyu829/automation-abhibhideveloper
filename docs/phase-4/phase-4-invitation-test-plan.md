# Phase 4 — invitation test plan (INV-131…150)

Status: **not started as tests.** No file named `apps/api/test/integration/invitations.test.ts`
exists, so all 20 INV scenarios count as unexecuted and Gate C fails on that basis plus the
absent ownership-transfer workflow. This document records the surface that was verified by
reading the code, so the next attempt does not rediscover it, and states exactly what remains
unknown.

Nothing in this file claims that any INV scenario passes.

## Verified route surface

Read from `apps/api/src/invitations/invitations.controller.ts` (389 lines, three controllers).

| Method | Path | Permission | Line |
| --- | --- | --- | --- |
| POST | `/tenants/:tenantId/invitations` | `tenant.members.invite` | 113 |
| GET | `/tenants/:tenantId/invitations` | `tenant.members.read` | 139 |
| PATCH | `/tenants/:tenantId/invitations/:invitationId` | `tenant.members.update_role` | 157 |
| POST | `/tenants/:tenantId/invitations/:invitationId/resend` | `tenant.members.invite` | 186 |
| DELETE | `/tenants/:tenantId/invitations/:invitationId` | `tenant.members.invite` | 210 |
| POST | `/tenants/:tenantId/workspaces/:workspaceId/invitations` | `workspace.members.invite` | 247 |
| GET | `/tenants/:tenantId/workspaces/:workspaceId/invitations` | `workspace.members.read` | 273 |
| PATCH | `…/:invitationId` | `workspace.members.update_role` | 289 |
| POST | `…/:invitationId/resend` | `workspace.members.invite` | 312 |
| DELETE | `…/:invitationId` | `workspace.members.invite` | 333 |
| POST | `/invitations/accept` | none by design | 364 |

`/invitations/accept` deliberately carries no `@RequirePermission`. Authorization there rests on
two facts: the single-use token, and a verified session whose address the invitation names.

## Verified request schemas

From `packages/contracts/src/index.ts`. Every one is `.strict()`, so an unexpected field is a
400 rather than a silent ignore — that is what makes INV-142 and the mass-assignment cases
assertable at the schema boundary.

- `createTenantInvitationRequestSchema` — `{ email, role: z.enum(ASSIGNABLE_TENANT_ROLES) }`.
  The tenant comes from the path; the body cannot name a tenant, an inviter, a status or an
  expiry. The role set excludes `tenant_owner`, so an invitation can never express ownership.
- `createWorkspaceInvitationRequestSchema` — `{ email, role: z.enum(WORKSPACE_ROLE_IDS) }`.
- `updateTenantInvitationRequestSchema` — `{ role }` only. Reissues the token.
- `acceptInvitationRequestSchema` — `{ token, returnPath? }`. Nothing in the body can retarget
  an invitation to another tenant, workspace or address, which is the structural basis for
  INV-137 and INV-142.

## Verified status semantics

From the controller's `@ApiResponse` declarations:

- Create: 201 pending invitation; 400 `VALIDATION_ERROR`; 403 role may not invite;
  409 `CONFLICT` when the address is already a member; 503 `MAIL_UNAVAILABLE` when the mail
  transport did not accept the message — and on that path the invitation is revoked rather
  than left pending, which is the mechanism INV-149 must assert.
- Accept: 200 with the created or reactivated membership; 400 bad token or return path;
  401 unauthenticated; 404 when the invitation is addressed to another verified address —
  deliberately indistinguishable from an unknown token; 410 `INVITATION_INVALID` when already
  accepted, revoked or expired.
- A 201 on create means the mail transport accepted the message. It does not by itself grant
  membership, which is the structural basis for the "pending is not active" rule.

## Test harness capabilities and one gap

`apps/api/test/helpers/auth-harness.ts`:

- `harness.capturedToken(recipient)` extracts the newest `?token=…` from captured mail using
  `TOKEN_PATTERN = /[?&]token=([A-Za-z0-9_-]{20,})/u`, so invitation mail is readable the same
  way verification mail is.
- `harness.sql(statement, params, scope)` runs a statement as the runtime role inside a
  transaction with an optional request scope — the tool for forcing an expired invitation
  (`update invitations set expires_at = now() - interval '1 minute'`) without waiting.
- `harness.client()` returns an `AuthClient`, whose `send()` prefixes every path with the auth
  prefix. **It cannot issue a call to `/tenants/...`.** That is the first thing to build: a
  small client that talks to `/api/v1` with its own cookie jar, the `origin` header, and
  `x-csrf-token` echoed from `harness.config.auth.csrfCookieName`.

Known coverage facts that shape the tests: `invitations_select` in migration `0004` only lets an
invitee see their invitation when `email_verified_at is not null`, so INV-141 is enforced by the
database, not only by the service. `invitations` already carries `invitations_scope_shape`,
`invitations_status_valid`, `invitations_terminal_consistent` and
`invitations_workspace_in_tenant`, so INV-147 and the duplicate-membership cases can lean on
constraints.

## Still unknown — resolve before writing assertions

1. The exact body of `POST /api/v1/tenants` (field names and whether a slug may be supplied).
2. The serialised shape of an invitation as returned by `invitationSchema.parse` — which fields
   are present, and whether the token or any hash is ever included (it must not be).
3. The shape of the accept response beyond `redirectPath` (membership fields).
4. Which status a workspace-scoped invitation returns when the workspace is archived.
5. Whether the mail capture directory is per-file private the way the auth suite assumes, given
   the invitations mail body format.

## Planned mapping

Suggested split, one `it` per ID, exact catalogue ID first in the title:

- Creation and authority: INV-131, INV-132, INV-133, INV-134, INV-135, INV-147, INV-149.
- Acceptance: INV-136, INV-137, INV-138, INV-139, INV-140, INV-141, INV-142, INV-146.
- Lifecycle of a pending invitation: INV-143, INV-144, INV-145.
- Guards: INV-148 (open redirect), INV-150 (audit without token leakage).

Order matters: INV-141 needs an unverified account, so it must create its account without
consuming the verification link, unlike every other case.

## First attempt, and why it produced no committed tests

A six-case suite was written and run (INV-131, INV-132, INV-135, INV-136, INV-140,
INV-147), driving the entire lifecycle through product routes with no direct membership
inserts. All six failed identically — `expected 429 to be 202` — at the **first**
registration, and they failed again after a five-minute wait.

Cause: registration is rate limited by
`this.rateLimits.sensitiveBucket('registration', email, context.ip)` in
`apps/api/src/auth/auth.service.ts:344`, backed by a **fixed-window** counter in the shared
Redis. A burst of account creation cannot be done: the design needed two or three
registrations per case, which exhausts the cap, and the counters were already warm from the
full integration run that had executed minutes earlier. This is the limiter doing its job, not
a product defect — `REG-012` exists precisely to prove it refuses.

The file was deleted rather than committed failing. A red file in the tree breaks the suite,
and a skipped file would misrepresent coverage; an absent file with an accurate record is the
honest state. The six cases were otherwise ready: the routes, the four strict schemas and the
create/accept status semantics were all verified before writing them.

Next attempt, in order:

1. Register the accounts once in `beforeAll` and share them, so each case creates only an
   invitation and never an account.
2. Confirm whether `context.ip` is populated under supertest. If it is, the IP axis is the
   binding constraint and per-email isolation does not help.
3. If the budget is still too small, raise it for the test environment through existing
   configuration — never by weakening the production validation — and record that in an ADR.

## What this does not fix

Gate C also requires ownership transfer and the last-owner invariant under concurrency
(TEN-107/108/109, RBAC-153, OPS-229). `tenant.ownership.transfer` is a permission with no
route, service or controller behind it. Writing INV tests cannot close that, and no amount of
invitation coverage will substitute for it.
