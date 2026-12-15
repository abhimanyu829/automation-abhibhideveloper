# Release and configuration inventory

The single source of truth for **what runs** and **what it is configured with**.
Every value below is verified for the pinned release, not for `latest`.

## 1. Pinned release

| Property                              | Value                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------- |
| Product                               | Activepieces (self-hosted)                                                |
| Version                               | `0.95.0`                                                                  |
| Image                                 | `ghcr.io/activepieces/activepieces:0.95.0`                                |
| Manifest digest (multi-arch)          | `sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39` |
| Digest on Docker Hub                  | identical to the GHCR digest (compared by digest, not tag)                |
| linux/amd64 image digest              | `sha256:bbc48fa5a77b3b642258bb9e91a5afd2743b85e309a353f4a734ef176a0012f9` |
| Uncompressed size                     | 2,500,755,510 bytes                                                       |
| Entrypoint                            | `["tini","--","./docker-entrypoint.sh"]`                                  |
| Default command                       | none (the image decides by `AP_CONTAINER_TYPE`)                           |
| `User`                                | empty — the container runs as root (ADR-005 records the residual risk)    |
| Supported PostgreSQL for this release | `pgvector/pgvector:0.8.0-pg14` (pgvector is mandatory)                    |
| Redis used                            | `redis:7.0.7` (the version in the vendor's example)                       |
| S3-compatible server used             | `versity/versitygw:v1.12.0`                                               |

Sources: the `0.95.0` documentation and the vendor's `docker-compose.yaml` for that
tag (fetched from `cdn.jsdelivr.net/gh/activepieces/activepieces@0.95.0` and
`github.com/activepieces/activepieces/blob/0.95.0/...`, because the docs site
renders only navigation without a `.md` suffix).

### Breaking changes in 0.95.0 that affect this deployment

| Change                                                           | Consequence here                                                                                                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AP_WORKER_CONCURRENCY` default became 1 (was 5)                 | Explicitly set to 1; the worker log confirms `"concurrency":1`                                                                                                           |
| **Invalid environment values stop the app/worker from starting** | Booleans must be exactly `true`/`false`; numbers must be whole and in range. `validate-config.mjs` mirrors these rules so the failure appears before `docker compose up` |
| `AP_PREWARM_CACHE_ON_STARTUP`, `AP_SKIP_PREWARM_CODES` removed   | Replaced by `AP_ENABLE_PREWARM_PIECES` (not set — default behaviour is used)                                                                                             |
| `AP_CACHE_BASE_PATH` removed                                     | Cache lives at `/usr/src/app/cache`; the `activepieces-cache` volume is mounted there on both app and worker                                                             |
| `AP_QUEUE_UI_ENABLED` removed                                    | The queue UI is on only when `AP_QUEUE_UI_USERNAME` **and** `AP_QUEUE_UI_PASSWORD` are set. Neither is set, so no queue UI is exposed                                    |
| `AP_S3_USE_IRSA` deprecated                                      | Not used                                                                                                                                                                 |
| `latest` now follows the newest self-hosted release              | One more reason the image is pinned by tag and verified by digest                                                                                                        |

## 2. Environment variables — what Activepieces reads

Full documentation with rationale lives in
[`infra/activepieces/.env.example`](../../infra/activepieces/.env.example). This
table is the inventory: every variable, its value, and whether it is a secret.

### Core

| Variable                    | Value                          | Secret? | Notes                                                                              |
| --------------------------- | ------------------------------ | ------- | ---------------------------------------------------------------------------------- |
| `AP_ENVIRONMENT`            | `prod`                         | no      | Production semantics locally                                                       |
| `AP_EDITION`                | `ee`                           | no      | ADR-001; free plan, no licence key                                                 |
| `AP_FRONTEND_URL`           | `http://127.0.0.1:8080`        | no      | Overridden to `http://app` **inside the worker** only                              |
| `AP_ENCRYPTION_KEY`         | generated, 32 hex chars        | **yes** | Losing it makes every stored connection undecryptable                              |
| `AP_JWT_SECRET`             | generated, 64 hex chars        | **yes** | Session signing                                                                    |
| `AP_ENGINE_EXECUTABLE_PATH` | `dist/packages/engine/main.js` | no      | Worker-only in practice                                                            |
| `AP_TELEMETRY_ENABLED`      | `false`                        | no      | See the caveat in the [licence matrix](activepieces-license-and-feature-matrix.md) |
| `AP_CONTAINER_TYPE`         | `APP` / `WORKER`               | no      | Set per service in compose, never in `.env`                                        |
| `AP_PORT`                   | `80` (image default)           | no      | Observed in the app log                                                            |

### Database

| Variable                         | Value                   | Secret?                                                    |
| -------------------------------- | ----------------------- | ---------------------------------------------------------- |
| `AP_DB_TYPE`                     | `POSTGRES`              | no                                                         |
| `AP_POSTGRES_HOST`               | `postgres`              | no                                                         |
| `AP_POSTGRES_PORT`               | `5432`                  | no                                                         |
| `AP_POSTGRES_DATABASE`           | `activepieces`          | no                                                         |
| `AP_POSTGRES_USERNAME`           | `ap_app`                | no                                                         |
| `AP_POSTGRES_PASSWORD`           | generated, 64 hex chars | **yes**                                                    |
| `AP_POSTGRES_USE_SSL`            | `false`                 | no                                                         |
| `AP_POSTGRES_POOL_SIZE`          | `20`                    | no                                                         |
| `AP_POSTGRES_SUPERUSER_PASSWORD` | generated, 64 hex chars | **yes** — postgres service only, never given to app/worker |

### Redis / queue

| Variable                             | Value                   | Secret? |
| ------------------------------------ | ----------------------- | ------- |
| `AP_REDIS_TYPE`                      | `STANDALONE`            | no      |
| `AP_REDIS_HOST`                      | `redis`                 | no      |
| `AP_REDIS_PORT`                      | `6379`                  | no      |
| `AP_REDIS_USER`                      | `default`               | no      |
| `AP_REDIS_PASSWORD`                  | generated, 64 hex chars | **yes** |
| `AP_REDIS_USE_SSL`                   | `false`                 | no      |
| `AP_REDIS_FAILED_JOB_RETENTION_DAYS` | `7`                     | no      |

### Execution, sandbox, egress

| Variable                     | Value                 | Notes                                                                 |
| ---------------------------- | --------------------- | --------------------------------------------------------------------- |
| `AP_EXECUTION_MODE`          | `SANDBOX_CODE_ONLY`   | ADR-005; `UNSANDBOXED` and process modes are refused by the validator |
| `AP_WORKER_CONCURRENCY`      | `1`                   | One flow at a time per worker                                         |
| `AP_REUSE_SANDBOX`           | `true`                |                                                                       |
| `AP_SANDBOX_MEMORY_LIMIT`    | `1048576` (KB = 1 GB) | Per-isolate ceiling                                                   |
| `AP_FLOW_TIMEOUT_SECONDS`    | `600`                 | Pairs with the worker's `stop_grace_period: 705s`                     |
| `AP_TRIGGER_TIMEOUT_SECONDS` | `60`                  |                                                                       |
| `AP_NETWORK_MODE`            | `STRICT`              | ADR-005                                                               |
| `AP_SSRF_ALLOW_LIST`         | `10.213.248.10`       | Exactly one host: the app container (ADR-005)                         |

### Limits and retention

| Variable                           | Value | Notes                               |
| ---------------------------------- | ----- | ----------------------------------- |
| `AP_MAX_FILE_SIZE_MB`              | `25`  | `/flags` reports 25                 |
| `AP_MAX_FLOW_RUN_LOG_SIZE_MB`      | `50`  |                                     |
| `AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB`   | `25`  |                                     |
| `AP_WEBHOOK_TIMEOUT_SECONDS`       | `30`  |                                     |
| `AP_EXECUTION_DATA_RETENTION_DAYS` | `30`  | Must exceed the paused-flow timeout |
| `AP_PAUSED_FLOW_TIMEOUT_DAYS`      | `29`  | Validator refuses an inverted pair  |

### File storage

| Variable                   | Value                                                                | Secret?         |
| -------------------------- | -------------------------------------------------------------------- | --------------- |
| `AP_FILE_STORAGE_LOCATION` | `S3`                                                                 | no              |
| `AP_S3_ENDPOINT`           | `http://object-storage:10000`                                        | no              |
| `AP_S3_BUCKET`             | `activepieces-local-private`                                         | no              |
| `AP_S3_REGION`             | `us-east-1`                                                          | no              |
| `AP_S3_ACCESS_KEY_ID`      | `ap_local_access`                                                    | identifier only |
| `AP_S3_SECRET_ACCESS_KEY`  | generated, 64 hex chars                                              | **yes**         |
| `AP_S3_USE_SIGNED_URLS`    | `false` locally; **`true` required in staging/production** (ADR-004) | no              |

### Pieces and triggers

| Variable                           | Value           | Notes                                      |
| ---------------------------------- | --------------- | ------------------------------------------ |
| `AP_PIECES_SYNC_MODE`              | `OFFICIAL_AUTO` | 778 pieces synced; needs outbound internet |
| `AP_TRIGGER_DEFAULT_POLL_INTERVAL` | `5` (minutes)   |                                            |

### Local-only (never read by Activepieces)

| Variable                                           | Value                   | Purpose                                         |
| -------------------------------------------------- | ----------------------- | ----------------------------------------------- |
| `AP_OPERATOR_EMAIL`                                | `ops@ap.local`          | Bootstrap operator                              |
| `AP_OPERATOR_FIRST_NAME` / `AP_OPERATOR_LAST_NAME` | `Platform` / `Operator` |                                                 |
| `AP_OPERATOR_PASSWORD`                             | generated, 48 hex chars | Created once by `pnpm ap:bootstrap`; local only |
| `AP_HOST_PORT`                                     | `8080`                  | Published app port (loopback)                   |
| `AP_POSTGRES_HOST_PORT`                            | `55833`                 | Published DB port (loopback)                    |
| `AP_REDIS_HOST_PORT`                               | `56380`                 | Published Redis port (loopback)                 |
| `AP_STORAGE_HOST_PORT`                             | `59001`                 | Published storage port (loopback)               |

## 3. Variables deliberately **not** set

| Variable                                                                            | Why not                                                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AP_QUEUE_UI_USERNAME` / `AP_QUEUE_UI_PASSWORD`                                     | Setting both exposes the BullMQ queue UI; not needed and another surface to secure                                                                     |
| `AP_ENABLE_PREWARM_PIECES`                                                          | Default behaviour is sufficient at this scale                                                                                                          |
| `AP_SSO_*`, `AP_SMTP_*`                                                             | No identity provider or mail delivery in this phase; `/flags` reports `SMTP_CONFIGURED: false`                                                         |
| `AP_WORKER_TOKEN`                                                                   | Auto-generated by the app at boot (`Auto-generating AP_WORKER_TOKEN...` in the app log). Needed only for the separate-workers shape, which is deferred |
| `AP_DEV_PIECES`, `AP_LOG_LEVEL`, `AP_LOG_PRETTY`, `AP_WEBHOOK_URL`, `AP_CACHE_PATH` | Development-only knobs that appear in vendor internals; not part of this deployment                                                                    |

## 4. Runtime surface (observed via `GET /api/v1/flags`)

Recorded here because `/flags` is a public, unauthenticated endpoint that describes
the deployment:

```
EDITION=ee                    CURRENT_VERSION=0.95.0        PGVECTOR_AVAILABLE=true
ALLOW_NPM_PACKAGES_IN_CODE_STEP=false                        EXECUTION_DATA_RETENTION_DAYS=30
PAUSED_FLOW_TIMEOUT_DAYS=29   FLOW_RUN_TIME_SECONDS=600     MAX_FILE_SIZE_MB=25
WEBHOOK_URL_PREFIX=http://127.0.0.1:8080/api/v1/webhooks     SMTP_CONFIGURED=false
TURNSTILE_SITE_KEY=null       EMAIL_AUTH_ENABLED=true       PRIVATE_PIECES_ENABLED=true
SHOW_COMMUNITY=false          POSTHOG_PROJECT_TOKEN=<non-null>
```

Two items are worth carrying forward: `WEBHOOK_URL_PREFIX` is derived from
`AP_FRONTEND_URL` (so webhooks will point wherever the frontend URL points, and a
wrong value is a silent integration bug), and `ALLOW_NPM_PACKAGES_IN_CODE_STEP` is
`false`, which is consistent with the sandbox denials in P2-SEC-002/004/006/007.
