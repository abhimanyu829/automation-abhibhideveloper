# Phase 5 preflight — Stage 0 capability audit

Stage 0 of the controlled Phase 5 track, authorised after Round 45. Phase 5 consumes the
verified Phase 4 identity, tenant, workspace, membership and authorization services. It does
**not** create a second identity system, and it does **not** bypass tenant authorization.

**This document records capabilities; it does not enable them.** Every row carries an
classification and the evidence it rests on. A capability may only move from gated to enabled
with new evidence recorded in a later stage document — never by changing wording here.

- Phase 4 status: **NOT COMPLETE**. Its two deferred tests and all external blockers are
  tracked in [`../phase-4/phase-4-carry-over-register.md`](../phase-4/phase-4-carry-over-register.md).
- Method: read-only. Docker inspection through a redacting tool, unauthenticated `GET` to the
  running instance, and inspection of the repository. No paid or Enterprise API was called, no
  administrator credential was used, and no Activepieces database row was read or written.

## 1. Verified running baseline

Observed on the development host at the time of this audit.

| Component                                  | Image                                                                      | State                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------- |
| API (`ap-app`)                             | `ghcr.io/activepieces/activepieces:0.95.0`                                 | Up, healthy                                             |
| Worker (`activepieces-worker-1`)           | `ghcr.io/activepieces/activepieces:0.95.0`                                 | Up, healthy                                             |
| Ingress (`activepieces-ingress-ingress-1`) | `caddy:2.10.2-alpine`                                                      | Up, healthy; `8443→127.0.0.1:8443`, `80→127.0.0.1:8080` |
| Database (`ap-postgres`)                   | `pgvector/pgvector:0.8.0-pg14`                                             | Up, healthy                                             |
| Cache (`ap-redis`)                         | `redis:7.0.7`                                                              | Up, healthy                                             |
| Object storage (`ap-object-storage`)       | `versity/versitygw:v1.12.0`                                                | Up, healthy                                             |
| SaaS PostgreSQL / Redis / storage          | `postgres:18.7-alpine3.25`, `redis:8.12.2-alpine3.23`, `versitygw:v1.12.0` | Up, healthy                                             |

- `GET /api/v1/health` → `200 {"status":"Healthy"}`
- `GET /api/v1/flags` → `200`, 47 flags, `EDITION:"ee"`, `ENVIRONMENT:"prod"`
- Version pin: **0.95.0 holds.** It is asserted from the image tag on both app and worker;
  the build exposes no version endpoint (`/api/v1/version` → 404), so the tag is the evidence.

Non-secret runtime settings, read from container configuration:

```
AP_EDITION=ee
AP_EXECUTION_MODE=SANDBOX_CODE_ONLY
AP_NETWORK_MODE=STRICT
AP_PIECES_SYNC_MODE=OFFICIAL_AUTO
AP_CONTAINER_TYPE=APP
AP_FILE_STORAGE_LOCATION=S3
AP_TELEMETRY_ENABLED=false
AP_SSRF_ALLOW_LIST=10.213.248.10
AP_REUSE_SANDBOX=true
AP_WORKER_CONCURRENCY=1
```

`AP_NETWORK_MODE=STRICT`, `SANDBOX_CODE_ONLY`, the single-host SSRF allowlist and disabled
telemetry are all intact. Phase 5 must not weaken any of them.

## 2. Capability register

Classification vocabulary:

- **VERIFIED** — observed on the running deployment in this audit.
- **AVAILABLE (unauthenticated)** — reachable without credentials; usage still needs a design.
- **LICENSE-GATED** — the vendor gates it behind a paid plan or licence; **not** used, not
  called, not claimed.
- **INFRA-BLOCKED** — no code path exists that could exercise it yet (owner-held resource).
- **UNVERIFIED** — believed to exist, not observed here; may not be depended on.

