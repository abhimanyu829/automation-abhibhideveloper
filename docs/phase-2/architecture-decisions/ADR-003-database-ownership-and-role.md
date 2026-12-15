# ADR-003 — The Activepieces database role owns its schema, and is still least-privilege

- **Status:** accepted
- **Date:** Phase 2
- **Supersedes:** none

## Context

Activepieces runs its **own TypeORM migrations at application boot**: the app
container logged the full migration list (`FlowAndFileProjectId1674788714498`,
`initializeSchema1676238396411`, `encryptCredentials1676505294811`, …) before
serving a request. That has a direct consequence for privilege design:

> A DML-only application role cannot start Activepieces. The application must be
> able to issue DDL against its own schema, on every boot.

Phase 1 solved the same problem for the SaaS database with two roles — `saas_app`
(DML only) and `saas_migrator` (DDL, run as a separate migration step). That model
does not transfer here without giving up something: Activepieces has no
out-of-band migration command, so a DML-only role would simply fail to start.

## Decision

Use **one non-superuser role, `ap_app`, that owns the `activepieces` database and
its `public` schema**, created at first init by
[`infra/activepieces/postgres/init/01-init.sql.sh`](../../../infra/activepieces/postgres/init/01-init.sql.sh):

```sql
create role ap_app login password '<AP_POSTGRES_PASSWORD>'
  nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
alter database activepieces owner to ap_app;
revoke all on database activepieces from public;
grant connect, temporary on database activepieces to ap_app;
alter schema public owner to ap_app;
revoke all on schema public from public;
grant usage, create on schema public to ap_app;
create extension if not exists vector;
```

The bootstrap superuser (`postgres`) exists only to run that script, to create and
drop the throwaway restore database, and to run `pg_dump`/`pg_restore`. **It is
never given to Activepieces**: the app and worker containers receive an explicit
variable list (`x-activepieces-env`) rather than `env_file: .env`, so
`AP_POSTGRES_SUPERUSER_PASSWORD` cannot leak into an application container. That
is asserted by P2-ARC-004.

## Consequences

**Positive**

- The role cannot create databases or roles, cannot replicate, and cannot bypass
  row-level security (P2-DB-003 asserts all four attributes are false).
- No other tenant of this PostgreSQL instance exists, and no other database is
  reachable with these credentials — the role has no privileges on `postgres` or
  `template*` beyond `CONNECT` defaults it does not need.
- The superuser password has a small blast radius and one documented use.

**Negative / accepted, with compensating controls**

- `ap_app` can drop its own tables. A compromised Activepieces application could
  destroy Activepieces data. Compensating controls: the database is a dedicated
  instance reachable only from the compose network; the credentials are unique to
  this stack and git-ignored; the published port is `127.0.0.1`-only; and the
  backup/restore path is tested (P2-DR-003).
- `public` schema ownership is required for TypeORM to migrate. PostgreSQL 15+
  removed the implicit `public` create grant, so this is explicit rather than
  inherited — a detail that matters if the database is ever moved to a managed
  PostgreSQL 15+ service.
- The vendor's supported image is **PostgreSQL 14** (its `psql` even predates
  `\getenv`). The vendor's production recommendation is a newer managed
  PostgreSQL; that combination is **not** verified by this phase and is listed in
  [known-issues-and-deferred-items.md](../known-issues-and-deferred-items.md).

## Alternatives considered

| Alternative                                                     | Why not                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `saas_app`/`saas_migrator` split (Phase 1 model)                | The app cannot run migrations, so it cannot start at all                             |
| Run the app as the `postgres` superuser                         | Maximum blast radius for a system that executes untrusted workflow definitions       |
| Separate migration role + a manual `psql`-driven migration step | Not supported by the vendor image; would mean maintaining a private migration runner |

## Verification

- P2-DB-001 — database `activepieces` exists in its own cluster; no `saas` database.
- P2-DB-002 — neither `saas_app` nor `saas_migrator` exists in that cluster.
- P2-DB-003 — `ap_app` is not superuser/createdb/createrole/bypassrls; a wrong
  password over the network is rejected; the vendor's loopback-`trust` rule is
  confined to inside the container, which is only acceptable because PostgreSQL is
  never published to a public interface (both asserted in the same test).
- P2-DB-007 — 95 tables and the `vector` extension exist, created by the
  application's own migrations; the `migrations` table is populated.
- P2-ARC-004 — the superuser password never appears in an Activepieces container's
  environment.
