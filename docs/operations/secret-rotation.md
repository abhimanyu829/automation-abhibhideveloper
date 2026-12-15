# Secret rotation runbook

> **Reality check first.** Every credential in this repository is a **disposable local development
> value** documented in `.env.example`. No staging or production environment exists, no secret manager
> has been selected (ADR-0004), and no real customer credential is stored anywhere in this tree. The
> rotation procedures below are therefore the local procedures that have been designed and the
> staging/production procedure that must be adopted the day a secret store exists — section 5 is a
> contract, not an executed drill.

## 1. What counts as a secret in Phase 1

| Value                              | Variable                                                       | Consumed by                                    | Lives in             |
| ---------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- | -------------------- |
| PostgreSQL superuser password      | `POSTGRES_SUPERUSER_PASSWORD`                                  | the container's first-time initialisation      | `.env` (git-ignored) |
| PostgreSQL migration role password | `SAAS_MIGRATOR_PASSWORD`, embedded in `MIGRATION_DATABASE_URL` | `pnpm db:migrate`, `pnpm db:status`            | `.env` (git-ignored) |
| PostgreSQL runtime role password   | `SAAS_APP_PASSWORD`, embedded in `DATABASE_URL`                | the API process                                | `.env` (git-ignored) |
| Redis password                     | `SAAS_REDIS_PASSWORD`, embedded in `REDIS_URL`                 | Redis server (via `--requirepass`) and the API | `.env` (git-ignored) |
| Object-storage key pair            | `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`           | the storage container and the API client       | `.env` (git-ignored) |

Rules that hold for every row:

1. `.env` is git-ignored and must stay that way; `.env.example` contains only disposable example
   values. `P1-REP-010` fails if a populated environment file becomes tracked.
2. A password that appears in a database URL must be rotated in **both** places — the URL and the
   role — or the application keeps failing to authenticate with the old value.
3. Rotating a credential is finished only when the verification in section 4 passes; a rotation that
   was not verified is an outage waiting for the next restart.
4. Nothing in Phase 1 needs a secret in a browser bundle. `NEXT_PUBLIC_*` values are public by
   definition; `P1-WEB-010` asserts no secret is embedded in the generated assets.

## 2. Prepare

```powershell
# Confirm what is configured without printing any value.
Select-String -Path .env -Pattern '^[A-Z_]+=' | ForEach-Object { ($_.Line -split '=')[0] }

# Confirm the stack is healthy before touching it, so a later failure is attributable.
pnpm infra:status
```

Generate a replacement value without echoing it into shell history:

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

Paste the value directly into `.env` with a text editor. Do not paste it into a command line: the
line would be recorded in the shell history and visible to other processes.

## 3. Local rotation procedures

### 3.1 PostgreSQL runtime role (`saas_app`)

The role is created by `infra/docker/postgres/init/01-init-roles.sh`, which PostgreSQL runs **only when
the data volume is first created**. Changing `.env` alone therefore does nothing on an existing volume:
the role keeps its old password until it is altered.

```powershell
# 1. Update SAAS_APP_PASSWORD and the password inside DATABASE_URL in .env.

# 2. Re-apply the same idempotent script inside the running container. It reads the
#    new password from the container environment (compose passes it from .env) and
#    re-synchronises the password plus every grant.
docker compose exec -T postgres sh /docker-entrypoint-initdb.d/01-init-roles.sh

# 3. Restart the API so it reconnects with the new URL.
pnpm dev:api
```

The script is safe to re-run: it creates the roles only when absent, always re-issues
`alter role … login password …` with the least-privilege attributes, and re-applies the ownership and
`create`-privilege split. If you prefer not to run it, the equivalent single statement is:

```powershell
docker compose exec -T postgres psql -U postgres -d saas -c "alter role saas_app login password 'REPLACE_ME'"
```

### 3.2 PostgreSQL migration role (`saas_migrator`)

Identical procedure with `SAAS_MIGRATOR_PASSWORD` and the password inside `MIGRATION_DATABASE_URL`.
Nothing else changes: the role still owns the schema, and the runtime role still cannot alter it.

### 3.3 PostgreSQL superuser (`postgres`)

