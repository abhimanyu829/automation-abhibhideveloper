# Phase 4 â€” Migration runbook

- **Phase:** 4
- **Audience:** whoever applies schema changes to staging or production
- **Related:** ADR-013, `phase-4-database-model.md`

## 1. What the migration system is

- **Location:** `apps/api/migrations/NNNN_name.sql`, applied by `apps/api/src/database/cli/migrate.ts`.
- **Runner:** `up` and `status` only. There is no `down`. Deployment is **forward-only**; a mistake is corrected by a new migration, never by reverting an applied one.
- **Guarantees:**
  - Version-ordered by filename prefix.
  - One transaction per migration: a failure leaves no partial schema.
  - `pg_advisory_lock(2024050101)` serialises concurrent runs, so two deploy replicas cannot race.
  - Every applied file is **checksummed** into `schema_migrations`. Editing an applied migration fails loudly (checksum mismatch). This has already forced a new file (`0005`) rather than an edit.
- **Role:** the runner connects with `MIGRATION_DATABASE_URL` (`saas_migrator`: owns the database and `public`, has `CREATE`, is `NOSUPERUSER NOBYPASSRLS`). The API runtime role (`saas_app`) cannot execute DDL.

## 2. Phase 4 migrations, in order

| File                                 | Creates                                                                          | Notes                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `0002_identity_and_tenancy.sql`      | Identity, tenancy, sessions, tokens, catalogue tables, audit, automation binding | Reference data only for the catalogue; no tenants                                                                        |
| `0003_access_catalogue.sql`          | 28 permissions, 10 roles, roleâ†’permission grants                               | **Idempotent by design**: upserts, then deletes and re-inserts the grant set for those roles, so re-running cannot drift |
| `0004_row_level_security.sql`        | Accessor functions, policies, append-only triggers, write revocations            | `ENABLE` + `FORCE` on seven tables                                                                                       |
| `0005_audit_platform_visibility.sql` | `app_is_platform_staff()`, one SELECT policy                                     | Lets platform staff read tenant-less events                                                                              |

`0002`â€“`0004` were applied in one run: "Applied 0002 (239ms), 0003 (24ms), 0004 (89ms)". `0005` in a later run: "Applied 0005_audit_platform_visibility.sql (85ms)".

## 3. Apply procedure

```bash
# 1. Confirm what is pending. This is read-only and safe to run at any time.
pnpm db:status

# 2. Take a backup before any schema change to a database that holds data.
pnpm db:backup

# 3. Apply.
pnpm db:migrate

# 4. Confirm the ledger matches the files on disk.
pnpm db:status
```

Expected output of step 4: every file listed with a matching checksum and no "pending" entries. A checksum mismatch means someone edited an applied file â€” stop and investigate; do not "fix" the ledger row.

**Verify the isolation floor after applying** (must all pass):

```sql
-- as the runtime role: neither superuser, BYPASSRLS, nor an owner
select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user;
select count(*) from pg_tables where schemaname = 'public' and tableowner = current_user;
-- expected: (saas_app, false, false) and 0

-- FORCE must be on for all seven tenant-owned tables
select relname, relrowsecurity, relforcerowsecurity
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity;
-- expected: 7 rows, all relforcerowsecurity = true

-- the catalogue the application is allowed to read
select count(*) from permissions;   -- expected: 28
select count(*) from roles;         -- expected: 10
```

## 4. Verifying against existing data (staging / production)

`OPS-222` requires an apply over a copy of the current schema, not only a clean database:

1. Restore the latest backup into a throwaway database (`pnpm db:restore` into a scratch name; the restore proof already exercises this path).
2. Point `MIGRATION_DATABASE_URL` at the scratch database.
3. Apply, then run the verification queries above against it.
4. Compare row counts of pre-existing tables before and after. Phase 4 migrations are additive: no existing row is modified.
5. Drop the scratch database.

Phase 4 adds tables, functions, policies and reference data only. There is no destructive statement, no column drop and no rewrite of existing rows, which is why a copy-based rehearsal is short.

## 5. Interruption and recovery

| Situation                                    | Behaviour                                                                          | Recovery                                                                                          |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Process killed mid-migration                 | The transaction never committed; the schema is unchanged and the ledger has no row | Re-run `pnpm db:migrate`                                                                          |
| Migration raises an error                    | Transaction rolls back; the run stops at the first failure                         | Fix forward with a **new** migration file, or correct and re-run if the file was never applied    |
| Two replicas run at once                     | One holds the advisory lock; the other waits                                       | Nothing; verify with `db:status`                                                                  |
| Checksum mismatch on an applied file         | Refuses to run                                                                     | Restore the file to its applied content. If the change is genuinely wanted, write a new migration |
| Applied file is wrong but was never released | Only possible in local development: `pnpm infra:reset` and re-apply from zero      | Never do this on a database with data                                                             |

There is no `down`. If a forward fix is impossible, the documented recovery is: restore the pre-migration backup, then re-apply the corrected set. That is why step 2 of the apply procedure is a backup, not a formality.

## 6. Re-running safely

Only `0003` is written to be re-runnable (upserts plus a deterministic grant reset). The others are single-shot DDL guarded by the ledger: the runner will not execute a file that is already recorded. Do not hand-run a migration file against a database.

## 7. What NOT to do

- Do not edit an applied migration. It fails the checksum and, if forced, leaves the ledger lying about the schema.
- Do not apply DDL as `saas_app`. It cannot, by design; if it can, the role privileges have been misconfigured and that is a security regression, not a convenience.
- Do not disable `FORCE` ROW LEVEL SECURITY to make a query work. If a query needs to cross tenants, it is the query that is wrong.
- Do not grant the application write access to `roles`, `permissions`, `role_permissions` or `platform_staff_memberships`.
- Do not grant superuser or `BYPASSRLS` to a runtime role "temporarily".
- Do not delete `schema_migrations` rows to re-apply a file.

## 8. Granting the first platform staff member

Platform authority is deliberately not grantable by the application (`0004` revokes the writes). Provisioning is an operator action with the migration role:

```sql
insert into platform_staff_memberships (user_id, role_id, status, granted_by)
values ('<user-uuid>', 'platform_super_admin', 'active', '<granting-user-uuid>');
```

Requirements: the user exists and has completed MFA (`MFA-090` gates the privileged sign-in), the grant is recorded in the operator's change log, and it is reviewed. There is no UI for this and there should not be one in Phase 4.