| Capability                                                     | Evidence this run                                                                          | Classification                      | Phase 5 stance                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------- |
| Pinned release 0.95.0                                          | image tag on `ap-app` and worker                                                           | VERIFIED                            | Keep pinned. Upgrade needs a separately reviewed ADR.                                 |
| Edition is `ee`                                                | `AP_EDITION=ee`; flags `EDITION:"ee"`                                                      | VERIFIED                            | EE _code_ is deployed. Not evidence of a licence.                                     |
| Licence key present                                            | `/api/v1/license-key` → 404; no gated feature reported on                                  | **ABSENT**                          | Treat every ee feature as LICENSE-GATED.                                              |
| Commercial SaaS distribution of `ee` code                      | Phase 2 licence matrix; no vendor answer since                                             | **BLOCKED** (owner)                 | Unchanged open commercial question. No `ee` capability may be shipped or claimed.     |
| Flow, flow-version, draft, publish APIs                        | `/api/v1/flows` → 400 (parameter/auth), Phase 2 observed working with a project API key    | AVAILABLE with credentials          | Usable only per-project, per-deployment. Not licence-gated.                           |
| Official piece catalogue                                       | `GET /api/v1/pieces` → 200                                                                 | AVAILABLE (unauthenticated)         | Read-only use is fine; not a Phase 5 deliverable.                                     |
| Project creation (`POST /v1/projects`)                         | Phase 2: 402 `FEATURE_DISABLED` "Maximum limit"; `/api/v1/projects` → 403                  | LICENSE-GATED / plan-limited        | **Do not** work around with DB writes, private endpoints or shared admin credentials. |
| Cross-project API keys                                         | Phase 2 finding: documented as Platform/Enterprise capability                              | LICENSE-GATED                       | Not used.                                                                             |
| Platform administration (`/api/v1/platforms`, `/api/v1/users`) | both → 403 unauthenticated                                                                 | LICENSE-GATED                       | Never called. No platform admin credential exists in this repository.                 |
| Embedding (`ALLOWED_EMBED_ORIGINS` flag exists)                | flag present, no origin configured                                                         | LICENSE-GATED **and** INFRA-BLOCKED | No iframe, no token-minting, no customer editor in Phase 5.                           |
| SSO/SAML, audit-log retention, project members                 | `SAML_AUTH_ACS_URL` present, `SHOW_PROJECT_MEMBERS:false`, `AUDIT_LOG_RETENTION_DAYS:null` | LICENSE-GATED                       | Out of scope for this platform phase entirely.                                        |
| Public webhook ingress                                         | Phase 3 Gate E blocked (no public DNS/TLS, ADR-009)                                        | INFRA-BLOCKED                       | No customer-facing live activation.                                                   |
| Scheduling / trigger dispatch to internet                      | same gate; single-host SSRF allowlist                                                      | INFRA-BLOCKED                       | Not enabled for customers.                                                            |
| Sandboxed Code step                                            | `SANDBOX_CODE_ONLY`, `STRICT`, allowlist                                                   | VERIFIED                            | Preserved as-is. No relaxation.                                                       |
| Worker callbacks to the SaaS API                               | Phase 2/3 note: `${AP_FRONTEND_URL}/api/` under `STRICT`                                   | VERIFIED (running), known trap      | Any Phase 5 callback design must be allowlisted explicitly.                           |
| Version/OpenAPI discovery endpoints                            | `/api/v1/version`, `/api/v1/openapi.json` → 404                                            | UNVERIFIED                          | Do not generate clients from a spec that is not served here.                          |

Nothing in this register is "enabled". The default state of every integration surface in
Phase 5 is **closed**, and a `FEATURE_DISABLED`-style refusal is a correct and expected answer.

## 3. Phase 4 interfaces Phase 5 must consume

Phase 5 builds on these; it must not re-implement any of them.

| Interface                                                                                                   | Location                                              | Contract                                                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `AuthorizationModule`, `AUTHORIZATION_GUARDS` (`TenantGuard`, `PermissionGuard`)                            | `apps/api/src/authorization/authorization.module.ts`  | Route-level resolution then permission decision, in that order.                                                   |
| `AuthorizationEvaluator` (`resolveTenantContext`, `resolveWorkspaceContext`, `assertPermission`, `scopeOf`) | `apps/api/src/authorization/authorization.service.ts` | Tenant/workspace context comes from current membership, never from a client claim.                                |
| `TenantContext`, `WorkspaceContext`                                                                         | `apps/api/src/authorization/contexts.ts`              | Immutable, request-scoped, carries the verified ids and role/permission set.                                      |
| `requirePermission`, `CurrentTenantContext`, `CurrentWorkspaceContext` decorators                           | `apps/api/src/authorization/decorators.ts`            | Declarative authorization at the route boundary.                                                                  |
| `TenantService`, `WorkspaceService`                                                                         | `apps/api/src/tenancy/tenancy.module.ts`              | The only supported way to create or mutate tenants/workspaces.                                                    |
| `withTransaction` + `set_config('app.user_id'\|'app.tenant_id')`                                            | `apps/api/src/database` / `RequestScope`              | The only way to obtain an RLS-scoped transaction. Reading a forced-RLS table outside one returns zero rows.       |
| Audit events (`audit_events`, append-only, RLS-forced)                                                      | `apps/api/src/audit`                                  | Every security-relevant transition writes one.                                                                    |
| Permission catalogue                                                                                        | `apps/api/src/authorization/permissions.ts`           | `tenant.*`, `workspace.*`, `account.*`, `audit.read`. New Phase 5 permissions are added here, gated the same way. |

Non-negotiables for Phase 5:

1. No second identity, session or membership store. A workspace-to-automation binding is
   **data owned by the SaaS**, not an authentication surface.
2. No repository method that can be called without a tenant scope. Phase 5 tables are
   tenant-owned and get `ENABLE` **and** `FORCE ROW LEVEL SECURITY` plus policies, in a new
   forward migration.
3. A workspace is never "workflow-ready" until a real, licensed, verified binding says so.
   `unassigned` and `not_provisioned` are the only states Phase 5 may produce.

## 4. Phase 3 limitations carried into Phase 5

