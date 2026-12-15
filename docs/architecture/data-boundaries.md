# Data boundaries

**Last updated:** 2026-01-05 (Phase 1)
**Scope of this document:** which data lives in which store, who may reach it, and what must never be
written anywhere. The decision record is
[ADR-0002](../adr/0002-data-and-storage-boundaries.md).

## Principle

Each system owns its own data. This platform owns one PostgreSQL database, one Redis namespace, and
one private bucket. Activepieces will own separate instances of all three. A boundary that is only
documented is not a boundary, so every rule below is also enforced in code or by a check listed in
[repository structure](repository-structure.md).

## Boundaries at a glance

| Store                                               | What it may hold today                                                               | Reached by                                                                   | Backup                                                   | Reached by Activepieces |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------- |
| PostgreSQL `saas` (loopback `55832` in development) | `public.schema_migrations`, `public.platform_metadata` — nothing else                | API runtime role `saas_app`; migration role `saas_migrator` via the CLI only | `pnpm db:backup` (custom-format dump + SHA-256 manifest) | never                   |
| Redis (loopback `56379` in development)             | ephemeral keys under the `saas:` prefix; today no durable business data at all       | API via `apps/api/src/cache/cache.service.ts`                                | **not backed up** (persistence is disabled)              | never                   |
| Object storage (loopback `59000` in development)    | private bucket `saas-local-private` by default; keys inside the `platform` namespace | API server-side only, with dedicated credentials                             | infrastructure-level, not by application code            | never                   |
| Logs                                                | structured JSON on stdout, redacted                                                  | the process's standard stream; collection is a deployment concern            | outside this repository                                  | never                   |
| Metrics                                             | in-process counters, exposed through the diagnostics endpoint only                   | API process                                                                  | none (reset with the process)                            | never                   |

## PostgreSQL (system of record for platform metadata)

One database named `saas`, created by Compose with `POSTGRES_DB: saas`. In development it is published
on `127.0.0.1:55832`; in any remote environment configuration validation requires TLS
(`DATABASE_SSL` must be `true` outside development/test) and rejects administrative or superuser roles
in `DATABASE_URL`.

Two roles, created once by `infra/docker/postgres/init/01-init-roles.sh`:

| Role            | Purpose                                                                                | Rights                                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saas_migrator` | owns schema, runs DDL; used **only** by `pnpm db:migrate` via `MIGRATION_DATABASE_URL` | owns `public`, `usage, create` on `public`                                                                                                                     |
| `saas_app`      | runtime role for the API                                                               | `usage` on `public` plus `select, insert, update, delete` on tables (current and future via default privileges); **no** `CREATE`, no superuser, no `BYPASSRLS` |

Tables that exist today, and nothing else:

- `public.schema_migrations` — the migration ledger, created by
  `ensureMigrationsTable()` in `apps/api/src/database/migrations/runner.ts` with columns `version`
  (primary key), `name`, `checksum`, `applied_at`, `execution_ms`. A checksum mismatch means a
  previously applied file was edited, which fails the run instead of being recorded as done.
- `public.platform_metadata` — created by `apps/api/migrations/0001_platform_metadata.sql` with
  columns `key` (primary key), `value`, `updated_at`. It holds two bootstrap rows,
  `schema_bootstrap = phase-1` and `platform_display_name = SaaS Platform (foundation)`, and exists to
  prove the migration path and to give backup/restore verification a real row to assert on.

Migration execution rules that protect this data: plain `.sql` files named
`<version>_<snake_case_name>.sql`, applied in ascending numeric order; each file plus its ledger row
runs in one transaction; a session advisory lock (`MIGRATION_ADVISORY_LOCK_KEY`) serialises concurrent
deploys; the CLI refuses to touch a production database without `--allow-production`. The application
never migrates on boot — the runtime role has no DDL rights, so it could not.

## Redis (connectivity proof, not a store)

Configured in `compose.yaml` with `--requirepass`, `--appendonly no`, `--save ''`,
`--maxmemory 256mb`, and `--maxmemory-policy noeviction`. The consequences are deliberate:

- there is no persistence and no backup, so **anything written to Redis is treated as lost on restart**;
- the client (`apps/api/src/cache/cache.service.ts`) sets `keyPrefix` from `REDIS_KEY_PREFIX`
  (default `saas:`, validated to be a namespace ending in a colon), so every key this application
  writes is namespaced even if a host were ever shared;
- reconnection is bounded by `REDIS_MAX_RETRIES`, so an outage cannot become a reconnect storm;
- Phase 1 uses the client only for a `PING` readiness probe. No cache entry, lock, session, counter,
  or queue payload is written.

## Object storage (private, server-mediated)

The bucket is private and every access is server-side and authenticated. Credentials live in the API
process only (`STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`) and are never handed to a browser.
Whoever needs bytes gets a short-lived signed URL, never a bucket policy.

Key construction is centralised in `apps/api/src/storage/object-key.ts` and enforced on every read and
write by `StorageService`:

| Rule                                                                                                               | Enforcement                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Keys are `namespace/segment/...` under a fixed namespace                                                           | `buildObjectKey()`; the storage service pins `PLATFORM_NAMESPACE = 'platform'`                             |
| No traversal, absolute paths, backslashes, control characters, leading/trailing whitespace                         | `assertValidSegment()`, `assertKeyInNamespace()`                                                           |
| Namespace must be a lowercase slug (2–32 characters)                                                               | `assertValidNamespace()`                                                                                   |
| Key length ≤ 1024 characters and must start with `<namespace>/`                                                    | `assertKeyInNamespace()`                                                                                   |
| Content type from an allowlist (`text/plain`, `application/json`, `text/csv`, `application/pdf`), never a wildcard | `assertAllowedContentType()`                                                                               |
| Empty objects refused; size capped by `STORAGE_MAX_OBJECT_BYTES` (default 5 MiB)                                   | `putObject()`                                                                                              |
| Signed URLs clamped to at least 15 s and at most `STORAGE_SIGNED_URL_TTL_SECONDS` (default 60 s)                   | `getSignedDownloadUrl()`                                                                                   |
| Bucket creation only in development/test                                                                           | `ensureBucketExists()` behind `STORAGE_AUTO_CREATE_BUCKET`, which validation rejects in staging/production |

No upload endpoint exists in Phase 1, so no product object is stored today. The API touches storage to
prove the integration: a `HeadBucket` readiness probe, and at boot a bucket existence check when
auto-create is enabled.

## Logs

Structured JSON from pino (`apps/api/src/common/logging/create-logger.ts`). Every line carries
`service`, `version`, `environment`, and — when a request is in flight — the `requestId` resolved from
`AsyncLocalStorage` (`apps/api/src/common/logging/request-context.ts`). Human-readable output is used
only when the environment is `development`; `LOG_LEVEL` defaults to `info`.

Redaction is centralised in `apps/api/src/common/logging/redaction.ts` and censors to `[Redacted]`:
credentials and tokens (`password`, `token`, `apiKey`, `secret`, `authorization`, `cookie`, …), connection
material (`databaseUrl`/`DATABASE_URL`, `redisUrl`/`REDIS_URL`, `accessKeyId`,
`secretAccessKey`, `connectionString`, …), plus one level of nesting (`*.token`, `*.secret`, …). Adding
a loggable field never requires editing the policy; adding a _sensitive_ field does.

What is deliberately not logged: request bodies, query parameters, SQL parameter values (only the
first line of a statement, truncated to 200 characters, plus duration and row count), and raw driver
messages. Dependency failures are reduced to the sanitized strings in
`apps/api/src/common/dependency-error.ts` (for example `authentication failed`, `bucket not found`),
so a log or a readiness payload cannot carry a hostname, port, or bucket name.

## Prohibited

- **No Activepieces data in this repository's stores:** no Activepieces tables, migrations, Redis
  keys, credentials, bucket, or service definition. Its database, keyspace, and buckets belong to it.
- **No tenant or customer data yet:** no user, tenant, workspace, membership, template, billing, or
  usage table exists, and creating one in this phase would imply functionality that does not exist.
- **No secrets in objects or logs:** credentials, tokens, connection strings, and private keys are
  never written to an object, never logged (the redaction list is the only place to declare them), and
  never returned in an HTTP response — the response schemas in `packages/contracts/src/index.ts`
  contain no hosts or credentials by contract.
- **No customer or session data in Redis:** it has neither persistence nor backup, so it must never
  become a system of record.
- **No cross-environment sharing:** development, test, staging, and production each get their own
  database, Redis credentials, bucket, and secrets ([ADR-0004](../adr/0004-deployment-provider-and-environments.md)).
- **No direct `process.env` reads in the API's request path:** `parseEnvironment()` is the only runtime
  validator and everything else receives the immutable `APP_CONFIG` value. The migration CLI is the
  documented exception — it reads `MIGRATION_DATABASE_URL` itself so DDL never uses a runtime token.
- **No shared storage with Activepieces:** not a database, not a Redis instance, not a bucket — the
  only future channel is the adapter over supported APIs.

## Inspecting state today

Schema changes are applied by an explicit release step, so the data in this database is entirely
deterministic: two bootstrap rows plus the ledger. Use the read-only paths that exist:

```
pnpm db:status     # applied / pending / modified migrations for the local database
pnpm infra:status  # container health for PostgreSQL, Redis, and object storage
```

Restore is proven locally by `pnpm db:restore`, which refuses to run against a protected database
name, requires `--confirm-target` to match `--database`, verifies the artifact's SHA-256 against its
manifest, and refuses a target that already exists.

## Related documents

- [ADR-0002 — data and storage boundaries](../adr/0002-data-and-storage-boundaries.md)
- [System overview](system-overview.md)
- [Repository structure](repository-structure.md)
- [Environment variables](../development/environment-variables.md)
