# Deployment runbook

Everything needed to bring Activepieces up, prove it is up, and take it down — plus
the failure modes that actually occurred while building this phase.

## Prerequisites

- Docker with Compose v2, ~4 GB free disk (the image alone is 2.5 GB) and 2+ GB RAM.
- Ports `8080`, `55833`, `56380`, `59001` free on `127.0.0.1`.
- Outbound internet **once**, for the image pull and the piece catalog sync.

## First run

```bash
pnpm ap:setup-env     # generate infra/activepieces/.env (secrets, never committed)
pnpm ap:up            # validate -> env -> infra -> bucket -> app+worker -> operator
pnpm ap:health        # must print 5 healthy services and HTTP 200
```

`pnpm ap:up` is the supported entry point. It is **ordered for a reason**:

| Step                                         | Why it must be in this position                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `validate-config.mjs`                        | Fails closed before anything starts: unsafe sandbox/egress values, SaaS resource reuse, inverted retention windows   |
| `setup-env.mjs`                              | Generates or verifies `.env`; prints lengths only, never values                                                      |
| `up -d --wait postgres redis object-storage` | Infrastructure first, so the app has dependencies                                                                    |
| `ensure-bucket.mjs`                          | **Activepieces validates the bucket at boot and does not create it.** Without this the app exits with `NoSuchBucket` |
| `up -d --wait` (app, worker)                 | The app runs its own TypeORM migrations on first boot (≈60–90 s)                                                     |
| `bootstrap-operator.mjs`                     | Creates the first (ADMIN) account and the validation project; idempotent                                             |

Then open <http://127.0.0.1:8080> and sign in with the operator from `.env`
(`AP_OPERATOR_EMAIL` / `AP_OPERATOR_PASSWORD`).

## Verify

```bash
pnpm ap:status        # container state
pnpm ap:health        # state + health endpoint + leak scan, exit 1 if degraded
pnpm ap:logs          # last 100 lines
pnpm ap:test          # the 90-case Phase 2 suite
```

A healthy deployment looks like:

```
  worker           running (healthy)
  app              running (healthy)
  object-storage   running (healthy)
  postgres         running (healthy)
  redis            running (healthy)
  /api/v1/health   HTTP 200
  body             {"status":"Healthy"}
✔ deployment is healthy
```

## Stop, restart, remove

| Goal                   | Command                                                                        | Data                                      |
| ---------------------- | ------------------------------------------------------------------------------ | ----------------------------------------- |
| Stop                   | `pnpm ap:down`                                                                 | volumes survive                           |
| Start again            | `pnpm ap:up`                                                                   | unchanged                                 |
| Recreate one service   | `docker compose -f infra/activepieces/compose.yaml up -d --force-recreate app` | unchanged                                 |
| **Destroy everything** | `docker compose -f infra/activepieces/compose.yaml down -v`                    | **wiped**: database, queue, bucket, cache |

`down -v` is the only command that loses data. After it, `.env` still holds the old
secrets; the database is re-initialised with whatever `.env` says at first boot, so
either keep `.env` or regenerate it **before** starting again (`ap:setup-env
--force`) — do not start with a stale `.env` and then change it.

## Failure modes seen in practice (and what they meant)

### 1. `container ap-postgres is unhealthy` — `invalid command \getenv`

The vendor's PostgreSQL image is `pgvector/pgvector:0.8.0-pg14`; its `psql` predates
`\getenv`. The init script uses backtick substitution instead. If this ever
returns: check `docker logs ap-postgres`.

If the init script fails on a partially created volume, the volume must be removed
before retrying:

```bash
docker compose -f infra/activepieces/compose.yaml down -v
```

The init script only runs on an **empty** data directory — it is not a re-run tool
for an existing database.

### 2. `container ap-app is unhealthy` — `NoSuchBucket`

```
NoSuchBucket: The specified bucket does not exist. BucketName: activepieces-local-private
    at validateEnvPropsOnStartup (server/api/src/app/helper/system-validator.ts:431)
```

The app validates S3 at boot and refuses to start without the bucket. Fix:

```bash
pnpm ap:bucket     # idempotent; prints "already exists" or "created"
```

`pnpm ap:up` already does this before starting the app — if you see this, the stack
was started by hand.

### 3. App healthy, worker healthy, UI fine — and **every run fails with `INTERNAL_ERROR`**

This is the dangerous one. Symptom: `docker logs activepieces-worker-1` shows

```
[TypeError: fetch failed] { [cause]: Fs [SSRFBlockedError]: ... }
[Progress] Snapshot flush failed [TypeError: fetch failed]
{"event":"job.execute",...,"status":"INTERNAL_ERROR","willRetry":true}
```

Cause: `AP_NETWORK_MODE=STRICT` blocks private destinations, and the worker reaches
the app over the private compose network. The exemption list must contain the app's
address.

Check and fix:

```bash
node -e "const f=require('fs');console.log(f.readFileSync('infra/activepieces/.env','utf8').split(/\r?\n/).filter(l=>l.startsWith('AP_SSRF_ALLOW_LIST')))"
docker inspect ap-app --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}}{{end}}'
```

`AP_SSRF_ALLOW_LIST` must equal the app container's address on
`activepieces-backend`. `validate-config.mjs` refuses `STRICT` with an empty list,
but it cannot detect a _wrong_ address; the worker log is the signal.

### 4. The image will not pull

The image is 2.5 GB. A failed pull leaves no container and the same digest is
retried next time. Verify what you actually have:

```bash
docker image inspect ghcr.io/activepieces/activepieces:0.95.0 --format '{{json .RepoDigests}}'
```

The digest must be
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`.

### 5. App starts, then exits with a configuration error

0.95.0 refuses to start on invalid environment values (ADR-001). The app log names
the offending variable. `pnpm ap:validate` catches most of them before the container
is ever created; run it first.

## Configuration changes

1. Edit `infra/activepieces/.env` (or `.env.example` for documentation).
2. `pnpm ap:validate`
3. `pnpm ap:up` — recreates the affected containers with the new environment.

Changing `AP_ENCRYPTION_KEY` **orphans every stored connection** (they become
undecryptable). Changing `AP_POSTGRES_PASSWORD` also requires re-syncing the role's
password inside the database. Both are documented in
[backup-restore-runbook.md](backup-restore-runbook.md) and
[security-and-network-controls.md](security-and-network-controls.md).

## Not covered by this deployment

No TLS, no reverse proxy, no public hostname, no staging or production target. The
webhook URL prefix is `http://127.0.0.1:8080/api/v1/webhooks`, which is unreachable
from outside this machine — Phase 2 tests a webhook _piece_ being available, not a
public webhook ingress.
