# Health checks, logs, and request correlation

Runbook for the two probes, the diagnostics endpoint, and the structured log
pipeline of `apps/api` (local: `pnpm infra:up` + `pnpm dev:api`). These are the
same probes the deployment workflows will call once staging exists
(`docs/operations/staging-deployment.md`). All routes sit under `/api/v1`; paths
without the prefix are 404 by design.

| Endpoint                            | Contract                    | Status codes                               |
| ----------------------------------- | --------------------------- | ------------------------------------------ |
| `GET /api/v1/health/live`           | `livenessResponseSchema`    | 200 only                                   |
| `GET /api/v1/health/ready[?deps=…]` | `readinessResponseSchema`   | 200 ready / 503 not_ready / 400 bad filter |
| `GET /api/v1/health/diagnostics`    | `diagnosticsResponseSchema` | 200 / 404 when disabled                    |
| `GET /api/v1/docs-json`             | OpenAPI document            | 200 when `ENABLE_API_DOCS=true`            |

## 1. Liveness: "is the process alive?"

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" "http://127.0.0.1:3001/api/v1/health/live"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/live"
```

HTTP 200 response:

```text
{"status":"ok","service":"saas-api","version":"0.1.0","environment":"development","uptimeSeconds":42,"timestamp":"2026-01-01T00:00:00.000Z"}
```

Liveness **never** touches PostgreSQL, Redis, or object storage — it only proves
the event loop serves requests. Deliberate: if a dependency outage triggered a
restart, an orchestrator would kill healthy processes forever. The image
healthcheck in `infra/docker/api.Dockerfile` uses liveness for this reason.

No response or a non-200 means the process is down or on another port: read the
`dev:api` terminal for `Invalid configuration` (exit 78) or `API listening`, and
confirm `API_PORT` in `.env`.

## 2. Readiness: "can this instance serve its workload?"

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" "http://127.0.0.1:3001/api/v1/health/ready"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready"
```

Ready, HTTP 200:

```text
{"status":"ready","service":"saas-api","version":"0.1.0","environment":"development","uptimeSeconds":42,"timestamp":"2026-01-01T00:00:00.000Z","dependencies":[{"name":"database","status":"ok","latencyMs":3,"message":null},{"name":"redis","status":"ok","latencyMs":1,"message":null},{"name":"storage","status":"ok","latencyMs":5,"message":null}]}
```

Not ready, HTTP 503 (object-storage container stopped):

```text
{"status":"not_ready","service":"saas-api","version":"0.1.0","environment":"development","uptimeSeconds":77,"timestamp":"2026-01-01T00:01:10.000Z","dependencies":[{"name":"database","status":"ok","latencyMs":4,"message":null},{"name":"redis","status":"ok","latencyMs":2,"message":null},{"name":"storage","status":"error","latencyMs":null,"message":"connection refused"}]}
```

- `status` is `not_ready` **and** the HTTP status is 503 when any probed dependency
  is not `ok`: readiness must fail when a required dependency is unavailable, so a
  load balancer stops routing traffic to that instance.
- Each probe is bounded at 2000 ms, and `message` is a sanitized reason from a
  fixed vocabulary (`connection refused`, `authentication failed`, `timed out`,
  `bucket not found`, …) — never a hostname, port, password, or driver stack
  trace, which stays in the server log.
- Payloads never contain `127.0.0.1`, host ports, `postgres://`, `redis://`, or any
  credential.

On failure: `pnpm infra:status`, start what is unhealthy with `pnpm infra:up`,
then probe that dependency alone.

## 3. Narrowing the probe with `?deps=`

`deps` is an optional comma-separated subset of `database`, `redis`, `storage`.
Tokens are trimmed and case-insensitive; empty or absent probes all three, and the
output keeps the canonical order. An unknown name, a non-string value, or a filter
longer than 200 characters returns HTTP 400 — fix the query, do not retry:

```powershell
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready?deps=database"
curl.exe -s "http://127.0.0.1:3001/api/v1/health/ready?deps=mysql"   # HTTP 400
```

