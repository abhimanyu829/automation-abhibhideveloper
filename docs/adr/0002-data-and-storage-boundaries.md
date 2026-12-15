# ADR-0002 — Data and storage boundaries

- **Status:** Accepted (Phase 1)
- **Date:** 2026-01-05
- **Related:** ADR-0001, ADR-0005

## Context and problem

Phase 1 must prove that the platform can talk to PostgreSQL, Redis, and private object storage
without creating the coupling that later breaks tenant isolation, backup/restore, or incident
containment.

Three concrete risks drive this decision:

1. **Shared infrastructure with Activepieces.** If the SaaS and the workflow engine share a
   database, a Redis instance/keyspace, or a bucket, then one tenant's workflow data and the
   platform's commercial data end up in the same failure domain, the same backup set, and the same
   credential scope.
2. **Over-privileged database access.** An application running as the database owner or superuser
   can alter schema at runtime; a compromised process could then persist itself in the database.
3. **Public storage by accident.** Local convenience (public buckets, long-lived signed URLs,
   path-style access) is how private-by-default storage usually becomes public-by-default.

## Decision

### PostgreSQL

- The SaaS owns **one PostgreSQL database** (`saas`), reachable in development only over loopback
  (`127.0.0.1:55832`) and, in any remote environment, only over TLS from approved application and
  migration paths.
- Two roles, created by `infra/docker/postgres/init/01-init-roles.sh`:
  - `saas_migrator` — owns `public`, holds DDL, used **only** by the migration CLI
    (`MIGRATION_DATABASE_URL`),
  - `saas_app` — runtime role, `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    `USAGE` on `public` and DML on existing/future tables, **no `CREATE`**.
- `revoke all on database … from public`, explicit `grant connect` per role.
- Default privileges for objects created by `saas_migrator` grant DML to `saas_app`, so a new table
  in a later phase does not require a manual grant.
- The application never runs migrations at boot. Migration execution is an explicit release step
  (see `docs/operations/database-migrations.md`), guarded by an advisory lock and a
  `--allow-production` flag.
- Phase 1 creates only infrastructure metadata: `public.schema_migrations` (the migration ledger)
  and `public.platform_metadata` (bootstrap proof rows). No tenant, user, billing, or template
  schema exists.

### Redis

- A SaaS-owned Redis instance with `--requirepass`, `maxmemory 256mb`, `maxmemory-policy
noeviction`, and persistence **disabled** in Phase 1 (`--appendonly no`, `--save ''`).
- Every key is written through a client configured with the `saas:` key prefix, so a future shared
  host would still namespace the platform's keys.
- Redis holds **no durable business state** in Phase 1. It exists to prove connectivity, timeouts,
  bounded retries, and health semantics. It is not a system of record and is not backed up.
- It must never share an instance, database number, or password with Activepieces.

### Object storage

- A private, S3-compatible bucket (`STORAGE_BUCKET`, default `saas-local-private` for local
  development) accessed **only** server-side by the API with dedicated credentials.
- Object keys are constructed by `apps/api/src/storage/object-key.ts` —
  `assertKeyInNamespace`/`buildObjectKey` — so a caller cannot escape the platform namespace:
  absolute paths, `..` segments, empty segments, and unknown top-level namespaces are rejected.
- Content type and object size are validated before upload; empty objects are refused.
- Signed URLs are optional, short-lived, and clamped to `STORAGE_SIGNED_URL_TTL_SECONDS`
  (default 60s, minimum 15s). No public bucket policy is ever created. In development the bucket
  is created by the API only when `STORAGE_AUTO_CREATE_BUCKET=true`, which configuration validation
  rejects in staging and production, where buckets are provisioned by infrastructure-as-code.
- No secret is stored in an object, and objects are never logged.

### Logs and backups

- Logs are structured JSON with a central redaction list; request bodies are not logged by default.
- Backups cover the SaaS database (custom-format `pg_dump` + SHA-256 manifest +
  `pg_restore --list` verification). Redis is not backed up in Phase 1. Backup artifacts live under
  `artifacts/backups/` locally (git-ignored) and are uploaded as CI artifacts for the release flow.

## Alternatives considered

| Alternative                                                                   | Why rejected                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Single superuser for both migrations and runtime                              | A runtime compromise becomes a persistent schema compromise. Also makes the "did the app do this or the migration?" question unanswerable.                    |
| Row-level security as the Phase 1 isolation mechanism                         | No tenant model exists yet; RLS without a tenant context proves nothing and would be re-designed in the tenant phase anyway. Documented as a future decision. |
| Shared PostgreSQL instance/schema with Activepieces                           | Couples backup, restore, blast radius, and credential scope across two products with independent release cycles.                                              |
| Redis as the durable store for anything                                       | `noeviction` without persistence plus no backup means data loss by design; acceptable only because nothing durable lives there.                               |
| Public local bucket, or MinIO's public console, to simplify local development | Public-by-default habits leak into staging. Local parity with the private-by-default production posture matters more than convenience.                        |

## Consequences

- **Security:** least privilege at the database, credentials confined to the API process, private
  storage with namespace enforcement, no cross-product credential reuse.
- **Operational:** two database URLs to manage per environment (runtime and migration), one bucket
  per environment, and a restore procedure that must reconnect grants after restore
  (`restore-db.mjs` re-applies them and asserts the bootstrap marker).
- **Migration/reversal:** promoting `saas_app` to a privileged role is a one-line change that must
  not be made without an ADR update. Introducing Redis persistence later requires an ADR because it
  changes the backup and durability contract. Enabling tenant-level RLS belongs to the isolation
  phase and must arrive with its own decision record.
