# Staging deployment runbook (contract only — not yet executable)

> **Status: staging is not configured and no staging deployment has ever been
> performed.** `.github/workflows/deploy-staging.yml` is _preregistered_: it
> encodes the contract a release must satisfy, but no container registry, cloud
> account, DNS name, TLS certificate, or secret store has been selected, and the
> `deploy` job deliberately exits 1 instead of pretending to roll anything out.
> A red/green CI badge proves nothing about staging. Production is equally
> unprovisioned.

This document describes the contract that exists today, the exact prerequisites
that are still missing, and the checklist a human executes once they arrive.

## 1. What the workflow already encodes

Trigger: `push` to `main`, or `workflow_dispatch` with an optional `image_tag`
input (an immutable commit SHA or release tag; empty means "build this commit").
`concurrency: deploy-staging` with `cancel-in-progress: false` so two releases can
never interleave. Permissions: `contents: read`, `packages: write`, `id-token:
write` (OIDC, no long-lived cloud key in GitHub).

| Job              | What it does                                                                                                                                                                                                                                                                   | Gate                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `preflight`      | Asserts the full target configuration exists (three variables, eight secrets), then runs `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`                                                                                                                       | Refuses to continue if any required var/secret is empty |
| `build-and-push` | Resolves `TAG=${image_tag:-GITHUB_SHA}`. With no requested tag it logs in, builds and pushes `${REGISTRY}/saas-api:${TAG}` and `${REGISTRY}/saas-web:${TAG}`; with a requested tag it **skips building** and verifies both images already exist with `docker manifest inspect` | Needs `preflight`                                       |
| `migrate`        | Own job under `concurrency: staging-database-migrations`: installs `postgresql-client-18`, takes a verified backup over the managed URL (`infra/scripts/backup-db-url.mjs`) and uploads it → `pnpm db:status` → `pnpm db:migrate`                                              | Needs `preflight` + `build-and-push`                    |
| `deploy`         | Rolls out the two tagged images, `environment.url = https://${STAGING_APP_HOSTNAME}` (rollout command fails closed until a provider is chosen)                                                                                                                                 | Needs `build-and-push` + `migrate`                      |
| `smoke`          | `curl --fail` against `https://${STAGING_API_HOSTNAME}/api/v1/health/ready`, 10 attempts × 10 s                                                                                                                                                                                | Needs `deploy`                                          |

Non-negotiable rules encoded here, and expected of any future provider wiring:

1. **Immutable artifacts only.** Images are tagged with the commit SHA (or an
   explicit release tag). A requested tag is never rebuilt: doing so would make a
   rollback deploy something other than the artifact it names.
2. **Migrations run once, in their own job, under a lock** — never from every
   replica at boot, and always _before_ new application replicas start.
3. **A verified backup is taken and uploaded before any schema change**
   (`retention-days: 30`). Verification means `pg_restore --list` read the archive.
4. **The release is only successful if readiness passes** over HTTPS.
5. The API image's own healthcheck is liveness only (`/api/v1/health/live`);
   readiness (`/api/v1/health/ready`) is the platform/CI probe. See
   `docs/operations/health-and-logs.md`.

## 2. Configuration contract (names only — never values in this repo)

Repository **variables** (`Settings → Environments → staging → Variables`):

| Name                   | Used for                                            | Status today                     |
| ---------------------- | --------------------------------------------------- | -------------------------------- |
| `STAGING_REGISTRY`     | Image registry host/path prefix                     | **missing (no registry chosen)** |
| `STAGING_APP_HOSTNAME` | Browser-facing hostname, becomes the deployment URL | **missing (no domain)**          |
| `STAGING_API_HOSTNAME` | API hostname probed by `smoke`                      | **missing (no domain)**          |

Repository **secrets** (`... → Secrets`):

| Name                                                                  | Used by                                                    | Status today |
| --------------------------------------------------------------------- | ---------------------------------------------------------- | ------------ |
| `STAGING_REGISTRY_USERNAME` / `STAGING_REGISTRY_PASSWORD`             | `docker login` in `build-and-push`                         | missing      |
| `STAGING_DATABASE_URL`                                                | asserted by `preflight`; runtime role for the API          | missing      |
| `STAGING_MIGRATION_DATABASE_URL`                                      | the `migrate` job (DDL role)                               | missing      |
| `STAGING_REDIS_URL`                                                   | asserted by `preflight`                                    | missing      |
| `STAGING_STORAGE_ACCESS_KEY_ID` / `STAGING_STORAGE_SECRET_ACCESS_KEY` | object storage credentials                                 | missing      |
| `STAGING_API_PUBLIC_BASE_URL`                                         | compiled into the web bundle as `NEXT_PUBLIC_API_BASE_URL` | missing      |

Environment protection: every job declares `environment: staging`, so GitHub
Environment rules apply. Before the first release the `staging` environment needs
an owner-approved configuration (required reviewers, and a wait timer if the
organisation standard requires one), and restricted who-may-deploy branches.

**Credential handling rule:** long-lived cloud credentials must not be stored as
GitHub secrets where the provider supports OIDC federation; the workflow already
requests `id-token: write` for that reason. The database/Redis/storage secrets
above are the _fallback_ contract and should be populated from the approved
secret store (or a short-lived token exchange), never typed ad hoc.

## 3. Missing prerequisites (the complete list)

1. **Container registry** — which registry, namespace, and retention/immutability
   policy for the tagged images.
2. **Cloud account / project** — the account that will host compute, and the
   billing/quota owner.
3. **Compute runtime** — how the two images are scheduled (managed container
   service or cluster), plus its rollout command (the placeholder the `deploy`
   job is waiting for).
