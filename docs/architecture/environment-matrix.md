# Environment matrix

Phase 1 defines **four** environments with hard separation: `development`, `test` (local and CI),
`staging`, and `production`. No resource, credential, or dataset is shared across that boundary.

Nothing in the staging or production columns is provisioned yet: the provider, registry, domain, and
secret store are open owner decisions (see `docs/adr/0004-deployment-provider-and-environments.md`).
The table therefore documents the **contract** each environment must satisfy, and marks unselected
values as _open decision_ rather than inventing them.

## Matrix

| Aspect                    | development                                                                                            | test (CI)                                  | staging                                                                   | production                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Purpose**               | day-to-day feature work on one machine                                                                 | automated verification of every change     | pre-production validation with production-like topology                   | customer traffic                                                                      |
| **Owner**                 | individual developer                                                                                   | CI pipeline                                | engineering                                                               | engineering + operations                                                              |
| **Web base URL**          | `http://127.0.0.1:3000`                                                                                | not served (tests run in-process)          | open decision (`STAGING_APP_HOSTNAME`)                                    | open decision (`PRODUCTION_APP_HOSTNAME`)                                             |
| **API base URL**          | `http://127.0.0.1:3001`                                                                                | in-process app instance via supertest      | open decision (`STAGING_API_HOSTNAME`)                                    | open decision (`PRODUCTION_API_HOSTNAME`)                                             |
| **Domain / DNS**          | none (loopback)                                                                                        | none                                       | open decision – no zone exists                                            | open decision – no zone exists                                                        |
| **TLS**                   | not used on loopback                                                                                   | not used                                   | required (edge-terminated)                                                | required (edge-terminated, HSTS once the hostname is final)                           |
| **PostgreSQL**            | container `postgres:18.7-alpine3.25` at `127.0.0.1:55832`                                              | disposable container, same image           | dedicated managed instance, TLS, private network                          | dedicated managed instance, TLS, private network, restricted ingress                  |
| **DB roles**              | `saas_app` (runtime) + `saas_migrator` (DDL)                                                           | same roles, created by the init script     | same split, separate passwords from the secret store                      | same split, separate passwords, rotation owner assigned                               |
| **DB credentials source** | git-ignored `.env` (disposable values from `.env.example`)                                             | generated from `.env.example` at job start | secret store (open decision)                                              | secret store (open decision)                                                          |
| **Redis**                 | container `redis:8.12.2-alpine3.23` at `127.0.0.1:56379`, password required, persistence off           | disposable container, same image           | dedicated instance, TLS (`rediss://`), separate password                  | dedicated instance, TLS, separate password, larger memory                             |
| **Redis key prefix**      | `saas:`                                                                                                | `saas:`                                    | `saas:`                                                                   | `saas:`                                                                               |
| **Object storage**        | VersityGW `v1.12.0` at `127.0.0.1:59000`, bucket `saas-local-private`, path style, auto-create allowed | disposable container, same image           | private cloud bucket, virtual-host style, no auto-create, lifecycle rules | private cloud bucket, versioning + lifecycle, no auto-create, restricted access       |
| **Storage credentials**   | disposable local keys in `.env`                                                                        | disposable                                 | secret store, separate from development and production                    | secret store, separate from every other environment                                   |
| **Secret manager path**   | none (local file, git-ignored)                                                                         | none (ephemeral job environment)           | open decision (e.g. `saas/staging/*`)                                     | open decision (e.g. `saas/production/*`), separate namespace                          |
| **Log destination**       | stdout, pretty-printed locally                                                                         | captured by the CI job                     | central log sink (open decision)                                          | central log sink with retention                                                       |
| **Metrics/tracing**       | in-process counters, `OTEL_ENABLED=false`                                                              | in-process counters                        | OTLP exporter to an approved internal collector, sampled                  | OTLP exporter, higher retention                                                       |
| **Deployment approval**   | none                                                                                                   | CI gates (see `.github/workflows/ci.yml`)  | GitHub `staging` environment protection                                   | GitHub `production` environment with required reviewers + typed `DEPLOY` confirmation |
| **Database migrations**   | `pnpm db:migrate` on demand                                                                            | applied by CI before integration tests     | dedicated job, once, after a verified backup, under a lock                | same, with `--allow-production` and a 90-day retained backup artifact                 |
| **Data sensitivity**      | synthetic/disposable only                                                                              | synthetic/disposable only                  | synthetic or anonymised; no production data copies                        | real customer data (from Phase 2 onward)                                              |
| **Retention**             | destroyed by `pnpm infra:reset -- --yes`                                                               | destroyed with the runner                  | open decision (aligns with staging purpose)                               | open decision – requires an owner-approved retention policy and RPO/RTO               |
| **Backups**               | none (disposable)                                                                                      | none                                       | nightly + pre-migration, encrypted, 30-day retention                      | nightly + pre-migration, encrypted, cross-region, retention per policy                |

## Non-negotiable separation rules

1. A staging or production deployment never points at a development database, bucket, Redis instance,
   or credential — and never at Activepieces infrastructure.
2. Development and test never contain production data. Restore drills use the disposable local
   database or a dedicated staging-shaped database, never a production dump containing customer data.
3. `ENABLE_DIAGNOSTICS` is `false` in production; `ENABLE_API_DOCS` must be `false` outside
   development and test; `STORAGE_AUTO_CREATE_BUCKET` and path-style addressing are development-only.
4. Every environment gets its own credential set. Rotating one environment's credential can never
   invalidate another's.

## Verification status (Phase 1)

| Environment | Status                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| development | **Verified** — containers healthy, migrations applied, API and web boot locally, tests pass.                                                                                                      |
| test (CI)   | **Defined and scripted** — the workflow exists and runs the same commands locally; it has not yet executed on GitHub because the repository has no CI runner history (no commit has been pushed). |
| staging     | **Blocked** — no provider, account, registry, domain, or secret store has been selected. Workflows fail fast with a prerequisite checklist. No deployment has been performed.                     |
| production  | **Blocked, and intentionally untouched** — nothing has been provisioned or changed.                                                                                                               |
