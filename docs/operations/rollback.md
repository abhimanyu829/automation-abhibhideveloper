# Rollback runbook

> **Reality check first.** No application release has ever been rolled out —
> staging and production are unprovisioned and the deployment workflows end in a
> placeholder that exits 1 (see `docs/operations/staging-deployment.md`). The
> procedure below is the contract to follow the day a rollout mechanism exists; it
> has never been executed against a real environment.

Rollback here means **redeploying a previously published, immutable image tag**.
It does not mean rebuilding code, and it does not mean undoing a database
migration.

## 1. Ground rules

1. Roll back with `docker pull` plus a redeploy of an existing tag. **Never**
   `docker build` during a rollback: a build from `main` produces a _new_ artifact
   and defeats the purpose.
2. `saas-api` and `saas-web` share one tag (the commit SHA). Roll both back
   together — the web bundle is compiled with a fixed
   `NEXT_PUBLIC_API_BASE_URL`/`NEXT_PUBLIC_APP_ENV` and parses API responses with
   the schemas shipped beside it, so a mixed-tag pair is untested.
3. Migrations are **forward-only**: the database keeps whatever schema the failed
   release applied, and the rolled-back code must work with it (section 3).
4. Rollback is a decision made from the readiness probe and the error rate, with
   evidence captured before and after — not from a hunch.

## 2. Decide: application rollback, forward fix, or database restore

| Symptom                                                                       | Correct action                                                                           |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Readiness fails / 5xx spike right after a release that contained no migration | Application rollback (section 4)                                                         |
| Failure caused by a dependency outage (readiness `error: connection refused`) | Fix or wait for the dependency; rollback changes nothing                                 |
| Release contained a migration the previous code cannot tolerate               | **No blind rollback**: forward-fix with a new migration, or restore a backup (section 5) |
| Data corruption, wrong rows written, destructive operation executed           | Restore, not rollback — `docs/operations/backup-and-restore.md`                          |
| Performance regression only, no errors                                        | Prefer forward-fix; rollback is for correctness and availability                         |

Whenever the fix is "put the data back", stop and use
`docs/operations/backup-and-restore.md`; an application rollback only changes
which code runs.

## 3. Database compatibility rule (forward-only migrations)

Migrations live in `apps/api/migrations` and are applied by `pnpm db:migrate`
(`apps/api/src/database/cli/migrate.ts`). The runner records `version`, `name`,
`checksum`, and `execution_ms` in `schema_migrations`, applies each file in its own
transaction under a PostgreSQL advisory lock, refuses to continue when an
already-applied file was modified, and has no `down`/`revert` command at all.

Two consequences:

1. A rollback leaves the database at the newest applied schema. The old code must
   tolerate columns/tables/indexes it does not know about — additive changes are
   safe, removals are not.
2. The `migrate` job checks out the **dispatched ref (normally `main`)**, not the
   `image_tag` you asked to deploy, so re-dispatching with an older tag still
   applies the _newest_ migration files. Expect `pnpm db:status` →
   `Pending migrations: 0` and `pnpm db:migrate` → `No pending migrations.` If it
   reports pending migrations during a rollback, abort.

**Expand / contract** keeps a rollback window open:

| Step                        | Migration                                            | Code                                                   |
| --------------------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| 1. Expand                   | Additive only: nullable column, new table, new index | Code writes both shapes, reads the old one             |
| 2. Backfill                 | Data-only migration or job                           | Still compatible with the release you may roll back to |
| 3. Contract (later release) | Drop the old column/table/default                    | Only when no supported release needs it                |

Rules: never combine "stop using" and "drop" in one release; never add a
`not null` column without a default in one step; keep additive migrations
idempotent (`if not exists`), as `0001_platform_metadata.sql` does.

## 4. Application rollback procedure

1. Identify the last known-good tag: the commit SHA recorded in the release log
   when that release succeeded, otherwise the SHA of the last release whose
   `smoke` probe passed.
2. Prove both images still resolve (immutable tags are a prerequisite; a tag that
   was overwritten is an incident, not a rollback):

   ```powershell
   docker pull "<registry>/saas-api:<previous-sha>"
   docker pull "<registry>/saas-web:<previous-sha>"
   ```

