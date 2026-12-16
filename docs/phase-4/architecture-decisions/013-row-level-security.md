# ADR-013 — Row-level security as the isolation floor

- **Status:** Accepted and implemented
- **Phase:** 4
- **Date:** 2026-05-03
- **Related:** ADR-011 (sessions), ADR-012 (tenant/workspace model)

## Context

Backend authorization can be bypassed by one missing `where tenant_id = $1`. In a multi-tenant product that single omission is a cross-customer data breach, and code review is not a reliable defence against it: the omission compiles, passes review, and returns rows.

The runtime role (`saas_app`) already had no `CREATE`, did not own tables, and had `NOBYPASSRLS` before Phase 4. The database is therefore the right place to enforce the tenant boundary as a floor beneath the service layer.

## Decision

### 1. `ENABLE` **and** `FORCE` row-level security

Every tenant-owned table — `tenants`, `tenant_memberships`, `workspaces`, `workspace_memberships`, `invitations`, `audit_events`, `automation_environment_bindings` — has both `enable row level security` and `force row level security`. `FORCE` binds the table owner too, so the migration role cannot quietly bypass the boundary while the application is running. Only a superuser or a `BYPASSRLS` role bypasses, and neither is permitted for runtime.

### 2. Two transaction-local settings, written in exactly one place

`app.user_id` and `app.tenant_id` are written with `set_config(name, value, is_local => true)` inside a transaction, by `apps/api/src/database/transaction.ts` and nothing else. That module:

1. always writes both keys, using `''` for absent values, so a leftover session-level value can never survive as an implicit default;
2. reads both values back and compares them before any business statement runs — a scope that did not land aborts rather than widening;
3. rejects a tenant id that is not a UUID before touching the database;
4. rolls back on any error, so a failed request cannot leave context behind on a pooled connection.

Transaction-local state cannot leak across pool reuse; a session-level `SET` would, and `RLS-181`/`RLS-182` are the tests that catch it.

### 3. Accessors fail closed

```sql
create function app_current_user_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
```

An unset setting yields `''`, `nullif` turns it into `NULL`, and `NULL` matches nothing in a policy. A malformed setting raises `22P02` instead of silently comparing unequal. There is no code path where "no context" means "see everything".

### 4. Explicit policies per operation, including the absence of one

- `tenant_memberships` has no DELETE policy: leaving a tenant is a status change, because the history of a membership is part of the security record.
- `audit_events` has SELECT and INSERT only, plus a row trigger and a statement trigger raising `insufficient_privilege` on UPDATE/DELETE/TRUNCATE. Correcting an event means recording a new event.
- `roles`, `permissions`, `role_permissions` and `platform_staff_memberships` have their INSERT/UPDATE/DELETE revoked from every grantee except the migration role, so a compromised API process cannot mint itself a platform admin.

### 5. Tenant-less rows have a defined audience

Some events legitimately have no tenant: a refused login against an account that does not exist, or a system action. `0004` made these readable only by the account itself (`tenant_id is null and actor_id = app_current_user_id()`), which left the anonymous case write-only — an investigation could not see a brute-force wave at all. Migration `0005` adds a policy letting active platform staff read tenant-less rows, using `app_is_platform_staff()` (`SECURITY DEFINER`, fixed `search_path`) because `0004` deliberately revokes staff-table reads from the application. Tenant-scoped rows are unaffected.

### 6. Writes return nothing when the row would be invisible

`insert ... returning` must satisfy the SELECT policy for the new row. Tenant bootstrap has no membership yet, so a `RETURNING` insert fails with `42501` even with the context correctly set. The pattern is therefore: generate the UUID in the application, insert without `RETURNING`, adopt the tenant as context, then re-read. The same applies to a tenant-less audit event, whose author cannot see it under the tenant policy.

A refusal can also arrive as `rowCount 0` rather than an exception: an UPDATE with no policy makes the row invisible rather than raising. Tests assert the _stored_ value is unchanged, not that an error was thrown — asserting the exception would have been a false-positive assumption.

## Consequences

**Positive**

- A missing `where` clause in a future phase returns zero rows instead of another customer's data.
- The boundary is testable with plain SQL against the real runtime role, so it does not depend on application code being correct.

**Negative / accepted costs**

- Every tenant-scoped query must run inside a transaction with the scope applied. A query issued on a bare pool connection sees nothing, which surfaces as empty results rather than a clear error at first — mitigated by `withTransaction` being the only supported entry point and by the read-back assertion inside it.
- `FORCE` means even an operator doing maintenance as the owning role is bound, unless they connect as superuser. That is the intent, and the runbook says so.
- Policies must be written per operation, and forgetting one fails closed only if the omission is on a write path; a missing SELECT policy yields no rows, which is safe but can look like a bug. Tests cover each table's read and write paths explicitly.

## Verification

`P4-RLS-171…190` (10 executed cases against `saas_app`: own-tenant visibility, invisible foreign rows by known id, `42501` on cross-tenant INSERT, zero rows on cross-tenant UPDATE/DELETE, no context ⇒ nothing visible, malformed context refused, no context surviving commit or rollback on a reused connection, runtime role confirmed non-superuser/non-`BYPASSRLS`/non-owner, and self-visibility not becoming a tenant directory), plus `P4-AUD-195/196` against the append-only table. Results recorded in `phase-4-test-results.md`.