- Phase 3 is **partial**: public ingress and scheduling are gated (Gate E, ADR-009). No
  customer-facing live workflow activation in Phase 5, for any tenant.
- Execution containment is unchanged: no network, filesystem or environment access from a Code
  step. This is a product constraint, not a defect.
- Worker callbacks must be allowlisted host by host; the single-host allowlist today reflects
  that, and any new callback target is a deliberate, reviewed change.

## 5. Feature-gate policy (binding for every Phase 5 stage)

1. Gates are **server-side**. A hidden button is not a gate; a route that refuses is.
2. Default deny. A capability is off unless configuration and evidence both say on.
3. Every gate ships with a test that asserts the _closed_ direction, and the test names the
   refusal code.
4. Moving a capability from gated to enabled requires: licence or infrastructure evidence
   quoted in a document, plus the test that previously asserted closed now asserting open.
5. A disabled integration is never rendered as a completed feature: the API must answer with a
   stable refusal code, and the UI must show the documented state, not an empty success.

## 6. Blockers requiring owner action

| Blocker                                                            | Effect on Phase 5                                                         | Owner |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------- | ----- |
| No written vendor confirmation for shipping `ee` code commercially | every ee capability stays LICENSE-GATED                                   | owner |
| No Activepieces licence key                                        | project provisioning, embedding, cross-project keys unavailable           | owner |
| No public DNS/TLS (ADR-009)                                        | no webhook ingress, no scheduling to the internet, no customer activation | owner |
| No mail provider credentials                                       | invitation and verification delivery remains `MAIL_UNAVAILABLE`           | owner |
| No alert destination                                               | monitoring rules cannot page anyone                                       | owner |
| No git remote                                                      | no CI, so the `SEC-217` dependency gate stays a local command             | owner |

## 7. Security finding from this preflight

**Incident: local development secrets printed into an operator transcript.** The first audit
command that inspected the Activepieces container environment was written with a masking filter
that did not apply, and it echoed the values of `AP_JWT_SECRET`, `AP_POSTGRES_PASSWORD`,
`AP_S3_ACCESS_KEY_ID`, `AP_S3_SECRET_ACCESS_KEY`, `AP_REDIS_PASSWORD` and `AP_ENCRYPTION_KEY`.

- These are the local development stack's credentials. The stack is bound to `127.0.0.1` and is
  not reachable from any network.
- They are nonetheless compromised _as operator-visible data_ and must be treated as such: rotate
  `AP_JWT_SECRET`, `AP_ENCRYPTION_KEY`, the `ap_app` database password, the Redis password and the
  S3 keys before this stack is used for anything but local development, and before any backup of
  it is trusted. Rotation of `AP_ENCRYPTION_KEY` invalidates stored connection credentials and
  requires re-entering them — that is a deliberate, reviewed operation, not a hot fix.
- Corrective control: [`scripts/security/env-audit.mjs`](../../scripts/security/env-audit.mjs)
  now reads container environments and prints only `NAME`, a classification, `present|empty` and
  the value **length**. No audit question needs a value, so the tool has no code path that could
  print one. Use it instead of ad-hoc inspection.
- Recorded as `P4-KI-40` so it is not lost when Phase 5 documents take over the register.

## 8. Stage 0 exit criteria and what Stage 1 may do

Stage 0 exit criteria — all met by this document:

- [x] Version, edition and licence position established from the running deployment.
- [x] Every capability classified, with evidence, and none claimed beyond its evidence.
- [x] Phase 4 interfaces enumerated; non-negotiables stated.
- [x] Phase 3 limitations carried forward explicitly.
- [x] Feature-gate policy written before any gate is built.
- [x] Blockers attributed to their owners.
- [x] Preflight's own security incident recorded with a corrective control.

Stage 1 (design only, no integration) may now:

- Define the provider-neutral binding contract and its states (`unassigned`, `not_provisioned`,
  `provisioning_blocked`), with the reason code recorded per binding.
- Design the migration adding tenant-owned Phase 5 tables with FORCE RLS, a policy per table and
  the composite constraints that make a cross-tenant binding impossible.
- Design the server-side feature gate and its refusal code, plus the tests that assert the
  closed direction.

Stage 1 must not: call any gated Activepieces API, provision anything, mint any token, enable
any customer-visible automation action, or weaken STRICT/SANDBOX/SSRF controls.

## Appendix — commands used (all read-only)

```
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}}'
node scripts/security/env-audit.mjs ap-app
docker inspect ap-app --format '{{json .Config.Env}}'        # piped through the redactor/allowlist
docker port activepieces-ingress-ingress-1
node -e "fetch('http://127.0.0.1:8080/api/v1/flags')"        # GET only
node -e "fetch('http://127.0.0.1:8080/api/v1/health')"       # GET only
node -e "for (p of ['/api/v1/flows','/api/v1/projects','/api/v1/pieces','/api/v1/users','/api/v1/platforms','/api/v1/license-key','/api/v1/version']) fetch(...)"
```

No `POST`, `PUT`, `PATCH` or `DELETE` was issued to Activepieces during this audit, and no
Activepieces database was read or written.