The superuser is used only to initialise the cluster. The container reads `POSTGRES_PASSWORD` on every
start, but on an existing volume it does not change the stored password, so rotate it explicitly:

```powershell
docker compose exec -T postgres psql -U postgres -d postgres -c "alter role postgres password 'REPLACE_ME'"
# then update POSTGRES_SUPERUSER_PASSWORD in .env
```

Nothing in the application uses this role; do not put it in `DATABASE_URL` or `MIGRATION_DATABASE_URL`.

### 3.4 Redis password

The password is a `redis-server --requirepass` argument, so a new value only takes effect when the
process is recreated:

```powershell
# 1. Update SAAS_REDIS_PASSWORD and the password inside REDIS_URL in .env.
# 2. Recreate the service with the new command line (data is disposable by design).
docker compose up -d --force-recreate redis
# 3. Restart the API.
pnpm dev:api
```

Redis holds no durable business state in Phase 1 (`--appendonly no`, `--save ''`), so recreating it
loses nothing an operator needs to keep. A job queue in a later phase makes this procedure stricter.

### 3.5 Object-storage key pair

`ROOT_ACCESS_KEY` / `ROOT_SECRET_KEY` are read when the storage container starts:

```powershell
# 1. Update STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY in .env.
# 2. Recreate the service; the object volume is untouched.
docker compose up -d --force-recreate object-storage
# 3. Restart the API so its S3 client picks up the new pair.
pnpm dev:api
```

Objects written under the previous key pair remain in `saas-platform-object-data` and stay readable:
the key pair authenticates a caller, it does not encrypt the data.

## 4. Verify the rotation (required — do not skip)

```powershell
pnpm infra:status                                    # every service reports healthy
pnpm db:status                                       # connects as saas_migrator, lists applied migrations
pnpm test:integration                                # exercises PostgreSQL, Redis, and storage through the API
curl.exe -s http://127.0.0.1:3001/api/v1/health/ready # status: ready, all dependencies "ok"
```

Expected: `pnpm db:status` exits 0 with `pending: 0`, the integration suite passes, and readiness reports
`ready` with `database`, `redis`, and `storage` all `ok`. If readiness reports
`error: password authentication failed`, the URL and the role disagree — go back to section 3.

**Never** respond to a failed rotation with `pnpm infra:reset -- --yes`: that deletes the local volumes
(which is not a rotation, and destroys the data the credential protects). Fix the value instead.

## 5. Staging and production rotation (contract, not yet executable)

No staging or production environment exists. When one exists, rotation must follow this shape, and this
section must be rewritten with the real secret-store names:

1. The secret lives in the secret manager under a per-environment, per-service path — never in a
   workflow file, an image, or `.env`.
2. Rotate by writing a **new** secret version, not by editing the current one in place.
3. Apply the new version to the migration role first, run the migration step, then roll the
   application to pick up the runtime credential. Two credentials may be valid during the overlap.
4. Verify with the same evidence as section 4 against the staging URL, and record the rotation with the
   operator, timestamp, affected secret path, and verification output.
5. Revoke the old version after a verified success. A credential that appeared in a log or in Git
   history must be revoked even if it looks harmless (`SECURITY.md`).
6. Production rotation requires a verified backup and the same approval path as a production
   deployment (`docs/operations/backup-and-restore.md`, `docs/operations/staging-deployment.md`).

## 6. What rotation does not do here

- There is no session, token, or cookie to invalidate: Phase 1 has **no authentication**, so nothing is
  revoked beyond the password itself.
- Rotation does not re-encrypt data. Encryption at rest is the storage layer's job; in Phase 1 the
  database and object storage run locally in plaintext on the developer's disk, which is why they hold
  no customer data.
- Rotation does not change the schema, the bucket, or the key prefix — only the credential.

## 7. Related documents

- [Backup and restore](backup-and-restore.md)
- [Health checks, logs, and request correlation](health-and-logs.md)
- [Dependency outage response](dependency-outage.md)
- [Environment matrix](../architecture/environment-matrix.md)
- [Phase 1 security baseline](../security/phase-1-security-baseline.md)
