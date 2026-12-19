# Backup and restore

A backup is not proven until a restore has succeeded. This document describes the Phase 1 procedure,
what it does and does not cover, and the evidence required to claim it works.

## What is backed up in Phase 1

| Item                            | Covered                 | Notes                                                                                                                                                                                                                      |
| ------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SaaS PostgreSQL schema and data | **Yes**                 | `pg_dump` custom format, compressed, verified on creation                                                                                                                                                                  |
| Infrastructure configuration    | **Yes**                 | Everything is version-controlled (`compose.yaml`, `infra/**`, `.env.example`)                                                                                                                                              |
| Object storage contents         | **Yes** (local storage) | `pnpm ops:backup-objects`; backup, restore and readback proven on local storage. A real R2/production bucket has not been exercised; staging/production must also use bucket versioning + lifecycle rules (see the matrix) |
| Redis                           | **No**                  | Redis holds no durable business state in Phase 1 (persistence disabled, `noeviction`)                                                                                                                                      |
| Secrets                         | **Never**               | Secrets live in a secret store and are excluded from every backup and artifact                                                                                                                                             |

## Create a backup

There are two mechanisms, because a developer's laptop and a release pipeline need
different ones. Both write a custom-format archive plus a manifest, and both verify
the archive with `pg_restore --list` before reporting success.

| Mechanism                    | Command                                | Connects to                                            | Used by             |
| ---------------------------- | -------------------------------------- | ------------------------------------------------------ | ------------------- |
| Inside the compose container | `pnpm db:backup`                       | the local `postgres` service via `docker compose exec` | a developer         |
| Over a connection URL        | `node infra/scripts/backup-db-url.mjs` | any reachable PostgreSQL, e.g. a managed staging DB    | the deploy pipeline |

### Local (compose) database

```powershell
pnpm db:backup
```

Optional flags: `--database <name>` (default `saas`) and `--output <path>` (default
`artifacts/backups/saas-<timestamp>.dump`).

What the script actually does:

1. Refuses to run when `NODE_ENV=production` — it backs up the **local compose** database only.
   Remote databases use `infra/scripts/backup-db-url.mjs` (below).
2. Runs `pg_dump --format=custom --compress=9 --no-owner` **inside the container** as `saas_migrator`,
   so no credential or file leaves the container boundary and ownership stays environment-specific.
3. Refuses to write an empty archive (a meaningless "success").
4. Verifies the produced archive is readable with `pg_restore --list` **before** reporting success.
5. Writes a manifest next to the archive: file name, size, SHA-256, archive object count, server
   version, format, and an explicit note that local artifacts are unencrypted.

Output looks like:

```
Backup written:  artifacts/backups/saas-2026-01-05T09-12-33-123Z.dump
Size:            16384 bytes
SHA-256:         6f1c…  (64 hex characters)
Archive objects: 12
```

`artifacts/backups/` is git-ignored.

### Staging / production database (over a URL)

A release pipeline runs on a runner with no compose project, so it dumps
client-side against the managed database URL:

```bash
# staging workflow
BACKUP_DATABASE_URL="$STAGING_MIGRATION_DATABASE_URL" \
BACKUP_LABEL=staging \
  node infra/scripts/backup-db-url.mjs

# production workflow (both conditions are required)
NODE_ENV=production BACKUP_DATABASE_URL="$PRODUCTION_MIGRATION_DATABASE_URL" \
BACKUP_LABEL=production \
  node infra/scripts/backup-db-url.mjs --allow-production
```

If `pg_dump` is not on PATH and the target is local, the script falls back to `docker exec` in the `saas-postgres` container (override with `BACKUP_DOCKER_CONTAINER`); output, manifest and checksum are the same.

What this script guarantees:

1. **The password never appears in argv or a log line.** It is parsed out of the URL and passed to
   `pg_dump` through `PGPASSWORD`; the printed target is masked (`postgres://user@host:port/db`).
2. **A remote target must use TLS.** A non-local host with no `sslmode`, or with `sslmode=disable`,
   is refused rather than silently sending credentials in clear text.
3. **A production backup needs two deliberate signals:** `NODE_ENV=production` _and_
   `--allow-production`.
4. **`pg_dump` must exist and match the server major version.** The script checks for it and explains
   how to install the matching client; it also requires `pg_restore` so the archive can be verified.
5. **The archive is verified before it is trusted:** it is written to a `.partial` file, checked to be
   non-empty, read back with `pg_restore --list` (at least one object required), and only then renamed
   and given a manifest with its SHA-256, size, object count, client version, and TLS mode.

