# Phase 4 — Database model

- **Phase:** 4
- **Migrations:** `0002_identity_and_tenancy.sql`, `0003_access_catalogue.sql`, `0004_row_level_security.sql`, `0005_audit_platform_visibility.sql`
- **Related:** ADR-012 (tenant/workspace model), ADR-013 (RLS)
- **Status of the tables below:** generated from the live database after applying migrations `0002`–`0005`, not transcribed from the plan.

## 1. Table inventory

Nineteen tables in `public`. Seven are tenant-owned and carry `FORCE` row-level security; the rest are global and are protected by explicit write revocations instead.

| Table                                      | Ownership    | RLS       | Purpose                                                                    |
| ------------------------------------------ | ------------ | --------- | -------------------------------------------------------------------------- |
| `users`                                    | global       | —         | One row per human identity. `email_normalized` is the unique identity key. |
| `user_security`                            | global       | —         | MFA state and the sealed TOTP seed, one row per user.                      |
| `mfa_recovery_codes`                       | global       | —         | Recovery codes as hashes, consumable once.                                 |
| `auth_sessions`                            | global       | —         | Server-side sessions; only secret hashes are stored.                       |
| `email_verification_tokens`                | global       | —         | Single-use verification tokens as hashes.                                  |
| `password_reset_tokens`                    | global       | —         | Single-use reset tokens as hashes.                                         |
| `roles`, `permissions`, `role_permissions` | global       | —         | The access catalogue. Application writes revoked.                          |
| `platform_staff_memberships`               | global       | —         | Platform authority, separate from tenancy. Application writes revoked.     |
| `platform_metadata`                        | global       | —         | Phase 1 infrastructure metadata.                                           |
| `schema_migrations`                        | global       | —         | Checksummed migration ledger.                                              |
| `tenants`                                  | tenant-owned | **FORCE** | The customer security boundary.                                            |
| `tenant_memberships`                       | tenant-owned | **FORCE** | User ↔ tenant, with role and status.                                       |
| `workspaces`                               | tenant-owned | **FORCE** | A collaboration boundary inside exactly one tenant.                        |
| `workspace_memberships`                    | tenant-owned | **FORCE** | User ↔ workspace, scoped to the tenant.                                    |
| `invitations`                              | tenant-owned | **FORCE** | Pending membership offers, token hashed.                                   |
| `audit_events`                             | tenant-owned | **FORCE** | Append-only security record.                                               |
| `automation_environment_bindings`          | tenant-owned | **FORCE** | Phase 5 contract; may only say unassigned/not-provisioned.                 |

`schema_migrations` deliberately has no `updated_at`: an applied migration is immutable, and the runner fails on a checksum mismatch rather than rewriting history.

## 2. Constraints that carry meaning

Counting `c` = check, `f` = foreign key, `u` = unique, `p` = primary key.

| Table                             |  p  |   f   |   u   |  c  | What the constraints actually prevent                                                                                                                      |
| --------------------------------- | :-: | :---: | :---: | :-: | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                           |  1  |   —   |   1   |  5  | Duplicate normalised email; a password hash without an algorithm; an active account without a completed password.                                          |
| `user_security`                   |  1  |   1   |   —   |  1  | MFA material that is internally inconsistent (a seed without its key id, or recovery codes without an enabled factor).                                     |
| `auth_sessions`                   |  1  |   1   |   1   |  3  | A duplicated session secret; `idle_expires_at` beyond the absolute limit; a revocation timestamp without a reason.                                         |
| `email_verification_tokens`       |  1  |   1   |   1   |  —  | A duplicated token hash.                                                                                                                                   |
| `password_reset_tokens`           |  1  |   1   |   1   |  —  | A duplicated token hash.                                                                                                                                   |
| `mfa_recovery_codes`              |  1  |   1   |   —   |  —  | A code not belonging to a real user.                                                                                                                       |
| `roles` / `permissions`           |  1  |   —   |   —   |  2  | An invalid scope value.                                                                                                                                    |
| `role_permissions`                |  1  |   2   |   —   |  —  | A grant to a role or permission that does not exist.                                                                                                       |
| `platform_staff_memberships`      |  1  |   3   |   —   |  1  | An invalid status; a grant without a real user or role.                                                                                                    |
| `tenants`                         |  1  |   —   |   1   |  5  | Duplicate slug; an invalid lifecycle status.                                                                                                               |
| `tenant_memberships`              |  1  |   3   |   1   |  1  | **Duplicate active membership for the same tenant and user**; an unknown role.                                                                             |
| `workspaces`                      |  1  |   1   | **2** |  5  | Duplicate `(tenant_id, slug)`; **and `unique (id, tenant_id)` — the constraint that makes a drifting workspace unrepresentable.**                          |
| `workspace_memberships`           |  1  | **4** |   1   |  1  | **Composite `(workspace_id, tenant_id)` foreign key**: a membership cannot reference a workspace in another tenant.                                        |
| `invitations`                     |  1  |   4   |   1   |  5  | A workspace invitation whose workspace is not in the invitation's tenant; a scope that names a workspace while claiming to be tenant-wide.                 |
| `audit_events`                    |  1  |   —   |   —   |  4  | An invalid outcome; an invalid actor type; non-object metadata; a malformed request id.                                                                    |
| `automation_environment_bindings` |  1  |   2   |   1   |  2  | A binding state outside `unassigned`/`not_provisioned`, and **a non-null `external_project_ref`** — no Activepieces project id can be recorded in Phase 4. |

