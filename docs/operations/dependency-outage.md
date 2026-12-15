# Dependency outage response

> **Scope.** This runbook covers the three SaaS-owned dependencies in Phase 1 — PostgreSQL, Redis, and
> private object storage — plus the API process itself. It is written against the local Docker Compose
> stack because that is the only environment that exists; the same triage order applies to a managed
> service, where "restart the container" becomes "check the provider's status page and failover".
> Nothing here authorises deleting data.

## 1. First: which signal failed?

The API separates the two questions deliberately, so the first step is to read the right one.

| Signal                 | Endpoint                   | Meaning                                                                        |
| ---------------------- | -------------------------- | ------------------------------------------------------------------------------ |
| Process alive          | `GET /api/v1/health/live`  | The event loop is serving requests. **Never** depends on a downstream service. |
| Can serve its workload | `GET /api/v1/health/ready` | Required dependencies answered a bounded probe just now.                       |

```powershell
curl.exe -s http://127.0.0.1:3001/api/v1/health/live
curl.exe -s http://127.0.0.1:3001/api/v1/health/ready
```

- **Liveness failing** → the process is the problem. Restart it; do not go looking at databases.
- **Liveness ok, readiness failing** → a dependency is the problem. Do **not** restart the API in a loop;
  it will keep failing, and the restart hides the cause. Continue with section 2.
- **Both ok but users see errors** → the failure is on a specific route, not infrastructure. Take the
  `requestId` from the response header and grep the logs (section 6).

Readiness reports every dependency, so the failing one is named:

```json
{
  "status": "error",
  "dependencies": [{ "name": "redis", "status": "error", "message": "connection refused" }]
}
```

Narrow the probe while triaging — this does not change the API's own behaviour, only what this one
request checks:

```powershell
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready?deps=database"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready?deps=redis"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready?deps=storage"
```

## 2. Establish the blast radius before touching anything

```powershell
pnpm infra:status                     # which services are up and healthy
docker compose ps --all               # raw container state and health
docker compose logs --tail 100 postgres
docker compose logs --tail 100 redis
docker compose logs --tail 100 object-storage
```

| Observation                                 | Most likely cause                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| Container `Exited` or restarting in a loop  | Crash on start: bad configuration, port already in use, volume problem          |
| Container `Up (unhealthy)`                  | The service started but its health check fails: misconfiguration                |
| Container `Up (healthy)`, API still failing | Networking, credentials, or a timeout set too low in the API                    |
| Port already in use on the host             | Another process holds 55832 / 56379 / 59000 (`pnpm infra:up` checks this first) |

`pnpm infra:up` refuses to start when a port is taken and reports which loopback port is already in use,
so a port conflict never presents as a silent hang.

## 3. PostgreSQL unavailable

Symptoms: readiness reports `database` `error`; API logs show `ECONNREFUSED`, `timeout exceeded`, or
`password authentication failed`; `pnpm db:status` exits non-zero.

```powershell
# Is the server accepting connections at all?
docker compose exec -T postgres pg_isready -U postgres -d saas

# Enough disk for writes? A full volume looks like a "random" write failure.
docker compose exec -T postgres df -h /var/lib/postgresql/data
```

Mitigations, in order of least destruction:

1. **`connection refused`** → `docker compose up -d --wait postgres` (or `pnpm infra:up`). If it keeps
   exiting, read the container log: a corrupted data directory is visible there as a recovery message.
2. **`password authentication failed`** → the URL and the role disagree. Follow
   [`secret-rotation.md`](secret-rotation.md) §3.1/§3.2. Do not reset the volume.
3. **`remaining connection slots are reserved`** or a pool-exhaustion error → an application instance is
   leaking connections. Restart the API (it closes its pool on shutdown) and check
   `DATABASE_POOL_MAX` against the server's `max_connections`.
4. **Slow queries, readiness timeouts** → confirm the bounded timeouts are doing their job
   (`DATABASE_CONNECT_TIMEOUT_MS`, `DATABASE_STATEMENT_TIMEOUT_MS`). A readiness failure caused by a slow
   dependency is the correct behaviour, not a bug; fix the query or the dependency, not the probe.
5. **Data corruption, failed migration, or deleted rows** → this is not an availability incident. Stop and
   use [`backup-and-restore.md`](backup-and-restore.md). Never `pnpm infra:reset -- --yes` as a first
   response: it deletes the local volumes and ends any chance of reading what was there.

## 4. Redis unavailable

Symptoms: readiness reports `redis` `error`; API logs show `NOAUTH`, `ERR AUTH`, or `ECONNREFUSED`.
Redis holds no durable business state in Phase 1 (`--appendonly no`, `--save ''`, `noeviction`), so its
loss is an availability problem, not a data-loss problem.