4. **Managed PostgreSQL** — reachable over TLS (`DATABASE_SSL=true`), with two
   roles mirroring the local split: a migrator that owns the schema and an app
   role with DML only (configuration validation rejects admin/superuser-looking
   roles such as `postgres`, `admin`, `root`, `superuser`, `rdsadmin`).
5. **Managed Redis with TLS** — `REDIS_URL` must be `rediss://` outside
   development/test; a namespace (`REDIS_KEY_PREFIX`) must be reserved.
6. **Private object storage** — S3-compatible bucket, pre-created (the app must
   run with `STORAGE_AUTO_CREATE_BUCKET=false` and `STORAGE_FORCE_PATH_STYLE=false`).
7. **DNS** — records for the app and API hostnames.
8. **TLS termination** — certificate/ingress for both hostnames; the API only
   emits HSTS once `API_PUBLIC_BASE_URL` is `https://`.
9. **Secret store** — where runtime environment values live, and who can read
   them.
10. **OIDC federation** — provider trust policy for this repository.
11. **Backup mechanism** — provider snapshots or a `pg_dump` that targets the
    managed instance (see the gap in section 4).
12. **Environment protection rules** for `staging` (section 2).
13. **Decision records** for provider choice and environment matrix
    (`docs/adr/0004-deployment-provider-and-environments.md` is the referenced
    upstream decision; `docs/architecture/environment-matrix.md` is the other
    companion document). Neither can be answered by code alone.

Staging is treated as production-like by configuration validation, so these must
hold at boot, not just pass CI: `API_PUBLIC_BASE_URL` and `WEB_ALLOWED_ORIGINS`
are required (no wildcard), `ENABLE_API_DOCS=false`, `ENABLE_DIAGNOSTICS=false`,
`DATABASE_SSL=true`, `rediss://`, `STORAGE_FORCE_PATH_STYLE=false`.

## 4. Known gaps inside the workflow as committed

These are facts about the current file, not future wishes. Close them before
trusting the pipeline:

| Gap                                                                    | Effect                                                                                                                                                                                         | Needed change                                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `deploy` job's rollout step ends in `exit 1`                           | The workflow deliberately cannot reach `smoke`: no provider is selected, so there is no rollout command to run                                                                                 | Implement the provider rollout and keep the same `IMAGE_TAG`                   |
| The pre-migration backup has never executed against a managed database | The step is real (`infra/scripts/backup-db-url.mjs`, `pg_dump` client-side over the URL) but only the local/URL path is exercised by tests today; no staging database has ever been dumped     | Run the first staging release and confirm the artifact uploads and restores    |
| No restore drill has been recorded for a staging backup                | A backup nobody restored is an assumption. The local procedure (dump → restore into a throwaway database → verify rows) is proven by `tests/runtime/recovery.test.ts`, but not against staging | Restore one staging backup into a throwaway staging database; record the drill |
| No registry immutability enforcement                                   | The pipeline refuses to rebuild an existing tag, but a human could still re-push a tag by hand and silently break "rollback = redeploy the old tag"                                            | Enable tag immutability at the registry                                        |
| `smoke` probes `https://${STAGING_API_HOSTNAME}`                       | Without DNS/TLS this fails for infrastructure reasons, not application reasons                                                                                                                 | Provision sections 2–3 first                                                   |

## 5. Execution checklist (run once the prerequisites exist)

1. Record the provider decisions in the ADRs; publish the environment matrix.
2. Provision: managed PostgreSQL (two roles), Redis (TLS), private bucket, compute
   target, DNS, TLS. Do **not** copy any value from `.env.example`.
3. Create the `staging` GitHub environment; add the three variables and the
   secrets from section 2; enable required reviewers.
4. Fix the workflow gaps in section 4 in the same pull request.
5. Sanity-build the exact images locally before the first cloud release:

   ```powershell
   pnpm images:build   # saas-api:local, saas-web:local from infra/docker/*.Dockerfile
   ```

6. Run `pnpm check` (format, lint, typecheck, unit, repo tests) — the release
   gate is the same suite.
7. Merge to `main`, then dispatch **Deploy staging** with `image_tag` set to the
   merge commit SHA. Watch the order: `preflight` → `build-and-push` →
   `migrate` (backup, `db:status`, `db:migrate`) → `deploy` → `smoke`.
8. Confirm the registry holds exactly `${REGISTRY}/saas-api:<sha>` and
   `${REGISTRY}/saas-web:<sha>`; the SHA is the rollback anchor used by
   `docs/operations/rollback.md`.
9. Verify from a workstation once DNS resolves:

   ```powershell
   curl.exe -s -o NUL -w "%{http_code}`n" "https://<api-host>/api/v1/health/live"
   curl.exe -s "https://<api-host>/api/v1/health/ready"
   ```

   Expect 200 and `"status":"ready"`. `version` comes from the platform's
   `APP_VERSION`, not from the image, so it identifies the release only if the
   platform sets it to the release SHA; otherwise confirm the tag/digest at the
   platform.

10. Record the deployed SHA, timestamp, and operator in the release log. If
    `smoke` fails, stop and roll back per `docs/operations/rollback.md` — do not
    re-run the deploy job hoping for a different result.

## 6. How to confirm the "not deployed" claim

- `compose.yaml` provisions local dependencies only; it contains no staging or
  production service (its own header says so).
- The deployment steps in both workflows (`deploy-staging.yml`, `deploy-production.yml`)
  are placeholders that exit 1, and the prerequisites in section 3 are unmet.
- There is no staging URL, no registry namespace, and no provisioned cloud
  resource to deploy to. Any statement that staging is "live" is inaccurate.
