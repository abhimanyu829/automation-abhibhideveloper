# Phase 5 — Stage 5.5: the workspace automation surface and the embedded builder

Stage 5.5 was specified as "embedded builder frontend, only with verified entitlement/compatibility".
The entitlement is not verified, so what this stage could build is the part that does not depend on
it: the HTTP surface a customer actually calls, the server-side gates in front of it, the pinned SDK
loader, the embed component's lifecycle, and the CSP that constrains the iframe. The builder itself
is not claimed.

**Status: PARTIAL — implemented and verified under the closed gate; Gate E remains BLOCKED.**

---

## 1. What was built

| Area                                    | Artefact                                                            | State                                  |
| --------------------------------------- | ------------------------------------------------------------------- | -------------------------------------- |
| Workspace routes                        | `apps/api/src/integrations/activepieces/activepieces.controller.ts` | IMPLEMENTED_AND_VERIFIED               |
| Route behaviour + gates                 | `activepieces.workspace.service.ts`                                 | IMPLEMENTED_AND_VERIFIED (gates)       |
| Binding read                            | `apps/api/src/tenancy/automation-binding.service.ts`                | IMPLEMENTED_AND_VERIFIED               |
| Vendor error → HTTP                     | `apps/api/src/common/filters/exception-mapper.ts`                   | IMPLEMENTED_AND_VERIFIED               |
| Contract codes + schemas                | `packages/contracts/src/index.ts`                                   | IMPLEMENTED_AND_VERIFIED               |
| Startup configuration                   | `activepieces.module.ts`, `activepieces.tokens.ts`, `bootstrap.ts`  | IMPLEMENTED_AND_VERIFIED               |
| Pinned SDK loader                       | `apps/web/lib/embed-sdk.ts`                                         | IMPLEMENTED_AND_VERIFIED               |
| Embed component                         | `apps/web/components/activepieces-embed.tsx`                        | IMPLEMENTED_AND_VERIFIED (states only) |
| CSP + frame policy                      | `apps/web/next.config.ts`                                           | IMPLEMENTED_AND_VERIFIED               |
| Real iframe against a licensed instance | —                                                                   | **BLOCKED_BY_LICENSE**                 |

## 2. Route contract (as implemented)

Mounted under both selectors, matching the Phase 4 convention rather than the brief's shorter path:

```
GET  /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/capabilities   workspace.read
GET  /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/status         workspace.read
POST /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/embed-session  workspace.update
```

The brief proposed `/api/v1/workspaces/:workspaceId/activepieces/...`. The deviation is deliberate:
`TenantGuard` resolves a workspace selector against the caller's own memberships, and every Phase 4
workspace route already carries the tenant in the path. A second, flat spelling of the same resource
would be a second authorization path to keep correct. Recorded in `docs/phase-5/api-contract.md`.

Three routes and no more. There is no proxy route: a client cannot ask this server to reach a vendor
path, and the workspace is always the one the session resolved.

### Gate order in `POST embed-session`

1. `AuthGuard` → session required;
2. `CsrfGuard` → cookie-authenticated write;
3. `TenantGuard`/`PermissionGuard` → `workspace.update`, so viewers are refused before any licence
   question is asked;
4. rate limit `sensitiveBucket('activepieces-embed-session', …)` → 429 with `retry_after_seconds`;
5. role mapping (`mapSaasRoleToVendorRole(workspaceRole ?? tenantRole)`) → no vendor-expressible role,
   no token;
6. **capability gate** (`requireCapability('embed_session')`) → with no licence,
   `403 ACTIVEPIECES_FEATURE_NOT_LICENSED`;
7. binding read inside tenant scope;
8. external identity resolution (idempotent);
9. `PROJECT_NOT_PROVISIONED` if the binding carries no project reference;
10. mint, then audit.

Step 6 before step 7–9 is the ordering fix this stage produced. The first implementation checked the
binding before the licence, which answered `409 PROJECT_NOT_PROVISIONED` — a missing project that
nothing in this deployment can create — instead of the commercial refusal that actually applies.
Reporting the consequence instead of the cause would have sent every customer to the wrong remedy.

### Error mapping

`exception-mapper.ts` now maps the Phase 5 codes to statuses in one table: licence/role refusals 403,
state conflicts 409 (`PROJECT_NOT_PROVISIONED`, `BINDING_MISMATCH`, `PHASE3_INGRESS_NOT_READY`),
resource 404, vendor outage 503, timeout 504, incompatible release 502, rate limit 429. A vendor
refusal must not arrive as 500: that is what makes a commercial decision look like a bug.

## 3. Configuration handling change