```text
{"error":{"code":"VALIDATION_ERROR","message":"Request validation failed","requestId":"6c1f8b7e-1c1c-4a1e-9d0f-4c0b9d3e2a11","details":[{"path":"deps","message":"must be a comma-separated subset of: database, redis, storage"}]}}
```

A single-dependency response has exactly one `dependencies` entry, so a database
incident does not force a storage probe or a false 503 from an unrelated outage.

## 4. Diagnostics (opt-in, never in production)

```powershell
$env:ENABLE_DIAGNOSTICS = 'true'    # restart pnpm dev:api, then:
curl.exe -s "http://127.0.0.1:3001/api/v1/health/diagnostics"
```

`ENABLE_DIAGNOSTICS=false` (the default) makes the endpoint answer **404**, so it
is not advertised; configuration validation also rejects `true` together with
`NODE_ENV=production`. The payload is sanitized by contract: configuration
_shape_ (`databaseTls`, `databasePoolMax`, `storageBucketConfigured`,
`bodyLimitBytes`, `allowedOriginCount`, `logLevel`), the dependency states, and
coarse counters (`httpRequestsTotal`, `httpRequestsServerError`,
`httpRequestSlowestRouteMs`, `httpRequestsByRoute`) — no hosts, ports, URLs, bucket
names, or credentials.

## 5. Reading the log stream

One line per event. **Outside `development` the output is structured JSON; in
`development` it is human-readable `pino-pretty`** (same fields, same redaction).
To see exactly what a collector would receive:

```powershell
$env:NODE_ENV = 'test'
pnpm dev:api
Remove-Item Env:NODE_ENV            # after stopping the API
```

Each line carries `level`, `time` (ISO-8601), `msg`, plus `service`, `version`,
`environment`; `requestId` is added inside a request. Sanitized examples:

```text
{"level":"info","time":"2026-01-01T00:00:01.000Z","service":"saas-api","version":"0.1.0","environment":"test","msg":"API listening","port":3001,"allowedOriginCount":1,"bodyLimitBytes":1048576,"requestTimeoutMs":15000}
{"level":"info","time":"2026-01-01T00:00:02.000Z","service":"saas-api","version":"0.1.0","environment":"test","requestId":"6c1f8b7e-1c1c-4a1e-9d0f-4c0b9d3e2a11","component":"http","method":"GET","path":"/api/v1/status","statusCode":200,"durationMs":3,"msg":"request completed"}
{"level":"warn","time":"2026-01-01T00:00:20.000Z","service":"saas-api","version":"0.1.0","environment":"test","requestId":"6c1f8b7e-1c1c-4a1e-9d0f-4c0b9d3e2a11","statusCode":400,"errorCode":"VALIDATION_ERROR","method":"GET","route":"/api/v1/health/ready","msg":"Request rejected"}
{"level":"error","time":"2026-01-01T00:00:30.000Z","service":"saas-api","version":"0.1.0","environment":"test","requestId":"…","statusCode":500,"errorCode":"INTERNAL_ERROR","method":"POST","route":"/api/v1/x","err":{"name":"Error","message":"…","stack":"…"},"msg":"Request failed"}
{"level":"warn","time":"2026-01-01T00:00:31.000Z","service":"saas-api","version":"0.1.0","environment":"test","component":"storage","err":{"name":"Error","code":"ECONNREFUSED"},"msg":"Storage probe failed"}
```

**Every completed request leaves exactly one line.** `request completed`
(`component: "http"`) records the method, path, status code, and duration and is
emitted after the response finishes — the path only, never the query string,
headers, cookies, or body. The level follows the status: `error` for 5xx, `warn`
for 4xx, `info` for the rest, and `debug` for `/api/v1/health/*` so platform
probes polling every few seconds do not dominate production logs. A request that
reaches the app is therefore never invisible; `P1-API-012` proves both the `4xx`
path at the default level and the `2xx` health path under `LOG_LEVEL=debug`.

