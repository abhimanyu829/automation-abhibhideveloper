# ADR-015 — Platform staff separation

- **Status:** Accepted and implemented
- **Phase:** 4
- **Date:** 2026-05-03
- **Related:** ADR-012 (tenant model), ADR-013 (RLS), ADR-014 (MFA)

## Context

A customer-facing SaaS always ends up with operators: people who need to look at platform health, answer a support ticket, or fix a tenant's configuration. The dangerous version of this is a `role = 'admin'` string that means "customer admin" in one place and "can see everything" in another. That is how support tooling becomes the largest data-exposure surface in the product.

Phase 4 must therefore decide, before any employee gets an account, how platform authority is represented, how it is granted, and what it explicitly does not include.

## Decision

### 1. A separate table, a separate namespace, a separate resolver

`platform_staff_memberships` is a global table: `user_id`, `role_id`, `status`, `granted_by`. Platform roles live in the same `roles` catalogue for referential integrity but in a distinct permission namespace: `platform.*` versus `tenant.*` and `workspace.*`.

Authorisation resolves through two deliberately different functions:

- `resolveTenantContext(userId, tenantId)` returns a context whose permission set comes from the tenant role in `tenant_memberships`.
- `resolvePlatformStaff(userId)` returns a platform context only from an active `platform_staff_memberships` row.

They are never merged. A tenant owner cannot satisfy a `platform.*` check (`AUD-198`), and a platform support account cannot satisfy a `tenant.*` check for a tenant it does not belong to. Holding both is possible and each authority is evaluated on its own.

### 2. The application cannot grant platform authority

Migration `0004` revokes INSERT, UPDATE and DELETE on `platform_staff_memberships` (and on `roles`, `permissions`, `role_permissions`) from every grantee except the migration/owner role. The API process, even fully compromised, cannot promote itself or add a permission to an existing role. Staff provisioning is an operator action performed by the deployment's privileged role, and it is recorded.

This is the difference between "we have an authorisation bug" and "the attacker is now a platform super admin".

### 3. Least privilege inside the platform namespace

- `platform_super_admin` — platform configuration and staff administration. Very few holders.
- `platform_support_readonly` — narrowly scoped, audited visibility for support. Cannot change tenant membership or roles (`AUD-197`).
- `platform_operations` — operational health and incident permissions. Not automatic access to customer content.

No platform role carries a general "read customer data" grant. A support engineer cannot read a customer's credentials, workflow secrets, or content, because no permission exists that would allow it.

### 4. No impersonation in Phase 4

There is no "log in as this customer" feature, and it is not added as a debugging shortcut. The reason is not squeamishness about implementability: impersonation turns every support session into a session that cannot be distinguished from a customer attack after the fact, and the audit record becomes "someone with the impersonation permission acted as user X". Any future break-glass capability must be time-limited, separately approved, tied to a ticket, and fully audited as its own event — a deliberate feature, not a switch.

### 5. Staff accounts are held to a higher authentication bar

A platform permission requires a session at `auth_level = 'mfa'` (ADR-014). A staff account without MFA cannot complete a privileged sign-in (`MFA-090`), and staff role changes require an authorised actor, that actor's step-up, and an audit event (`AUD-199`).

### 6. Tenant-less security events have an audience — and it is only staff

ADR-013 describes the gap: a refused login against an account that does not exist produced a row nobody could read. Migration `0005` adds a SELECT policy allowing active platform staff to read tenant-less rows, via `app_is_platform_staff()` — a `SECURITY DEFINER` function with a fixed `search_path`, because `0004` revokes staff-table reads from the application on purpose.

Tenant-scoped audit rows keep their own policy. Staff do not gain cross-tenant reading by virtue of being staff; they gain visibility of events that have no tenant at all.

## Consequences

**Positive**

- The highest-value privileges in the system can only be granted by the deployment, not by the application.
- The blast radius of an authorisation bug is a tenant, not the platform, unless the bug is specifically in a `platform.*` path — which is a much smaller surface with its own tests.
- Support work is possible without support staff being able to read customer content, because no such permission exists.

**Negative / accepted costs**

- Staff provisioning is manual and out-of-band, which is inconvenient and is the point. It needs the runbook and a reviewer.
- The two-resolver design means a person who is both a customer and staff has two contexts in one session. That is more code than a single `isAdmin` boolean, and it is the only version that can be audited.
- Until a support tooling phase exists, tenant-less events are readable but not presented anywhere. The data is correct and the UI is deliberately absent.
- No impersonation means some support cases are slower, resolved by asking the customer to act. That is the intended trade in Phase 4.

## Verification

`AUD-197` (support-readonly cannot mutate membership or roles), `AUD-198` (tenant owner cannot reach platform administration), `AUD-199` (staff role change requires an authorised, stepped-up actor and is audited), `MFA-090` (staff denied privileged access without MFA), plus the RLS proof that the runtime role cannot write `platform_staff_memberships` or `role_permissions` (`42501`). Results are recorded in `phase-4-test-results.md`.