`ActivepiecesModule` previously read `process.env` inside a provider factory. Every other module in
this repository takes configuration as an injected value (`PlatformConfigModule`, "Modules must never
read `process.env`"), and the deviation had a concrete consequence: a test that set
`ACTIVEPIECES_BASE_URL` through the harness override had no effect, so `instance_health` reported
`NOT_CONFIGURED` against a running instance.

The module is now `ActivepiecesModule.register(resolved)`; `bootstrap.createApplication` parses the
vendor environment from the same map it validated and passes the result, and `AppModule.register`
forwards it. Tokens moved to `activepieces.tokens.ts` so a provider can inject `ACTIVEPIECES_CONFIG`
without importing the module that provides it — a service importing its own module is how DI graphs
acquire cycles that only appear as an opaque startup abort.

Consequence for tests: a suite that wants a real health probe passes `ACTIVEPIECES_BASE_URL` in its
overrides, and nothing else, which is exactly what `activepieces-workspace.test.ts` does.

## 4. Verification

| Command                                                                                                          | Result                             |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `pnpm --silent tsc --noEmit -p tsconfig.json` (api)                                                              | pass, exit 0                       |
| `pnpm --silent typecheck` (web)                                                                                  | pass, exit 0                       |
| `pnpm lint` (root, eslint over the repository)                                                                   | pass, exit 0                       |
| `pnpm --silent vitest run --config vitest.integration.config.ts test/integration/activepieces-workspace.test.ts` | **7/7**                            |
| `pnpm --silent vitest run --config vitest.config.ts test/embed-sdk.test.ts test/activepieces-embed.test.tsx`     | **27/27** (19 + 8)                 |
| `pnpm --silent vitest run --config vitest.unit.config.ts`                                                        | see `docs/phase-5/test-results.md` |
| `pnpm --silent vitest run --config vitest.integration.config.ts`                                                 | see `docs/phase-5/test-results.md` |

### The route suite, case by case

| Test                      | Assertion that would fail if the control were absent                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `P5-055/P5-062` anonymous | 401 `UNAUTHENTICATED` — no route is reachable without a session                                                                                                                                                                      |
| `P5-062` non-member       | 403/404, and the response body does not contain the workspace id                                                                                                                                                                     |
| `P5-007`                  | registry reports `embed_session = LICENSE_GATED`, `instance_health = AVAILABLE`, `version 0.95.0`, `licenceConfirmed false`, `phase3IngressReady false`; activation family not `AVAILABLE`; no credential-shaped text in the payload |
| `P5-010`                  | real probe against the pinned instance: `healthy true` **and** `licenceConfirmed false` in one response; `embed.refusalCode = ACTIVEPIECES_FEATURE_NOT_LICENSED`; `embed.origin null`; `binding.provisioned false`                   |
| `P5-180`                  | the same cookies without `x-csrf-token` are refused, and the refusal carries no token-shaped string                                                                                                                                  |
| `P5-014/P5-042`           | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` with no `eyJ`-shaped text and no vendor detail                                                                                                                                               |
| `P5-070`                  | a `workspace_viewer` reads `status` (200) and is refused `embed-session` with 403 `FORBIDDEN` — the authorization refusal, not the licence refusal, which is what stops a licence ever becoming a bypass                             |

What these tests deliberately do **not** claim: that a licensed instance accepts a minted token, or
that an iframe renders. Both are Gate E, both are blocked, and the component renders
`licence_disabled` by default rather than pretending otherwise.

## 5. Frontend

`createEmbedSdkLoader` takes `{ document, readGlobal, version? }`. The change from a `window` field was
forced by the type system and is correct on its own terms: `Window & typeof globalThis` has no
properties in common with a structural interface, so a caller could not pass the real global at all.
The reader is narrowed by `readEmbedSdkGlobal`, which also requires the global to expose `init` — a
stub without it is not the SDK, and discovering that later produces a worse message.

Unchanged properties, all still asserted: exact pinned URL (`0.17.0`), `async === false`,
`defer === false`, one script per document, retryable failure, `SDK_GLOBAL_MISSING` when the asset
loads but exposes nothing, route allowlist that rejects query strings and foreign shapes, and the
component's keyed-by-`workspaceId` lifecycle that aborts an in-flight token request on switch.

## 6. Blockers (unchanged by this stage)

| Blocker                                                            | Owner              | Effect here                                                                                                                |
| ------------------------------------------------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| No Activepieces licence, no written commercial confirmation        | Product/commercial | `embed_session` is `LICENSE_GATED`; no token is ever minted; Gate D and Gate E stay BLOCKED                                |
| No project provisioning on this edition                            | Vendor edition     | bindings cannot carry a project reference, so `PROJECT_NOT_PROVISIONED` is the only reachable answer past the licence gate |
| No public embed origin / staging DNS/TLS                           | Infrastructure     | `embed.origin` is null; the component cannot reach a real instance even if licensed                                        |
| Phase 3 Gate E (public ingress, webhook/schedule activation)       | Phase 3 owner      | activation family stays non-`AVAILABLE`; no route in this stage can enable it                                              |
| `P4-KI-40` — local dev secrets were printed once and need rotation | Owner              | rotation still required before any non-development use                                                                     |

## 7. Files

Added: `activepieces.controller.ts`, `activepieces.workspace.service.ts`,
`activepieces.tokens.ts`, `automation-binding.service.ts`,
`apps/api/test/integration/activepieces-workspace.test.ts`.
Changed: `activepieces.module.ts`, `app.module.ts`, `bootstrap.ts`, `exception-mapper.ts`,
`packages/contracts/src/index.ts`, `apps/web/lib/embed-sdk.ts`,
`apps/web/components/activepieces-embed.tsx`, `apps/web/test/embed-sdk.test.ts`,
`apps/api/test/unit/activepieces-config.test.ts`.

## 8. What the next stage inherits

- A verified, gated read surface for capabilities and status, so Stage 5.6 can add flow and run routes
  behind the same guard stack and the same refusal table.
- A single place where a vendor error becomes an HTTP status (`VENDOR_CODE_STATUS`), which the flow
  and run routes must extend rather than duplicate.
- `AutomationBindingService.isProvisioned` as the only test of "does this workspace have a project":
  every later route must use it rather than reading the state name.
