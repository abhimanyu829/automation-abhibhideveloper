# ADR-0001 — Application architecture: a two-application monorepo, separate from Activepieces

- **Status:** Accepted (Phase 1)
- **Date:** 2026-01-05
- **Deciders:** Platform engineering (implementation owner)
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0006

## Context and problem

The product will eventually be a multi-tenant automation SaaS. The workflow engine will be
Activepieces, which is a separate application with its own database, its own queue/cache
requirements, its own release cycle, and its own upgrade path.

Phase 1 has to establish the engineering foundation: a place for the customer-facing web
application, a place for the platform API, a place for shared contracts, and a documented,
non-negotiable boundary between _our_ product and Activepieces.

The forces at play:

- **Ownership.** The SaaS owns accounts, tenancy, policy, commercial rules, and the product
  experience. Activepieces owns workflow execution, the editor, and integrations.
- **Release independence.** A workflow-engine upgrade must not require a coordinated release of
  our billing or identity code, and vice versa.
- **Isolation.** Sharing a database, a Redis instance, or a storage bucket with Activepieces would
  make tenant isolation and incident containment materially harder later.
- **Small team, near-term scale.** The realistic load in the near term does not justify distributed
  systems, service mesh, or independent deployables per domain.

## Decision

1. One repository (this one) contains **exactly two deployable applications** and the shared code
   they need:
   - `apps/web` — Next.js App Router frontend (`@saas/web`),
   - `apps/api` — NestJS **modular monolith** backend (`@saas/api`), REST under `/api/v1`,
   - `packages/contracts` — runtime-validated shared schemas (`@saas/contracts`),
   - `packages/config` — shared TypeScript base configuration.
2. Activepieces is **not** in this repository, not a submodule, not a vendored fork, and not a
   dependency. Phase 1 contains no Activepieces client, table, credential, or bucket reference.
3. The API is organised as a modular monolith with explicit infrastructure modules only:
   `config`, `common` (logging, errors, probe, request context), `health`, `database`, `cache`,
   `storage`, `observability`. Each module owns its clients and exposes a narrow service surface.
4. Cross-application data transfer goes through the versioned HTTP API and the shared contract
   package — never through shared database access, shared Redis keys, or a shared process.
5. The future Activepieces integration will be a single **adapter module** that talks to
   Activepieces over its supported APIs/SDKs. It is deliberately absent in Phase 1; the boundary
   exists as documentation and as the absence of any shortcut that would make it harder.

## Alternatives considered

| Alternative                                                                   | Why rejected                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Microservices per domain (identity, billing, workflow, template) from day one | Multiplies operational surface (N deployments, N configs, distributed tracing, eventual consistency) for a team with no production traffic yet. Revisit only with measured need and an ADR.                               |
| Separate frontend/backend repositories                                        | Two lockfiles, two CI pipelines, duplicated TS configs, and cross-repo contract drift at a phase where the API surface is a single health contract. A monorepo with an explicit contract package is strictly cheaper now. |
| Fork or vendor Activepieces into this repository                              | Destroys upgradeability, mixes licences, and creates exactly the coupling the boundary is meant to prevent.                                                                                                               |
| Serverless functions per endpoint                                             | Adds cold-start and local-fidelity problems while removing the single place where configuration validation and dependency health are enforced.                                                                            |
| Backend-for-frontend (BFF) inside Next.js, calling Activepieces directly      | Puts privileged credentials into the deployment that renders public HTML and bypasses the API's validation, CORS, and rate-limit surface.                                                                                 |

## Consequences

### Security

- The browser only ever talks to `/api/v1`; no infrastructure credential exists in browser code.
- The API is the only component holding PostgreSQL, Redis, and storage credentials.
- The Activepieces boundary guarantees that its administrative secrets will never be requested by
  this repository's deployment; the future adapter will need its own scoped credential.

### Operational

- Two deployables to build, scan, and release; one lockfile; one CI pipeline (ADR-0004 covers the
  environment split).
- The modular monolith can later be split along module seams without rewriting domain logic,
  because modules already communicate through injected service interfaces rather than imports of
  each other's internals.

### Migration and reversal

Splitting a module into a service later is additive: introduce the network call behind the existing
service interface, keep the contract package as the schema source of truth, and move the table
ownership with a documented expand/contract migration. Nothing in Phase 1 assumes a shared process
beyond the module boundary.

## Owner approval

Approved as part of Phase 1 execution. The choice to keep Activepieces out of this repository is
**not** a pending decision — it is a project constraint. The _edition/licensing_ and _deployment
topology_ of Activepieces remain owner decisions for Phase 5 (see ADR-0004).
