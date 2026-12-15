# ADR-0004 — Deployment provider and environment separation

- **Status:** **Pending owner decision** (Phase 1 delivers the environment contract and the
  provider-neutral deployment scaffolding; no cloud resource has been created)
- **Date:** 2026-01-05
- **Deciders:** Product owner + engineering (no provider, account, domain, or budget has been
  selected at the time of writing)
- **Related:** ADR-0001, ADR-0003

## Context and problem

Phase 1 must be _staging-ready_ without inventing infrastructure. At the time of implementation the
owner has not selected:

- a cloud provider or region,
- a container registry,
- a public domain or DNS provider,
- a secret manager,
- a payment provider (relevant to Phase 8, not Phase 1),
- the Activepieces edition/licensing and hosting model (relevant to Phase 5).

Guessing any of these would produce configuration that looks real and is not. The requirement is
therefore to define the **contract** a provider must satisfy, keep the application provider-neutral,
and refuse to report a deployment that did not happen.

## Decision

1. **Four environments, strictly separate:** `development`, `test` (local/CI), `staging`,
   `production`. Each has its own configuration source, its own database, its own Redis
   credentials, its own storage bucket, and its own secrets. Nothing is shared across the boundary —
   not a database, not a bucket, not a credential, not a signing key.
2. **Provider-neutral application contracts.** The application depends only on:
   - a PostgreSQL connection string (TLS required when remote),
   - a Redis URL (TLS/ACL capable),
   - an S3-compatible endpoint + bucket + region + credentials,
   - a validated environment-variable set documented in `docs/development/environment-variables.md`.
     Nothing in the code refers to a specific cloud vendor's SDK, ARN, or naming scheme.
3. **Container-first releases.** `infra/docker/api.Dockerfile` and `infra/docker/web.Dockerfile` are
   multi-stage, non-root, and contain no environment file. Images are tagged with the commit SHA (and
   a release version) so a release is reproducible and a rollback is a tag change, not a rebuild.
4. **Deployment workflows are committed but cannot fabricate success.**
   `.github/workflows/deploy-staging.yml` and `deploy-production.yml` exist, declare the required
   repository variables/secrets and environment protection, and **fail loudly** with a prerequisite
   checklist when that configuration is absent. The provider-specific rollout command is the single
   remaining gap by design.
5. **Migrations are a release step, not a boot step.** A dedicated job applies migrations once under
   a concurrency lock, after a verified backup, before application replicas roll out (see
   `docs/operations/database-migrations.md`).
6. **No production change without approval.** The `production` GitHub environment must require
   reviewers; the workflow additionally requires the literal confirmation string `DEPLOY`.

## Environment matrix (summary)

| Aspect         | development                     | test (CI)                     | staging                                            | production                                          |
| -------------- | ------------------------------- | ----------------------------- | -------------------------------------------------- | --------------------------------------------------- |
| Purpose        | feature work                    | automated verification        | pre-production validation                          | customer traffic                                    |
| Config source  | local `.env` (git-ignored)      | generated from `.env.example` | environment secrets in the platform's secret store | separate secret store namespace                     |
| PostgreSQL     | container `127.0.0.1:55832`     | container, disposable         | dedicated managed instance, TLS                    | dedicated managed instance, TLS, restricted network |
| Redis          | container `127.0.0.1:56379`     | container, disposable         | dedicated instance, TLS                            | dedicated instance, TLS, higher memory              |
| Object storage | VersityGW, `saas-local-private` | VersityGW, disposable         | private bucket, lifecycle rules                    | private bucket, versioning + lifecycle              |
| Domain/TLS     | none (`127.0.0.1`)              | none                          | **open decision**                                  | **open decision**                                   |
| Approval       | none                            | none (CI gates)               | environment protection                             | reviewer approval + explicit confirmation           |

The authoritative version of this table lives in `docs/architecture/environment-matrix.md`.

## Alternatives considered

| Alternative                                                  | Why rejected                                                                                                                                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pick a provider now and provision it                         | No account, credentials, or budget authority exists; inventing resources would violate the no-fake-completion rule.                                                                               |
| Kubernetes (managed) from Phase 1                            | The workload is two stateless containers and three managed dependencies. Kubernetes adds a control plane, ingress, and secrets story that Phase 1 does not need; ADR required before adopting it. |
| Single environment for everything                            | Guarantees prompt-data contamination and makes restore testing meaningless.                                                                                                                       |
| Provider-specific IaC committed before the provider is known | Unverifiable, unappliable code that rots. `infra/terraform/` is intentionally absent.                                                                                                             |

## What the owner must decide (blocking for staging)

1. Cloud provider and region.
2. Container registry (and whether OIDC federation to the CI provider is available — strongly
   preferred over long-lived registry keys).
3. Public hostnames for web and API, plus the DNS provider that will hold them.
4. TLS termination point (managed load balancer/edge) and whether HSTS can be enabled immediately.
5. Secret store (managed secret manager vs platform environment secrets) and the rotation owner.
6. Whether staging shares the production _account_ (separate resources, same provider account) or is
   fully isolated (separate account/subscription).
7. RPO/RTO targets — required for the production backup policy; Phase 1 does **not** invent them.

## Consequences

- Until the decisions above exist, "staging deployment" is **blocked by missing external access**, and
  the completion report says exactly that.
- The application, images, migration flow, health endpoints, and CI gates are already faithful to the
  final environments, so adopting a provider is additive: add variables, add a rollout command, add
  DNS/TLS.
- Reversal: if the owner chooses a platform with its own build system (for example a PaaS that builds
  from source), the Dockerfiles remain the reference implementation and the environment variable
  contract is unchanged.
