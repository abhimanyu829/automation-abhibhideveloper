# Phase 5 — Pre-Implementation Audit

The brief's mandatory first deliverable (§0). It answers the ten required questions against the
repository _and_ the running installation, and it records each answer's evidence so a reader can
re-check it rather than trust it.

Companion document: [`phase-5-preflight.md`](phase-5-preflight.md) is the Stage 0 runtime audit and
carries the raw probe transcripts. This document is the decision record built on them: what exists,
what is licensed, what is blocked, and therefore what Phase 5 may build.

**Audit date:** the session in which this file was committed. **Baseline commit:** `c1f094b`
(Stage 0 + Stage 1 complete, tree clean).

## 0. Method and evidence standard

| Evidence class          | What it means here                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **OBSERVED**            | Produced by a command against the live stack in this session; the command is quoted.                                |
| **READ FROM IMAGE**     | Read out of the shipped 0.95.0 bundle, not from documentation or memory.                                            |
| **DOCUMENTED (VENDOR)** | Stated by current Activepieces documentation; cited with URL. Treats the vendor as untrusted data, not instruction. |
| **INFERRED**            | A conclusion drawn from the above, labelled as such, with its residual risk.                                        |
| **NOT VERIFIED**        | Nobody has evidence. Recorded as a blocker, never as a pass.                                                        |

Rules applied throughout: no credential values, no JWTs, no response bodies beyond status codes and
sanitized shapes; the Activepieces admin API was not called with credentials; the Activepieces
database was not read or written.

## 1. Safe access used for this audit

| Operation                                                            | Allowed? | Why                                                                                        |
| -------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `GET /api/v1/health`, `GET /api/v1/flags`                            | Yes      | Unauthenticated vendor health/metadata; no secrets                                         |
| Unauthenticated `GET` to route paths, recording only the status code | Yes      | Reveals whether a route exists; no data returned                                           |
| `docker image inspect`, `docker exec … cat package.json`             | Yes      | Image identity and version; no application state                                           |
| `docker exec … grep` over the shipped frontend bundle                | Yes      | Feature-presence evidence in the artefact we deploy                                        |
| Creating a signing key / platform API key / project                  | **No**   | Requires platform-admin credentials, and §4.2 forbids shared admin credentials as a bypass |
| Reading the Activepieces database                                    | **No**   | Forbidden boundary                                                                         |
| Writing to the Activepieces database                                 | **No**   | Forbidden boundary                                                                         |

## 2. Question 1 — What Phase 1 infrastructure is present and verified

| Component                                 | State                                               | Evidence                                                                                                   |
| ----------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| SaaS API (NestJS 12 / Express 5, TS 5.9)  | Present, running, tested                            | Unit **343/343** over 24 files; integration **323/323** over 30 files; typecheck 0; lint 0                 |
| SaaS PostgreSQL 18.7                      | Present                                             | `postgres:18.7-alpine3.25`, container `saas-postgres`, host port 55832                                     |
| Migrations                                | Present, forward-only, checksummed, advisory-locked | `apps/api/migrations/0001…0007`, applied 7 / pending 0                                                     |
| SaaS Redis 8.12                           | Present                                             | Separate namespace from Activepieces Redis                                                                 |
| Object storage                            | Present                                             | `versitygw:v1.12.0`                                                                                        |
| Backend network                           | Present                                             | `saas-platform-backend`                                                                                    |
| Configuration validation                  | Present                                             | Startup validation + `apps/api/test/unit/config*` coverage                                                 |
| Web app (Next.js 16.5.1)                  | Present                                             | `apps/web`; **known defect `P4-KI-33`** (browser client `baseUrl: ''` with no proxy)                       |
| Credential separation SaaS ↔ Activepieces | Verified distinct                                   | Different Postgres containers, different Redis, different secrets (names only observed; values never read) |

**Phase 1 blockers, unchanged and not fixable by this phase:** no Git remote (so no remote CI), no
staging DNS/TLS, no alert destination, no mail-provider credentials.

## 3. Question 2 — What Activepieces services and configuration are deployed

```
$ docker image inspect ghcr.io/activepieces/activepieces:0.95.0 --format '{{.Created}}'
2026-12-14T09:20:05.875977156Z
$ docker image inspect ghcr.io/activepieces/activepieces:0.95.0 --format '{{index .RepoDigests 0}}'
ghcr.io/activepieces/activepieces@sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39
$ docker exec ap-app cat /usr/src/app/package.json   # first lines
{"name":"activepieces","version":"0.95.0", …}
```

