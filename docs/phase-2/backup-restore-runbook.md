# Backup and restore runbook

A backup is not proven until a restore has succeeded. This runbook covers both, the
two-part nature of Activepieces recovery, and the guards that stop an unusable
restore from being reported as a success.

## What a complete backup consists of

| Part                   | Contents                                                                         | Where                                                                   | If lost                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 1. PostgreSQL dump     | projects, flows, versions, runs, users, connections (encrypted), permanent files | `artifacts/activepieces-backups/<stamp>/activepieces.dump`              | Everything                                                                                                                |
| 2. `AP_ENCRYPTION_KEY` | the key that makes stored connections readable                                   | `infra/activepieces/.env` (secret manager in real environments)         | Every stored connection becomes undecryptable — a restore produces a platform that cannot run a single authenticated flow |
| 3. Object storage      | run logs, step files, webhook payloads, flow bundles                             | bucket `activepieces-local-private` / volume `activepieces-object-data` | Execution history and stored files; the platform still runs                                                               |

**The dump alone is not a backup.** Both scripts say so in their output, the manifest
says so in `notes`, and the restore prints it every run.

## Take a backup

```bash
pnpm ap:backup
```

What it does:

1. Refuses to proceed if the database reports 0 tables ("refusing to record an empty
   backup as a success").
2. Streams `pg_dump --format=custom` **to disk** (not into memory — a real platform's
   dump was 395 MB because it carries piece metadata).
3. Hashes the archive with SHA-256 by streaming.
4. Copies the archive into the database container and verifies it with
   `pg_restore --list`. An archive that cannot be listed is deleted and the command
   fails.
5. Writes `manifest.json` with the release, image digest, database, byte size,
   SHA-256, TOC entry count, public table count, and a **fingerprint** of
   `AP_ENCRYPTION_KEY` (first 16 hex of its SHA-256) — never the key.

Observed on this deployment:

```
✔ backup written to artifacts/activepieces-backups/2026-12-15T09-19-47-181Z/activepieces.dump
  bytes           36322883
  sha256          <64 hex>
  toc entries     631
  tables          95
  key fingerprint <16 hex>
```

Size varies with history: 36 MB on a fresh platform, 395 MB after a full piece
catalog sync and accumulated runs. Plan disk accordingly.

## Verify a backup (this is the part people skip)

```bash
pnpm ap:restore
```

It restores into a **throwaway** database and proves it:

1. Picks the newest backup (or `--from <dir>`), verifies SHA-256 against the manifest.
2. Compares the manifest's key fingerprint with the current `AP_ENCRYPTION_KEY` and
   **refuses to continue if they differ** ("Restoring would leave every stored
   connection undecryptable").
3. Creates `ap_restore_check_<stamp>` owned by the application role — never the live
   database; the script refuses if that name would collide with the live one.
4. Runs `pg_restore --no-privileges --exit-on-error` against that database.
5. Verifies: table count ≥ the backed-up count, the `vector` extension present, row
   counts for `project`, `flow`, `flow_version`, `flow_run`, `user`, `platform`,
   `connection`, `piece_metadata`, `flag`, and — the point of the exercise — that the
   **unprivileged application role** can read the restored data.
6. Drops the throwaway database and lists what remains, unless `--keep`.

Observed:

```
  public tables      95 (backup recorded 95)
  pgvector extension present
  project            N row(s)
  ...
  as "ap_app"        read N project row(s)
  restore duration   ~37 s
✔ restored successfully and verified
  dropped the throwaway database "ap_restore_check_..."
```

Use `--keep` when investigating a real incident; the throwaway database is left in
place with a printed `dropdb` command.

## Restore a real environment (disaster recovery)

The scripts are deliberately incapable of destroying the live database. In a real
recovery you are the one who decides to replace it:

1. Stop app and worker (`pnpm ap:down`) — never restore under a running application.
2. Restore the object storage first (snapshot/volume/bucket copy).
3. Confirm `AP_ENCRYPTION_KEY` in the environment equals the backup's fingerprint
   (`pnpm ap:restore` proves this against the live `.env` before doing anything).
4. Drop and recreate the live database, then restore into it:
   ```bash
   docker compose -f infra/activepieces/compose.yaml exec -T postgres \
     createdb --username postgres --owner ap_app activepieces
   docker cp artifacts/activepieces-backups/<stamp>/activepieces.dump ap-postgres:/tmp/restore.dump
   docker compose -f infra/activepieces/compose.yaml exec -T postgres \
     pg_restore --username postgres --dbname activepieces --no-privileges --exit-on-error /tmp/restore.dump
   docker exec ap-postgres rm -f /tmp/restore.dump
   ```
5. Start the stack (`pnpm ap:up`). The app runs its own migrations and will bring the
   schema forward if the dump predates the running release.
6. Verify recovery the only way that counts: sign in, and run a flow to
   `SUCCEEDED`. Then run `pnpm ap:test` for the full suite.

**Why `docker cp` and not a pipe:** piping a multi-hundred-megabyte archive into
`docker compose exec -T` fails part-way on this host (`spawnSync docker EOF`). Both
scripts use the copy-then-restore form; use the same form by hand.

## Guards that were tested, not assumed

| Guard                                                                                                         | Test                    |
| ------------------------------------------------------------------------------------------------------------- | ----------------------- |
| A backup is produced and checksummed; the manifest records release, size, TOC entries and the key fingerprint | P2-DR-001               |
| The manifest identifies the key material without storing it                                                   | P2-DR-002               |
| The newest backup restores into a throwaway database, verified, then dropped                                  | P2-DR-003               |
| The restored data is readable by the **unprivileged** application role                                        | P2-DR-004               |
| A restore with the wrong encryption key is refused before anything is written                                 | P2-DR-005               |
| A corrupted archive is refused by the checksum guard                                                          | P2-DR-006               |
| The scripts never touch a SaaS database                                                                       | P2-DR-001 (second case) |

## Retention and schedule

Not automated in this phase. Required for a real environment:

- daily `pnpm ap:backup`, 30-day retention, off-host storage;
- object storage snapshot on the same schedule (a dump without the bucket is a
  partial recovery);
- `AP_ENCRYPTION_KEY` in the secret manager, backed up separately from the database
  — the two together are the recovery, and storing them together defeats the point;
- a **restore drill at least quarterly**, recorded with its date, because a backup
  pipeline rots silently while every artefact still looks fine.
