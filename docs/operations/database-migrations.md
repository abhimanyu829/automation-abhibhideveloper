# Database migrations

Migrations are explicit, ordered, checksummed, and never run at application boot. The runner is small
enough to read in one sitting (`apps/api/src/database/migrations/runner.ts`) and was chosen over an ORM
migration tool on purpose (ADR-0005).

## Who runs what

| Role            | Used by                                                     | Privileges                          |
| --------------- | ----------------------------------------------------------- | ----------------------------------- |
| `saas_migrator` | `pnpm db:migrate`, `pnpm db:status`, backup/restore scripts | owns `public`; DDL; no superuser    |
| `saas_app`      | the running API (`DATABASE_URL`)                            | DML only; no `CREATE`, no ownership |

The API never reads `MIGRATION_DATABASE_URL`. A compromised application process therefore cannot
alter the schema.

## Daily commands

```powershell
pnpm db:status            # apply nothing; report applied / pending / mismatched
pnpm db:migrate           # apply pending migrations, in filename order
```

Both commands:

- load `.env` (so `MIGRATION_DATABASE_URL` is used, with a warning if it is missing and
  `DATABASE_URL` is used instead),
- print a credential-free target line such as `Target: postgres://127.0.0.1:55832/saas`,
- exit non-zero on failure with a message that contains no secret.

Running `pnpm db:migrate` twice is safe and is asserted by the integration suite: the second run
reports `No pending migrations` and applies nothing.

## Where migrations live

```
apps/api/migrations/
  0001_platform_metadata.sql      # Phase 1: infrastructure metadata only
```

Files are sorted by name and must be immutable once applied. Phase 1 intentionally contains no
business schema — no users, tenants, billing, templates, or workflows. Those arrive in their own
phases with their own migrations.

## What the runner guarantees

1. **Ordering and determinism.** Filename order, one file at a time, each file inside its own
   transaction.
2. **A durable ledger.** `public.schema_migrations` records `version`, `name`, `checksum`,
   `applied_at`, and duration.
3. **Integrity.** Each file's SHA-256 is stored. Editing a file that was already applied makes
   `db:status` report a mismatch and `db:migrate` refuse rather than silently diverge. Recovery: add a
   new migration that corrects the schema, and reset a disposable local database.
4. **Concurrency safety.** Execution is serialised by the PostgreSQL advisory lock `2024050101`, so
   two replicas or a developer and CI cannot apply the same migration twice.
5. **No automatic execution.** Application startup never migrates. A release applies migrations as a
   separate, ordered step (`.github/workflows/deploy-staging.yml` → `migrate` job).
6. **A production guard.** With `NODE_ENV=production` the CLI refuses to run without
   `--allow-production`, because a production migration requires a verified backup
   first. Both conditions are required — the environment variable alone is not
   accepted, so an accidental `pnpm db:migrate` on a production shell stops:

   ```powershell
   $env:NODE_ENV = 'production'
   pnpm db:migrate:production   # = migrate.ts up --allow-production
   ```

   The release pipelines use exactly that script
   (`.github/workflows/deploy-production.yml`, job `migrate`).

## Adding a migration (development)

1. Create `apps/api/migrations/NNNN_lower_case_description.sql` with the next number.
2. Write idempotent-where-possible SQL. Use `create table if not exists` for new infrastructure
   tables; use explicit `alter` statements for existing ones, and never edit a file that has been
   applied anywhere.
3. Run `pnpm db:status` (should list it as pending), then `pnpm db:migrate`.
4. Verify with `pnpm db:status` (pending: 0) and by querying the table as the **runtime** role, which
   is what proves that the default privileges from `infra/docker/postgres/init/01-init-roles.sh` are
   correct.
5. Add or extend an integration test that asserts the resulting schema state.

## Release procedure (staging, production)

1. Take a backup and confirm `pg_restore --list` can read it
   (`docs/operations/backup-and-restore.md`). In CI this is the `pre-migration-backup` /
   `Take a backup before migrating` step.
2. `pnpm db:status` — review exactly what will be applied.
3. Apply once, under the concurrency lock: `pnpm db:migrate` (production additionally requires
   `--allow-production`).
4. Roll out the application replicas **after** the migration succeeds.
5. Verify readiness: `GET /api/v1/health/ready` must report `ready` with all three dependencies `ok`.

## Failure behaviour

| Failure                               | What happens                                                                                                                              | What to do                                                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| SQL error inside a file               | That file's transaction rolls back, the run stops, exit code 1, message contains the file name and the database error but no credentials. | Fix forward with a new migration; do not edit the applied file.                                                                 |
| Checksum mismatch                     | `db:status` exits 1 listing the mismatched version. `db:migrate` refuses to run.                                                          | Because the applied SQL no longer matches, restore the database from a verified backup or reset a disposable local environment. |
| Advisory lock held by another session | The run waits, then fails with a timeout instead of applying a duplicate.                                                                 | Find and finish the other run, then retry.                                                                                      |
| Connection failure / wrong role       | Fails before applying anything, with a masked target line.                                                                                | Check `MIGRATION_DATABASE_URL`, container health, and TLS settings for a remote database.                                       |
| Partially applied release             | The ledger records exactly which files committed, so a re-run continues from the first pending file.                                      | Re-run `pnpm db:migrate` after the cause is fixed.                                                                              |

## Rollback limitations

Migrations are **forward-only**. Rolling an application back while the schema is ahead is supported
only when the change is additive (expand/contract): add columns/tables first, keep the old application
compatible, and remove the old shape in a later release. A destructive rollback requires a
verified backup and explicit approval — see `docs/operations/rollback.md` and
`docs/operations/backup-and-restore.md`.

## Inspecting state

```powershell
pnpm db:status
docker compose exec postgres psql --username saas_migrator --dbname saas -c "select version, name, applied_at from schema_migrations order by version;"
docker compose exec postgres psql --username saas_migrator --dbname saas -c "\dt"
```

The Phase 1 ledger contains exactly one row after a successful setup (`0001_platform_metadata`).