| Service                 | Image                                                | Role               | Verified                                                       |
| ----------------------- | ---------------------------------------------------- | ------------------ | -------------------------------------------------------------- |
| `ap-app`                | `ghcr.io/activepieces/activepieces@sha256:bd0e6e93…` | API + UI           | `/api/v1/health` → `200 {"status":"Healthy"}`                  |
| `activepieces-worker-1` | same digest                                          | Executor           | Phase 2 sandbox evidence (parent-phase, not re-run this audit) |
| `ap-postgres`           | `pgvector/pgvector:0.8.0-pg14`                       | Vendor DB          | Isolated from SaaS Postgres                                    |
| `ap-redis`              | 7.0.7                                                | Vendor queue/cache | Isolated from SaaS Redis                                       |
| `ap-object-storage`     | `versitygw:1.12.0`                                   | Run logs           | Phase 2 evidence                                               |
| ingress                 | `caddy:2.10.2-alpine`                                | TLS front          | `8443→127.0.0.1:8443`, `80→127.0.0.1:8080`                     |

Non-secret configuration (names and safe values only):

```
AP_EDITION=ee              AP_ENVIRONMENT=prod         AP_EXECUTION_MODE=SANDBOX_CODE_ONLY
AP_NETWORK_MODE=STRICT     AP_TELEMETRY_ENABLED=false   AP_PIECES_SYNC_MODE=OFFICIAL_AUTO
AP_WORKER_CONCURRENCY=1    AP_REUSE_SANDBOX=true        AP_SSRF_ALLOW_LIST=10.213.248.10
```

Runtime flags (§`GET /api/v1/flags`, 47 keys, sanitized):

```
EDITION="ee"                     ENVIRONMENT="prod"          SHOW_PROJECT_MEMBERS=false
ALLOWED_EMBED_ORIGINS=[]         CLOUD_AUTH_ENABLED=true     PROJECT_RATE_LIMITER_ENABLED=false
AUDIT_LOG_RETENTION_DAYS=null    SAML_AUTH_ACS_URL="http://127.0.0.1:8080/api/v1/authn/saml/acs"
```

Two of these matter for Phase 5 and are new findings relative to the Stage 0 preflight:

1. **`ALLOWED_EMBED_ORIGINS` is an empty array.** The embed configuration surface exists in this
   edition but has no allowed origin configured. Even with a licence, an iframe cannot be
   authorised from a SaaS origin until an operator sets this to the SaaS origin. That is a
   configuration prerequisite, not something Phase 5 code can arrange for itself.
2. **`PROJECT_RATE_LIMITER_ENABLED=false`.** There is no vendor-side project rate limiting in this
   deployment, so SaaS-side rate limits are the only back-pressure. This raises the weight of
   `P5-166`/`P5-167` (SaaS rate limits) rather than lowering it.

## 4. Question 3 — Which Phase 2 execution/security tests are reproducible

| Phase 2 guarantee                                     | Reproducible now? | Command / note                                                                      |
| ----------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------- |
| Destroy-and-rebuild suite (90/90 reported)            | Yes, by design    | `infra` scripts; **not re-run this audit** — no changes touch that path             |
| Real worker execution + deliberate failure            | Yes               | Worker container present; Phase 2 evidence recorded                                 |
| Four sandbox escape attempts denied                   | Yes               | `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY` + `AP_NETWORK_MODE=STRICT` observed unchanged |
| Run logs written to and retrieved from object storage | Yes               | `ap-object-storage` present                                                         |
| Backup/restore against throwaway DB as `ap_app`       | Yes               | Phase 2 procedure                                                                   |
| Wrong key / corrupted archive rejected before writes  | Yes               | Phase 2 procedure                                                                   |
| Code steps have no network/fs/env access              | Yes               | Preserved; Phase 5 must not weaken it                                               |

Phase 5's obligation here is regression: `P5-187`, `P5-188`, `P5-189`, `P5-190`, `P5-191` re-run
these rather than re-derive them.

## 5. Question 4 — Which Phase 3 gates passed and which remain blocked