| `LOG_LEVEL`       | Emitted examples                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `fatal`, `silent` | only fatal events; `silent` disables output entirely                                                              |
| `error`           | `Request failed` (5xx), `request completed` (5xx), `Query failed`, idle-client error                              |
| `warn`            | `Request rejected` (4xx), `request completed` (4xx), probe failures                                               |
| `info` (default)  | startup, `API listening`, OpenAPI enabled, bucket creation, `request completed` (2xx/3xx on non-health paths)     |
| `debug`           | `request completed` for health probes, `Query executed` (`durationMs`, `rowCount`), `Object stored`, pools closed |
| `trace`           | Nest `verbose` messages, same pipeline                                                                            |

Any other value fails startup with `LOG_LEVEL: must be one of: …`.

## 6. Request ids (`x-request-id`)

- **Inbound**: trusted only if, after trimming, it matches
  `^[A-Za-z0-9._:-]{8,128}$`. A space, slash, newline, `%00`, a value shorter than
  8 or longer than 128 characters is discarded and replaced with a fresh UUIDv4,
  which blocks log injection and forged correlation ids. With a repeated header the
  first value is used; an invalid one is replaced.
- **Returned**: the id _actually used_ is always echoed in the `x-request-id`
  response header (even when an inbound value was replaced) and exposed to browsers
  via CORS, while inbound ids are accepted as a request header.
- **Propagated**: carried in `AsyncLocalStorage`, so lines emitted deep inside a
  request still carry `requestId`; the error envelope repeats it as
  `error.requestId` — what a user should quote when reporting a failure.

## 7. Redaction (never written to a log)

One policy in `apps/api/src/common/logging/redaction.ts` censors these keys
wherever they appear, replacing the value with the literal `[Redacted]` (the key
stays, so a leak remains auditable):

| Group | Keys                                                                                                                                                                                                                               |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth  | `password`, `currentPassword`, `newPassword`, `passwordHash`, `token`, `accessToken`, `refreshToken`, `idToken`, `sessionToken`, `apiKey`, `secret`, `clientSecret`, `authorization`, `cookie`, `set-cookie`                       |
| Infra | `databaseUrl`, `DATABASE_URL`, `migrationDatabaseUrl`, `MIGRATION_DATABASE_URL`, `redisUrl`, `REDIS_URL`, `accessKeyId`, `STORAGE_ACCESS_KEY_ID`, `secretAccessKey`, `STORAGE_SECRET_ACCESS_KEY`, `privateKey`, `connectionString` |
| HTTP  | `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]`                                                                                                                                                     |

One nesting level is covered (`*.password`, `*.token`, `*.accessToken`,
`*.refreshToken`, `*.apiKey`, `*.secret`, `*.authorization`, `*.cookie`,
`*.accessKeyId`, `*.secretAccessKey`, `*.databaseUrl`, `*.redisUrl`,
`*.connectionString`). Deeper nesting is **not**: never log a whole request or
config object and assume it was scrubbed.

## 8. Correlating a user-visible error with a log line

1. Reproduce with headers and read `x-request-id` from the response and the
   identical `error.requestId` in the body:
   `curl.exe -i -s "http://127.0.0.1:3001/api/v1/health/ready?deps=mysql"`. Ids are
   per request — correlate the exact response the user saw, not a retry.
2. Keep the stream on disk and filter it:
   `pnpm dev:api 2>&1 | Tee-Object -FilePath artifacts/api-dev.log`, then
   `Select-String -Path artifacts/api-dev.log -Pattern "<request-id>"`.
3. Read the matched line: `msg` (`Request rejected` = the 4xx boundary,
   `Request failed` = 5xx), `statusCode`, `errorCode` (`VALIDATION_ERROR`,
   `NOT_FOUND`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`, …), `method`, `route`,
   and for 5xx the `err.message`/`err.stack` the client never received.
4. No match means the request never reached the API (wrong base URL or port) or the
   process restarted since. For dependency-shaped failures, re-probe that dependency
   alone (`?deps=<name>`) and check `pnpm infra:status`; the 503 payload and the
   `… probe failed` line describe the same event.

Log shipping and aggregation are **not configured** (no provider selected), so
logs exist only in the terminal, in files you tee'd, and in CI job output.