Because the connection is client-side, the same script works against any provider that exposes
PostgreSQL — it is not tied to the compose setup and it is not a placeholder.

## Prove the restore

```powershell
pnpm db:restore -- --input artifacts/backups/saas-2026-01-05T09-12-33-123Z.dump `
                --database saas_restore_check `
                --confirm-target saas_restore_check
```

Guards, each of which fails the command rather than proceeding:

| Guard                                                                                                 | Reason                                            |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `NODE_ENV=production` → refuse                                                                        | Restore verification must never target production |
| Protected names (`saas`, `postgres`, `template0`, `template1`) or any name containing `prod` → refuse | A typo cannot overwrite the live database         |
| `--confirm-target` must equal `--database` → refuse otherwise                                         | Forces the operator to name the target twice      |
| Target database already exists → refuse                                                               | Guarantees a **fresh** target every run           |
| Artifact SHA-256 differs from its manifest → refuse                                                   | A corrupted or modified backup is not restorable  |
| Missing manifest → refuse before creating anything, unless `--no-manifest` is passed (warns)          | An unverified archive is never restored silently  |
| Missing input file, or an empty one → refuse                                                          | No silent no-op                                   |

Then it creates the target database owned by `saas_migrator` **as the local bootstrap superuser**
(RESTORE_ADMIN_ROLE, defaulting to POSTGRES_USER), because the migrator role is deliberately

ocreatedb — creating a scratch database is a recovery-operator action, not a migration action.
Staging and production restores must set RESTORE_ADMIN_ROLE to a dedicated recovery role that has
CREATEDB and is used only for this procedure. It then restores with
`pg_restore --no-owner --exit-on-error`, **re-applies the runtime grants** to `saas_app` (privileges
are part of provisioning, not of the data), and verifies:

```
Restore verification:
  public tables:        2
  applied migrations:   1
  platform_metadata:    2 row(s)
  schema_bootstrap:     phase-1
```

The command fails if no migration is applied or if `schema_bootstrap` is not `phase-1`.

## Clean up the throwaway database

```powershell
docker compose exec postgres dropdb --username postgres saas_restore_check
```

Only do this for a database created by the restore script; never for `saas`.

## Staging and production expectations

Phase 1 defines the contract; the provider is not selected yet (ADR-0004), so nothing below is
provisioned or claimed as done:

| Requirement    | Target                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| Mechanism      | Managed automated backups **plus** a logical dump before every migration                                    |
| Frequency      | Nightly, plus before each release migration                                                                 |
| Retention      | 30 days (staging), 90 days minimum (production) — **owner approval required**                               |
| Encryption     | Encryption at rest by the provider; encryption in transit; no local unencrypted artifacts for customer data |
| Access control | Backup storage restricted to the operations role; restoring to production is a separately approved action   |
| Verification   | A restore drill into a disposable instance on a documented cadence; the drill is recorded                   |
| RPO / RTO      | **Not invented.** The owner must set them; they determine frequency and retention                           |
| Monitoring     | Backup success/failure alerts to the on-call channel; a missing backup is treated as an incident            |

## Object storage backup

`pnpm ops:backup-objects` copies every object of the configured `STORAGE_BUCKET` to
`artifacts/object-backups/objects-<UTC timestamp>/` with a `manifest.json` (key, size, SHA-256,
totals). `pnpm ops:restore-objects -- [--from <dir>] [--keep]` verifies every file against the
manifest, restores into a disposable `restore-check-<timestamp>` bucket (never the live bucket),
reads each object back, prints counts and durations, and deletes the bucket unless `--keep`.
`pnpm ops:backup-status` also reports the newest object backup and prints `NO_BACKUP objects` when
none exists.

## Known limitations (Phase 1)

1. Local artifacts are **unencrypted**, because they contain only disposable development data. This is
   recorded in each manifest and must not be copied to a system holding real data.
2. Redis is not part of the local backup set, by design. Object storage has its own backup (above).
3. The restore script targets only the local compose PostgreSQL instance; a remote restore path is
   provider-specific and does not exist yet.
4. There is no scheduled backup job yet — Phase 1 proves the mechanism and the guardrails, and CI runs
   the same commands (`.github/workflows/ci.yml`, `integration` job) so the procedure cannot rot.

## Evidence

The executed commands, target database name, verification output, and timestamps of the Phase 1
restore proof are recorded in `docs/phase-reports/phase-1-completion-report.md`, section 7.