| Gate                                            | Status                   | Consequence for Phase 5                                                                                                                      |
| ----------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker/execution gates                          | Reported passing         | Run visibility is meaningful; execution evidence exists                                                                                      |
| **Gate E — public ingress / TLS**               | **BLOCKED**              | No public HTTPS origin, so no webhook ingress and no verified scheduling. `P5-139`…`P5-143` stay BLOCKED; `activation_available` stays false |
| Webhook-triggered flows                         | **NOT VERIFIED**         | Must not be presented as working                                                                                                             |
| Scheduled flows                                 | **NOT VERIFIED**         | Must not be presented as working                                                                                                             |
| Network security controls (`STRICT`, SSRF list) | Passing, must not weaken | `P5-172`…`P5-174`, `P5-187`                                                                                                                  |

## 6. Question 5 — Which Phase 4 APIs are implemented and usable

Inventory verified by reading the module tree and the recorded API shapes (all covered by the
323-passing integration suite):

| Capability                      | Module                                                                                          | Surface                                                                                                                         | Phase 5 use                                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Registration / login / sessions | `src/identity/*`                                                                                | `/api/v1/auth/*` (register, login, logout, logout-all, `/me`, email verification, MFA, recovery)                                | Session authority for embed-session minting                       |
| Tenants                         | `src/tenancy/tenant.service.ts`                                                                 | `POST/GET/PATCH /api/v1/tenants`, `/tenants/:id/members`                                                                        | Tenant resolution + ownership                                     |
| Workspaces                      | `src/tenancy/workspace.service.ts`                                                              | `GET/POST/PATCH /api/v1/tenants/:tenantId/workspaces`                                                                           | Binding target                                                    |
| Memberships / invitations       | `src/tenancy/*`, `src/identity/invitation*`                                                     | invite, accept, revoke, role change, list                                                                                       | Role mapping, revocation tests                                    |
| Authorization                   | `src/authorization/*` (`AuthorizationModule`, `AUTHORIZATION_GUARDS`, `AuthorizationEvaluator`) | `resolveTenantContext`, `resolveWorkspaceContext`, `assertPermission`, `scopeOf`; `@RequirePermission` decorators               | Every Phase 5 route authorizes through this, not a parallel check |
| Permission catalogue            | migration `0003`                                                                                | owner/admin/editor/viewer/billing/support roles                                                                                 | Permission matrix for `P5-055`…`P5-070`                           |
| Audit                           | audit tables + service                                                                          | append-only events with actor/tenant/workspace/action/outcome                                                                   | `P5-193`…`P5-201`                                                 |
| Automation binding              | `src/tenancy/automation-binding.ts` + migration `0002`/`0007`                                   | `automation_environment_bindings` (`unassigned` / `not_provisioned` / `provisioning_blocked` + reason), FORCE RLS, composite FK | The mapping table Phase 5 extends                                 |
| Capability gate                 | `src/tenancy/automation-capability.ts` (Stage 1)                                                | `evaluateAutomationCapability`, `assertAutomationProvisioningAllowed`, `FEATURE_DISABLED`                                       | The licence gate every later stage consults                       |

Isolation properties Phase 5 inherits and must not regress: `FORCE ROW LEVEL SECURITY`,
transaction-local `set_config(..., true)`, deny-by-default on missing/malformed context, runtime
role `saas_app` (non-superuser, non-`BYPASSRLS`, non-owner), pooled-connection isolation, zero rows
at null scope.

## 7. Question 6 — Which Phase 4 requirements remain incomplete

Full detail in [`../phase-4/phase-4-carry-over-register.md`](../phase-4/phase-4-carry-over-register.md).
Summary, unchanged by this audit:

| Item                                           | Status           | Why it stays open                                                                                                             |
| ---------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `RLS-187`, `RLS-188`                           | **DEFERRED**     | No real background-job subject exists. Not passed, not counted as passed, and not to be satisfied by inventing a scheduler    |
| Git remote → remote CI → `SEC-217`             | BLOCKED (owner)  | No remote; local gates run, CI does not                                                                                       |
| Mail provider credentials                      | BLOCKED (owner)  | Verification/reset mail is captured in test harness only                                                                      |
| Staging DNS/TLS                                | BLOCKED (owner)  | Same root cause as Phase 3 Gate E                                                                                             |
| Alert destination                              | BLOCKED (owner)  | Metrics exposed, delivery unproven                                                                                            |
| `P4-KI-09`, `P4-KI-33`, `P4-KI-39`, `P4-KI-40` | Open, documented | Pre-existing defects; `P4-KI-40` (development secrets printed into a transcript) requires rotation before non-development use |