3. Stop writing: freeze the affected flow before redeploying.
4. Dispatch **Deploy staging** (Actions → Deploy staging → Run workflow) with
   `image_tag` = `<previous-sha>`; the input is required on manual dispatch, while
   the `push` trigger always tags with `GITHUB_SHA`.
5. Expect `preflight` → `build-and-push` → `migrate` (backup, `db:status`,
   `db:migrate` with zero pending) → `deploy` → `smoke`. **Before the first real
   rollback, `build-and-push` must skip the build/push when the requested tag
   already exists**: as committed it checks out the dispatched ref and pushes that
   _current_ code under `image_tag`, silently overwriting the old tag. Until that
   guard exists, redeploy the already-pulled images from the platform side instead
   of dispatching this workflow.
6. `smoke` must pass (`https://<api-host>/api/v1/health/ready`, 10 attempts). If
   it does not, escalate: two failing releases in a row is a database or
   infrastructure problem, not a code problem — see section 5.
7. Verify per section 6, then record from-tag, to-tag, reason, operator,
   timestamps, and the request ids of the failing requests.

## 5. Destructive database actions — forbidden without an approved backup

- No manual `drop`, `truncate`, or `alter` against a live database to "undo" a
  migration. The schema is forward-only; undo it with a new migration.
- **No restore into the live database as an ad-hoc rollback.** The only restore
  tool in the repository, `infra/scripts/restore-db.mjs`, refuses to run with
  `NODE_ENV=production`, refuses protected names (`saas`, `postgres`, `template0`,
  `template1`), refuses any name containing `prod`, requires `--confirm-target` to
  equal `--database`, refuses an already-existing target, and verifies the
  artifact's SHA-256 against its manifest before restoring.
- A restore that overwrites live data requires all of: a verified backup
  (`*.dump` + `*.manifest.json` with a matching SHA-256), written owner approval,
  and a maintenance window — see `docs/operations/backup-and-restore.md`.
- `pnpm infra:reset -- --yes` is a **local** data-destroying command and is never
  part of a rollback in any environment.

Local rehearsal of the guarded restore path (throwaway database, never `saas`):

```powershell
pnpm db:backup
pnpm db:restore -- --input artifacts/backups/<file>.dump --database saas_restore_check --confirm-target saas_restore_check
```

That rehearses _restore verification_; it is not a rollback mechanism.

## 6. Verification after a rollback

1. Readiness is 200 with every dependency `ok`:
   `curl.exe -s "https://<api-host>/api/v1/health/ready"`.
2. Liveness answers 200 with `"status":"ok"`. `version` comes from the platform's
   `APP_VERSION`, not from the image, so it identifies the release only if the
   platform sets `APP_VERSION` to the release SHA; otherwise confirm the tag or
   digest at the platform.
3. `/api/v1/docs-json` returns 404 in staging (docs stay disabled there) — not a
   signal, and never enable it "to check".
4. Diagnostics is off in staging too (`ENABLE_DIAGNOSTICS` must be false), so use
   the platform's error-rate/latency metrics; locally compare `pnpm infra:status`
   with the `* probe failed` log lines.
5. Re-run the exact user flow that failed, with the request id from the failing
   response, and confirm no new log line appears for it
   (`docs/operations/health-and-logs.md`).
6. Confirm the schema did not move: `pnpm db:status` reports
   `Pending migrations: 0` and the applied count matches the failed release's (a
   rollback never un-applies a migration).
7. Keep the rolled-back images and the pre-migration backup until the incident is
   closed; do not delete tags, volumes, or artifacts as "cleanup" mid-incident.

## 7. If the previous release cannot run against the current schema

Rollback is then unavailable and the fix is forward: write a new additive
migration that restores compatibility (re-add the dropped column or table, restore
the old default), deploy code that works with both shapes, and only then plan the
contract step for a later release. Never edit an already-applied migration to make
it "roll back" — the runner detects the checksum change and fails the job.

## 8. What exists today

- No deployed release, no registry holding immutable tags, no release history: the
  `deploy` job in both workflows is a placeholder that exits 1.
- The only immutable artifacts that can be produced today are local image builds:
  `pnpm images:build` creates `saas-api:local` and `saas-web:local`, which proves
  the build path, not a rollback path.
- The only rollback-adjacent operations that run end to end today are the guarded
  local backup/restore in section 5 and the migration integrity check in section 3.
