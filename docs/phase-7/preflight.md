# Phase 7 preflight — measured, not assumed

Recorded before any Phase 7 code. Every capability carries exactly one label:
`VERIFIED_EXISTING`, `IMPLEMENT_IN_PHASE_7`, `OWNER_BLOCKED_CREDENTIALS`, `LICENSE_BLOCKED`,
`INFRA_BLOCKED`, `OUT_OF_SCOPE`.

## 1. Stack actually present

| Concern         | Reality in this repository                                                                                                     | Label             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| Backend         | NestJS 12 + Express 5 on TypeScript 5.9 (commonjs, `strict`, `noUncheckedIndexedAccess`)                                       | VERIFIED_EXISTING |
| Database        | PostgreSQL 16 via raw `pg` 8 (`DatabaseService`, `runScoped`), FORCE RLS on tenant tables                                      | VERIFIED_EXISTING |
| Migrations      | `apps/api/migrations/NNNN_*.sql`, checksummed + advisory-locked runner; 10 applied, 0 pending                                  | VERIFIED_EXISTING |
| Redis           | `ioredis` via `CacheService` (one lazily-connected client) + `RateLimitService` (fixed-window, `unavailable` on Redis failure) | VERIFIED_EXISTING |
| Package manager | pnpm 11 workspace (`apps/api`, `apps/web`, `packages/contracts`)                                                               | VERIFIED_EXISTING |
| Secrets         | AES-256-GCM envelope with per-row `keyId` and purpose-bound AAD (`MfaSecretService`) — the approved primitive                  | VERIFIED_EXISTING |
| Deployment      | Docker Compose under `infra/`; Activepieces stack already pinned there                                                         | VERIFIED_EXISTING |

## 2. Authorization and tenant context to reuse

| Need                 | Existing import                                                                                                                     | Label             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Session identity     | `AuthGuard`, `RequestContext` (`userId`, `tenantId`, `authLevel`)                                                                   | VERIFIED_EXISTING |
| Platform staff       | `@PlatformStaff()` + `@RequirePermission('platform.*')` + `PermissionGuard` (needs `mfa` session)                                   | VERIFIED_EXISTING |
| Tenant scoping       | `runScoped(database, { userId, tenantId }, tx => …)`; `app_current_tenant_id()`, `app_current_user_id()`, `app_is_platform_staff()` | VERIFIED_EXISTING |
| Workspace membership | `workspace_memberships` + `WorkspaceService.getWorkspaceForCaller`                                                                  | VERIFIED_EXISTING |
| Audit                | `AuditService.record(tx, …)`, closed `outcome` enum, free-text `action`                                                             | VERIFIED_EXISTING |
| Rate limiting        | `RateLimitService.consume(bucket)` returning `{allowed, remaining, retryAfterSeconds, basis}`                                       | VERIFIED_EXISTING |
| Validation           | `ZodValidationPipe(schema, 'body'\|'query'\|'param')`, contracts in `@saas/contracts`                                               | VERIFIED_EXISTING |

## 3. Existing LLM gateway

**None.** No LiteLLM container, service, or config exists in `infra/` or `docker-compose`; no gateway
database, no master key, no provider credential.

| Item                                | Label                                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Existing gateway to reuse           | none — `IMPLEMENT_IN_PHASE_7` (pinned LiteLLM Proxy deployment)                                            |
| Gateway credentials / provider keys | `OWNER_BLOCKED_CREDENTIALS` — no `OPENAI_API_KEY` or equivalent exists in this environment                 |
| LiteLLM Enterprise features         | `LICENSE_BLOCKED` — no owner licence supplied, so none are used; the SaaS backend remains the policy layer |

## 4. Provider credentials present in this environment

None. `.env` contains database, Redis, storage, MFA-key and Activepieces settings only. No provider
secret of any kind. Recorded without values.

## 5. Activepieces reality (unchanged by this phase)

Per the Phase 5 report and re-measured in Phase 6: `project_provisioning` is `LICENSE_GATED`,
workflow import is `NOT_IMPLEMENTED`, activation is `INFRA_BLOCKED`. Therefore:

| Item                                             | Label                                                  |
| ------------------------------------------------ | ------------------------------------------------------ |
| Activepieces native AI / embedded builder        | `LICENSE_BLOCKED`                                      |
| Writing to Activepieces tables to fake AI config | `OUT_OF_SCOPE` (forbidden)                             |
| Phase 7 deliverable                              | the SaaS AI control plane, independent of Activepieces |

## 6. Queue / job system

No job queue exists (deliberately — Phase 4 deferred a scheduler, Phase 6 refused to add one). Usage
settlement in Phase 7 is therefore **synchronous and transactional**, not deferred to a worker.
`VERIFIED_EXISTING` (absence is the fact); adding a queue is `OUT_OF_SCOPE`.

## 7. Test commands that actually work