The two bold entries are the ones a reviewer should check first: they enforce ADR-012's core claim mechanically rather than by convention.

## 3. Indexes

Every relationship lookup is indexed, and partial indexes keep the hot paths small:

- `auth_sessions_user_idx (user_id) where revoked_at is null` — session listing and logout-all touch only live rows.
- `auth_sessions_idle_idx (idle_expires_at) where revoked_at is null` — expiry sweeps do not scan revoked history.
- `audit_events (tenant_id, occurred_at desc)` plus `(occurred_at desc)` and `(actor_id, occurred_at desc)` — the three real audit queries: this tenant, platform-wide, this actor.
- Unique indexes from the `u` columns above double as lookup indexes for `users.email_normalized`, `tenants.slug`, `workspaces (tenant_id, slug)`, and every token hash.

## 4. Row-level security summary

Seven tables are `ENABLE` + `FORCE`; a database fact, not a plan: the query

```sql
select relname, relrowsecurity, relforcerowsecurity from pg_class …
```

returns `FORCE` for `tenants`, `tenant_memberships`, `workspaces`, `workspace_memberships`, `invitations`, `audit_events`, `automation_environment_bindings`.

Twenty-one policies exist. By command:

| Table                             |                                                      SELECT                                                      |                   INSERT                    |          UPDATE          |                   DELETE                    |
| --------------------------------- | :--------------------------------------------------------------------------------------------------------------: | :-----------------------------------------: | :----------------------: | :-----------------------------------------: |
| `tenants`                         |                                    yes (own context, or an active membership)                                    |           yes (a non-null actor)            |       yes (scoped)       |                    none                     |
| `tenant_memberships`              |       yes (tenant context, **or `user_id = current user`** — this is what makes tenant selection possible)       |                yes (scoped)                 |       yes (scoped)       | **none — membership ends by status change** |
| `workspaces`                      |                                                   yes (scoped)                                                   |                yes (scoped)                 |       yes (scoped)       |                    none                     |
| `workspace_memberships`           |                                                   yes (scoped)                                                   |                yes (scoped)                 |       yes (scoped)       |                    none                     |
| `invitations`                     |                           yes (tenant, **or the invitee by matching verified email**)                            |                yes (scoped)                 |       yes (scoped)       |                    none                     |
| `audit_events`                    | yes (tenant, **or `tenant_id is null and actor_id = current user`**, **or platform staff for tenant-less rows**) | yes (`tenant_id is null` or current tenant) | **none, plus a trigger** |          **none, plus a trigger**           |
| `automation_environment_bindings` |                                                   yes (scoped)                                                   |                yes (scoped)                 |       yes (scoped)       |                    none                     |

`audit_events` additionally has `audit_events_no_update_or_delete` (row) and `audit_events_no_truncate` (statement) triggers raising `insufficient_privilege`, so even a role that somehow obtained the privilege cannot rewrite history.

Global tables have no policy because they are not tenant-owned; the protection there is the revoke in `0004`:

```
INSERT/UPDATE/DELETE revoked on roles, permissions, role_permissions,
platform_staff_memberships — from every grantee except the migration role
```

## 5. Roles and privileges

| Role            | Owns tables | `CREATE` | `SUPERUSER` | `BYPASSRLS` | Used by            |
| --------------- | :---------: | :------: | :---------: | :---------: | ------------------ |
| `saas_migrator` |     yes     |   yes    |     no      |     no      | Migration CLI only |
| `saas_app`      |   **no**    |  **no**  |   **no**    |   **no**    | The API at runtime |

`FORCE` means even `saas_migrator` is bound by the policies during normal access. Only a superuser bypasses, and no runtime connection uses one — asserted in `P4-RLS-185`:

```sql
select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user;
select count(*) from pg_tables where schemaname='public' and tableowner = current_user;
```

Both return the safe answer for the runtime role, from the runtime role.

## 6. Transaction discipline

Every tenant-scoped statement runs inside a transaction whose context was applied and verified by `apps/api/src/database/transaction.ts`. Two values are written — `app.user_id` and `app.tenant_id` — always both, using `''` for absent, then read back and compared before any business SQL. A query on a bare pool connection sees nothing, which is the intended fail-closed behaviour rather than a bug.

`insert ... returning` is avoided where the new row would be invisible under the current policy (tenant bootstrap, tenant-less audit events): the id is generated in the application and the insert returns nothing. This is recorded because it looks like an unnecessary workaround until you hit `42501` with the context demonstrably set.

## 7. Migration process

- Version-ordered filenames, forward-only (`up` and `status`; no `down`), one transaction per migration, guarded by `pg_advisory_lock(2024050101)`.
- Every applied file is checksummed; editing an applied migration is a checksum mismatch and a hard failure. Schema changes are new files — `0005` exists for exactly that reason.
- The runner is the only DDL path. The runtime role cannot create or alter anything.
- `OPS-221…226` cover a clean apply, an apply over existing data, interruption, forward-fix, and dependency loss during tenant creation.