**Phase 4 is NOT COMPLETE.** Nothing in this audit or in Phase 5 changes that sentence.

## 8. Question 7 — Which Activepieces capabilities are available under the installed edition/licence

| Capability                          | Classification                      | Basis                                                                                                                                                    |
| ----------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health / flags                      | **VERIFIED**                        | `200` observed                                                                                                                                           |
| Piece catalogue (read)              | **VERIFIED**                        | `/api/v1/pieces` → `200` unauthenticated                                                                                                                 |
| Deployment contains Enterprise code | **VERIFIED**                        | `EDITION=ee`; `/api/v1/signing-keys` → `403` (route exists, protected); `/api/v1/platforms` → `403`                                                      |
| Enterprise **licence**              | **ABSENT**                          | No key held; no gated feature reported enabled (`SHOW_PROJECT_MEMBERS=false`, `AUDIT_LOG_RETENTION_DAYS=null`)                                           |
| Platform API keys (multi-project)   | **LICENSE-GATED / PROHIBITED PATH** | `/api/v1/platform-api-keys` → `404` in this build; creating any such key needs platform-admin credentials, which §4.2 forbids as a bypass                |
| Embedding the builder               | **LICENSE-GATED**                   | Vendor: "Embedding is available on our enterprise plan" (docs/embedding/overview); `ALLOWED_EMBED_ORIGINS=[]`                                            |
| Signing keys for embed JWTs         | **LICENSE-GATED + ADMIN-GATED**     | Route `/api/v1/signing-keys` → `403`; keys are created in Platform Admin → Developers → Embedding, i.e. an admin UI action                               |
| Project provisioning                | **BLOCKED**                         | Free plan answered `402 FEATURE_DISABLED` on a second project (Phase 2)                                                                                  |
| Cross-project administration        | **LICENSE-GATED**                   | `/api/v1/projects` → `403`; `/api/v1/platforms` → `403`                                                                                                  |
| Flows / users API                   | **AUTH-GATED**                      | `/api/v1/flows` → `400` (exists, needs params/auth); `/api/v1/users` → `403`; `/api/v1/runs`, `/api/v1/connections` → `404` at that top-level path shape |
| Commercial SaaS redistribution      | **UNRESOLVED (owner/vendor)**       | No written confirmation on record                                                                                                                        |

**Conclusion: every Phase 5 capability that needs the builder or multi-project provisioning is
licence-gated, and no licence exists.** Phase 5 therefore builds the vendor-neutral layer and keeps
paid paths disabled — the path §4.2 prescribes.

## 9. Question 8 — Which APIs, embedding features, SDK functions and project capabilities are actually available in 0.95.0

### 9.1 Route existence (status code only, unauthenticated)

```
404 /api/v1/platform-api-keys      404 /api/v1/embed          404 /api/v1/runs
403 /api/v1/signing-keys           403 /api/v1/projects       404 /api/v1/connections
400 /api/v1/flows                  403 /api/v1/users          403 /api/v1/platforms
200 /api/v1/pieces                 200 /api/v1/health         404 /api/v1/authn
```

`403` proves the route exists and is protected; `404` proves it is absent at that path. This
distinction is why "the docs mention it" was never treated as "it exists".

### 9.2 Project roles (read from the shipped bundle, not from memory)

```
$ docker exec ap-app sh -lc 'grep -rohF -e VIEWER -e EDITOR -e ADMIN /usr/src/app/dist/packages/web/assets/index-J_qLv9RL.js | sort | uniq -c'
     22 ADMIN
      6 EDITOR
      6 VIEWER
```

So the installed release's project-role vocabulary is `ADMIN` / `EDITOR` / `VIEWER` — three roles,
not five. SaaS's owner/admin/editor/viewer/billing/support model is **broader** than the vendor's,
which means the mapping must be lossy in one direction and the SaaS backend must keep enforcing the
finer distinctions (`P5-076`, `P5-070`). Anything the vendor cannot express stays enforced in SaaS.

### 9.3 Embed SDK compatibility (the brief's explicit warning, checked rather than assumed)

The docs' current SDK is 0.17.0 (10/26/2026) and it "requires an Activepieces release that includes
PR #17106". The image was built **2026-12-14**, after that date. Feature-presence evidence from the
builder bundle we actually deploy:

| SDK version                                       | Option it introduced | Token count in shipped bundle | Conclusion          |
| ------------------------------------------------- | -------------------- | ----------------------------- | ------------------- |
| 0.13.0 `hideGlobalSearch`                         | requires PR #14135   | 6                             | server side present |
| 0.14.0 `initialRoute`, `configure()` teardown     | —                    | 9 / n-a                       | server side present |
| 0.15.0 `formulasDocsUrl`                          | —                    | 5                             | server side present |
| 0.16.0 `gtmContainerId`, `clarityProjectId`       | requires PR #15442   | 6 / 6                         | server side present |
| 0.17.0 `hideReplaceConnection`, `hideConnections` | requires PR #17106   | 6 / 6                         | server side present |

**Inference (labelled):** the installed server implements the embed-option surface each SDK release
requires up to and including 0.17.0, so the pin for Phase 5 is **SDK 0.17.0, exact URL, no floating
version**. Residual risk: token presence in the builder bundle is UI-side evidence; the full
server-side acceptance of a 0.17.0 SDK session cannot be proven without a licence, and `P5-090`
therefore stays BLOCKED.

Additional documented constraints, re-verified on the live vendor page rather than taken from the
brief: the current docs pin `https://cdn.activepieces.com/sdk/embed/0.17.0.js`, and state "The
following scripts shouldn't contain the `async` or `defer` attributes" — so the loader must be a
blocking script tag. The 0.17.0 `configure` parameters `embedding.hideReplaceConnection` and
`embedding.builder.hideConnections` are documented on that same page and present in the shipped
bundle (§9.3). The SDK receives `jwtToken` and exchanges it, and the private signing key never
leaves the SaaS ("it will not be stored in Activepieces" — docs/embedding/provision-users).

### 9.4 Embed authentication shape (documented; claims to be verified against source at

implementation time)

RS256 + `kid`, version-specific claims (`v3`/`v4`), `externalUserId`, `externalProjectId`,
`role`, name fields, short `exp`. Phase 5 Stage 4 may build this only behind the licence gate;
Stage 1 already ships the gate that refuses without written confirmation.

## 10. Question 9 — Which external infrastructure prerequisites are missing

| Prerequisite                                                                   | Owner            | Blocks                                                      |
| ------------------------------------------------------------------------------ | ---------------- | ----------------------------------------------------------- |
| Written Activepieces licence / commercial confirmation for SaaS redistribution | owner + vendor   | Embedding, signing keys, provisioning, the whole `ee` path  |
| `ALLOWED_EMBED_ORIGINS` set to the SaaS origin                                 | owner + operator | Any iframe, even if licensed                                |
| Public DNS + TLS for the SaaS origin and the Activepieces embed origin         | owner            | Phase 3 Gate E, embed origin, CSP `frame-src` validation    |
| Git remote                                                                     | owner            | Remote CI, `SEC-217` release gate                           |
| Mail provider credentials                                                      | owner            | Real verification/reset mail                                |
| Alert destination                                                              | owner            | Alert delivery (metrics/logs can be exposed, not delivered) |

## 11. Question 10 — What Phase 5 can implement now, what is licence-gated, what is blocked by another phase

| Work                                                                           | Now?                                               | Classification at completion                                        |
| ------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------- |
| Capability registry + adapter contract + config validation + error model       | **Yes**                                            | IMPLEMENTED_AND_VERIFIED (unit level)                               |
| Vendor-neutral client with TLS/host allowlist/timeouts/redaction/error mapping | **Yes**, against health + one unauthenticated read | IMPLEMENTED_AND_VERIFIED for supported reads; everything else gated |
| Workspace↔project mapping table, opaque IDs, tenant-scoped access, idempotency | **Yes**                                            | IMPLEMENTED_AND_VERIFIED (isolation provable with real `saas_app`)  |
| Binding state + reason persistence (Stage 1, done)                             | **Done**                                           | IMPLEMENTED_AND_VERIFIED                                            |
| Embed-session endpoint issuing RS256 JWTs                                      | Buildable behind the gate; **cannot be verified**  | IMPLEMENTED_BUT_LICENSE_GATED                                       |
| Embedded builder UI, pinned SDK 0.17.0, CSP                                    | Buildable behind the gate; iframe cannot load      | IMPLEMENTED_BUT_LICENSE_GATED / BLOCKED_BY_INFRASTRUCTURE           |
| Workflow/run listing through a licensed platform API                           | **No**                                             | BLOCKED_BY_VENDOR (no licence, no platform key)                     |
| Project provisioning                                                           | **No**                                             | BLOCKED_BY_VENDOR (402 on this plan)                                |
| Activation (webhook/scheduled) exposure                                        | **No**                                             | BLOCKED_BY_INFRASTRUCTURE (Phase 3 Gate E)                          |
| Connections UX                                                                 | Buildable behind the gate only                     | BLOCKED_BY_VENDOR                                                   |
| Threat model, audit events, metrics, rate limits, runbook                      | **Yes**                                            | IMPLEMENTED_AND_VERIFIED                                            |
| Phase 1–4 regression re-runs                                                   | **Yes**                                            | Required at Stage 9                                                 |