| Command                                                                      | Baseline before Phase 7 |
| ---------------------------------------------------------------------------- | ----------------------- |
| `apps/api`: `pnpm --silent vitest run --config vitest.unit.config.ts`        | 463 passed              |
| `apps/api`: `pnpm --silent vitest run --config vitest.integration.config.ts` | 388 passed              |
| `apps/web`: `pnpm --silent vitest run --config vitest.config.ts`             | 98 passed               |
| root: `pnpm --silent test:repo`                                              | 76 passed               |
| root: `pnpm --silent lint`, `tsc --noEmit` (api + web)                       | exit 0                  |
| `apps/api`: `migrate.ts status`                                              | 10 applied, 0 pending   |

Phase 7 regressions to rerun: the five suites above, plus Phase 6's marketplace suite.

## 8. Conflicts between the prompt and the codebase

| Prompt says                                     | Repository reality                                                                                                      | Resolution                                                                                                                                                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "9 agents in parallel, hard 180 minutes"        | One agent executes this session; specialist subagents exist but do not share a filesystem safely for concurrent editing | Work is sequenced by the same dependency order (contracts → schema → keys/policy → runtime/usage → UI → tests), and the interface freeze from §5 is recorded below so the code matches it exactly |
| "deploy LiteLLM with its own database"          | No gateway infrastructure and no container runtime verified in this environment                                         | Ship a pinned Compose service + config template; label gateway **INFRA_BLOCKED** until the owner runs it                                                                                          |
| "real provider call for LIVE_PROVIDER_VERIFIED" | No provider credential                                                                                                  | Implement the real path, prove it against a **local stand-in upstream** in integration tests, and report cases 18–20 as `OWNER_BLOCKED_CREDENTIALS`. Not claimed as live.                         |
| "store provider credential or secret reference" | Storing provider secrets in the SaaS database would duplicate what the gateway already does                             | Provider rows carry a **credential reference** (`env:OPENAI_API_KEY`) that the gateway resolves; raw provider material never enters the SaaS database, never reaches a browser                    |
| "tenant admin may manage own tenant policy"     | Current RBAC has no tenant-level AI permission                                                                          | Platform-staff control only in this phase; noted as a Phase 9 candidate                                                                                                                           |

## 9. Frozen interfaces (published before coding)

```ts
AiRequestContext = {
  requestId,
  tenantId,
  workspaceId,
  actorType: 'user' | 'service_key',
  userId: string | null,
  keyId: string | null,
};
AiResolvedPolicy = {
  enabled,
  defaultModelAlias,
  allowedModelAliases,
  requestsPerMinute,
  maxOutputTokensPerRequest,
  budgetPeriod,
  budgetLimitMinor,
  currency,
  model: { alias, providerType, upstreamModel, maxOutputTokens },
};
AiEntitlementDecision = {
  allowed: boolean,
  reason: 'plan_included' | 'not_entitled' | 'no_policy',
};
```

Ports (exact method names are used by every module):

- `AiPolicyResolver.resolve({ tenantId, workspaceId, requestedModel }) → AiResolvedPolicy`
- `AiCredentialService.issue(…) / rotate(keyId) / revoke(keyId) / resolve(rawSecret) → AiKeyBinding|null`
- `AiUsageRecorder.reserve(context, estimateMinor) / settle(reservationId, usage) / release(reservationId)`
- `AiGatewayClient.complete(call) → AiGatewayResult` (+ `probe(providerType) → AiGatewayProbe`)
- `AiEntitlementPort.check({ tenantId, workspaceId, capability })` — Phase 8 plugs in here; Phase 7
  returns `allowed: true` with `reason: 'no_policy'` and says so.

## 10. Data ownership

| Table                    | Rows are                  | Read by                                           | Written by     |
| ------------------------ | ------------------------- | ------------------------------------------------- | -------------- |
| `ai_provider_configs`    | global platform catalogue | platform staff                                    | platform staff |
| `ai_model_catalog`       | global platform catalogue | staff + enabled rows readable by the request path | platform staff |
| `ai_model_prices`        | global price history      | staff + the request path                          | platform staff |
| `ai_workspace_policies`  | tenant-owned              | that tenant's scoped transactions + staff         | platform staff |
| `ai_access_keys`         | tenant-owned              | that tenant (never the hash) + staff              | platform staff |
| `ai_budget_reservations` | tenant-owned              | that tenant's scoped transactions                 | request path   |
| `ai_usage_events`        | tenant-owned              | that tenant + staff                               | request path   |

## 11. Posture decisions made before coding

1. **The SaaS backend is the policy layer.** No control depends on a LiteLLM paid feature.
2. **Identity is never taken from a header.** A workspace key resolves to its stored binding; a session
   resolves to `RequestContext`; `X-Tenant-Id` is not read anywhere.
3. **Budget is reserved with a row lock**, not check-then-act, so concurrent requests cannot overspend.
4. **Cost is integer arithmetic** on minor units from an effective-dated price row; missing price ⇒
   `null` and `COST_UNKNOWN`, never `0`.
5. **Prompts and completions are never logged or stored.** Only token counts, latency, model, status,
   and cost.
6. **Gateway exposure is private** — the compose service publishes no host port; the API reaches it over
   the compose network, and admin routes require a separate master key.