```powershell
# Authenticated ping from inside the container (the password comes from the container env).
docker compose exec -T redis sh -c 'REDISCLI_AUTH="$SAAS_REDIS_PASSWORD" redis-cli ping'
```

1. **`NOAUTH Authentication required`** → the API is using a password the server does not expect.
   Re-check `SAAS_REDIS_PASSWORD` and `REDIS_URL` (they must carry the same value) — see
   [`secret-rotation.md`](secret-rotation.md) §3.4.
2. **`connection refused`** → `docker compose up -d --wait redis`. Recreating Redis is safe in Phase 1;
   it deliberately persists nothing.
3. **Repeated reconnect storms** → the client has bounded retries with backoff by design
   (`REDIS_MAX_RETRIES`, `REDIS_CONNECT_TIMEOUT_MS`). If you see a tight retry loop, the bounds are
   misconfigured in `.env`; the application should be reporting an error, not spinning.
4. **Readiness flaps while the API is otherwise fine** → confirm the failing probe is actually Redis and
   not a shared timeout: compare `?deps=redis` with the full readiness response.

## 5. Object storage unavailable

Symptoms: readiness reports `storage` `error`; the API returns `DEPENDENCY_UNAVAILABLE` on storage routes;
the container is `unhealthy` because its own probe expects `403 Forbidden` on `/`.

```powershell
docker compose logs --tail 100 object-storage
curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:59000/     # 403 is healthy; 000 means not listening
```

1. **`000` / connection refused** → the process is down: `docker compose up -d --wait object-storage`.
2. **`500` on `/`** → the POSIX backend cannot read its data directory. Check the volume and the log;
   do not delete the volume (that is the object data).
3. **`403` expected but the API reports `InvalidAccessKeyId`/`SignatureDoesNotMatch`** → the key pair in
   `.env` and the container's `ROOT_ACCESS_KEY`/`ROOT_SECRET_KEY` disagree. Recreate the service after
   fixing `.env` — [`secret-rotation.md`](secret-rotation.md) §3.5.
4. **`NoSuchBucket`** → the bucket was never created. Local development can create it on startup
   (`STORAGE_AUTO_CREATE_BUCKET=true`); a missing bucket in a real environment is a provisioning defect,
   not something to fix by making the bucket public.

## 6. Correlate with the logs

Every response carries `x-request-id`. Use it; do not grep by timestamp.

```powershell
curl.exe -s -D - -o NUL http://127.0.0.1:3001/api/v1/health/ready   # shows the x-request-id header
pnpm infra:logs                                                      # follow the dependency logs
```

API logs are JSON with `requestId`, `service`, `environment`, `method`, `route`, and a sanitized error
`code`. Redaction means you will never see an authorization header, a cookie, a password, or a full
connection URL in them — if you do, treat it as a security incident (`SECURITY.md`), not a logging bug.

## 7. Restore service and confirm

```powershell
pnpm infra:up                        # start anything that is down, waiting for real readiness
pnpm db:status                       # migrations still applied, no checksum drift
pnpm test:integration                # the three dependencies, exercised through the API
curl.exe -s http://127.0.0.1:3001/api/v1/health/ready
```

`status: ready` with all three dependencies `ok` is the only acceptable end state. Record what failed,
how long it was down, what you ran, and the verification output — the next person needs that history more
than a summary sentence.

## 8. What this runbook forbids

| Never do this to "fix" an outage                        | Why                                                             |
| ------------------------------------------------------- | --------------------------------------------------------------- |
| `pnpm infra:reset -- --yes` as a first response         | Deletes all three volumes; destroys the evidence and the data   |
| `docker compose down -v`                                | Same effect, no confirmation prompt                             |
| `DROP DATABASE`, `TRUNCATE`, `DELETE` without a `WHERE` | A destructive operation is not a diagnostic step                |
| Restart the API in a loop while readiness is red        | Hides the cause and produces misleading logs                    |
| Raise a timeout until the probe "passes"                | Turns a real dependency failure into a slower, less obvious one |
| Disable a readiness dependency check                    | Makes the platform claim health it does not have                |

Anything in the first three rows requires a **verified backup** and explicit authorization
(`docs/operations/backup-and-restore.md`).

## 9. Related documents

- [Service start/stop](service-start-stop.md)
- [Health checks, logs, and request correlation](health-and-logs.md)
- [Secret rotation](secret-rotation.md)
- [Backup and restore](backup-and-restore.md)
- [Rollback](rollback.md)