Never in Phase 5: direct Activepieces database access, undocumented endpoints, shared admin
credentials as a bypass, database writes to simulate provisioning, a per-tenant deployment to dodge
the plan limit, or a fake scheduler to close `RLS-187`/`RLS-188`.

## 12. Licence decision register (§4.1 of the brief)

| Question                                                | Answer                                                                                                                                                                                    | Basis                                                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Exact edition and licence state                         | Edition `ee`, **no licence key**                                                                                                                                                          | `AP_EDITION=ee`, flags, no gated feature enabled                        |
| Is embedding the builder licensed?                      | **No**                                                                                                                                                                                    | Vendor docs: enterprise plan; no key                                    |
| Is commercial multi-tenant SaaS operation permitted?    | **Unresolved**                                                                                                                                                                            | No written vendor confirmation; not inferable from MIT core             |
| Are project provisioning / cross-project APIs included? | **No**                                                                                                                                                                                    | `402 FEATURE_DISABLED`; platform keys unavailable and admin-gated       |
| Is the SDK/JWT provisioning flow included?              | **Unavailable in practice**                                                                                                                                                               | `/api/v1/signing-keys` → `403`; key creation is a platform-admin action |
| Tenant/user/project/execution limits                    | Unknown; plan limits already bit once (second project rejected)                                                                                                                           | Phase 2 evidence                                                        |
| Branding/domain/piece/data restrictions                 | Unknown                                                                                                                                                                                   | Requires the licence agreement                                          |
| Vendor confirmation reference and effective date        | **None on record**                                                                                                                                                                        | —                                                                       |
| Features unavailable without entitlement                | Embedding, signing keys, embedding origins, platform API keys, project provisioning, cross-project admin, project members UI (`SHOW_PROJECT_MEMBERS=false`), audit log retention (`null`) | §8 above                                                                |

## 13. Proposed ADRs

Existing sequence, verified on disk: `docs/adr/0001…0006` (Phase 1), `docs/phase-2/architecture-decisions/ADR-001…006`, `docs/phase-3/architecture-decisions/ADR-007…010`. No Phase 4 ADR files exist, and a code comment referencing "ADR-012" in the Phase 4 binding module has no matching record, so that reference is stale documentation rather than an issued ADR.

Phase 5 ADRs therefore start at **ADR-011**:

| Number  | Subject                                                                 |
| ------- | ----------------------------------------------------------------------- |
| ADR-011 | Activepieces adapter boundary and single-egress rule                    |
| ADR-012 | Workspace↔project identity mapping and opaque external IDs              |
| ADR-013 | Embed token issuance, signing-key custody and rotation                  |
| ADR-014 | SDK pinning (0.17.0) and compatibility policy                           |
| ADR-015 | Licence and capability gating (default-closed, reason-bearing refusals) |
| ADR-016 | Activation dependency on Phase 3 Gate E                                 |

## 14. Gate A assessment

| Criterion                                                                | Status                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Repository audited                                                       | PASS                                                                         |
| Version identified (0.95.0, digest `sha256:bd0e6e93…`, built 2026-12-14) | PASS                                                                         |
| Edition and licence state identified (`ee`, no key)                      | PASS                                                                         |
| Phase 3 dependency register                                              | PASS                                                                         |
| Phase 4 dependency register                                              | PASS                                                                         |
| Licence decision register                                                | PASS (eight of nine answered; commercial permission unresolved by the owner) |
| Assumptions documented                                                   | PASS                                                                         |

**Gate A: PASS**, with the explicit consequence that Gates D, E and G cannot pass in Phase 5 while
the licence remains absent, and Gate F stays partially blocked by Phase 3 Gate E.

Proceeding to Stage 5.1 is authorised: capability registry, adapter contract, configuration
validation, health diagnostics, error model, version guard. Stage 5.1 builds no vendor call that
this audit did not classify as available.
