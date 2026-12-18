# Phase 7 — central AI management and LLM gateway

Technical handoff. What exists, what a provider bill will look like, and what is blocked and why.

## 1. What was built

One authenticated, centrally managed request path. A caller reaches it with either a browser session or a
workspace-scoped access key; the API decides _which_ tenant and workspace the request belongs to from
server-side data only, applies policy and limits, calls one internal gateway, and records what was spent.

```
caller ──x-ai-key──▶ AiPrincipalGuard ─▶ AiPolicyResolver ─▶ budget reserve ─▶ AiGatewayClient ─▶ gateway ─▶ provider
        or session          │                   │                  │                │
                            │                   │                  │                └─ usage ledger (tokens, latency, cost)
                            │                   │                  └─ ai_budget_reservations (row-locked)
                            └─ tenant/workspace from the key row or the verified membership,
                               never from a header or a body field
```

Twelve routes: nine under `/api/v1/admin/ai/*` (staff: providers, models, prices, policies, keys, usage) and
three under `/api/v1/ai/*` (`chat/completions`, `access`, `usage`).

## 2. Data ownership (migration 0011, plus 0012)

| Table                    | Owner             | Read                                           | Write                |
| ------------------------ | ----------------- | ---------------------------------------------- | -------------------- |
| `ai_provider_configs`    | platform (global) | staff; active rows to the request path (0012)  | staff                |
| `ai_model_catalog`       | platform (global) | staff; enabled rows to the request path        | staff                |
| `ai_model_prices`        | platform (global) | staff; open rates to the request path          | staff                |
| `ai_workspace_policies`  | tenant            | owning tenant, staff                           | staff                |
| `ai_access_keys`         | tenant            | owning tenant, staff, and the resolver by hash | staff                |
| `ai_budget_reservations` | tenant            | owning tenant, staff                           | owning tenant, staff |
| `ai_usage_events`        | tenant            | owning tenant, staff                           | owning tenant, staff |

No DELETE policy exists on any of them. A provider is disabled, a key is revoked, a price row is closed by
an `effective_to`, and usage is evidence. 0012 exists because 0011 made provider rows staff-only, which made
the _request_ path blind to the provider status it must check; the fix is one row condition
(`status = 'active'`), not a wider grant.

## 3. Secrets

A provider row stores a **credential reference** — `env:OPENAI_API_KEY` — enforced by a check constraint.
The gateway process resolves that name from its own environment. Consequences:

- A provider API key never enters this database, any API response, or any log line.
- `GET /admin/ai/providers` returns the reference, so an operator can see what a provider is configured to
  use. The audit sanitiser redacts the field by name in audit events (`credentialReference: [redacted]`),
  which is intentional: an audit log is not a place to enumerate reference names either.
- Rotating a provider credential means changing the gateway's environment and re-testing; rotating a
  _reference_ means `PUT /admin/ai/providers/:id`, which resets `lastValidationStatus` to `never`.
- Workspace keys: the secret is returned once (`warning: 'shown_once'`), stored as SHA-256 only, and cannot
  be read back. Revocation is a status change and is refused a second time (`CONFLICT key_not_active`).

## 4. Request path invariants

1. **Identity is derived, never accepted.** A key resolves to `(tenant, workspace)` by hash; a session
   resolves its tenant through `AuthorizationService.resolveTenantContext` against the `x-tenant-id`
   selector and its own membership. The body schema is strict, so `tenantId`/`workspaceId` in a key
   caller's body is a `400`, and a key that _names_ a different workspace is refused
   (`AI_ACCESS_DISABLED key_workspace_mismatch`) rather than silently ignored.
2. **Nothing reaches a provider before policy.** Missing policy, disabled policy, archived workspace,
   disabled model, model not in policy, disabled provider, `AI_GATEWAY_UNAVAILABLE` — all are decided
   before the gateway is called, and each has its own reason token.
3. **Budget is reserved, then settled.** A capped workspace takes a `pg_advisory_xact_lock` on
   `ai-budget:<workspace>:<period>:<currency>`, sums the period's reserved and settled rows, and refuses if
   the estimated cost would exceed the cap. Settlement writes `final_minor` from the real token counts. A
   failed request releases its reservation instead of holding it.
4. **One request, one charge.** `ai_usage_events.request_id` is unique; the `x-idempotency-key` header
   becomes that id, so a retry returns the stored event rather than charging again.
5. **Cost is integer minor units from a dated rate.** `ai_model_prices` is append-only with
   `effective_from`/`effective_to`, so a re-price changes the future and never rewrites a past event. A
   model with no open rate records `cost: null` — never `0`.
6. **No content.** Prompts and completions are not stored, not logged, and `ai_usage_events` has no column
   for them. The gateway config sets `turn_off_message_logging: true` and `STORE_MODEL_IN_DB: 'False'`.

## 5. Deployment

The gateway is pinned at `ghcr.io/berriai/litellm:main-v1.55.0` and shipped as
`infra/llm-gateway/compose.yaml` with `config.example.yaml` and `.env.example`. It publishes **no** host
port (`expose: 4000` only), runs `read_only` with `no-new-privileges`, and is reached over the compose
network as `http://llm-gateway:4000`.

Operator sequence:

```bash
cd infra/llm-gateway
cp .env.example .env                       # LITELLM_MASTER_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY
cp config.example.yaml config.yaml         # edit model_list to the models you actually have
docker compose up -d
curl -fsS -H "authorization: Bearer $LITELLM_MASTER_KEY" http://127.0.0.1:4000/health/liveliness || true
```

Then set `AI_GATEWAY_BASE_URL=http://llm-gateway:4000` and `AI_GATEWAY_MASTER_KEY=<same master key>` for the
API. Until both are set, `AI_GATEWAY_BASE_URL_MISSING` is not an error — the API starts, the admin screens
work, `GET /admin/ai/providers` reports `gatewayConfigured: false`, and every completion answers
`AI_GATEWAY_UNAVAILABLE`. That is the honest state, not a degraded one.

## 6. Status

| Item                                                  | Status                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Control plane, request path, ledger, policy, keys     | `IMPLEMENTED` + 20 integration cases + 5 unit cases                                   |
| Web console (providers, models, policy, keys, usage)  | `IMPLEMENTED` (builds; typed against the contracts)                                   |
| Gateway container running                             | `INFRA_BLOCKED` — no container runtime was available to run or pin a digest           |
| Live provider call (cases 18–20 of the suite)         | `OWNER_BLOCKED_CREDENTIALS` — no provider key exists in this environment              |
| LiteLLM virtual keys, gateway budgets, spend tracking | `LICENSE_BLOCKED` — Enterprise features; the SaaS backend is the policy layer instead |

The integration suite proves the real path against a **stand-in upstream** it starts itself
(`127.0.0.1:<port>`): real HTTP, real accounting, real refusals. A stand-in is not a live provider proof,
and this document does not claim one.

## 7. What Phase 7 deliberately does not do

No embeddings, RAG, vector store, fine-tuning, multimodal input, prompt CMS, conversation history, chat
product, fallback chains, or billing. `AiEntitlementPort` is the Phase 8 seam: it is a real interface that
answers `{ allowed: true, reason: 'no_policy' }` today and is exercised by a test, so Phase 8 plugs
subscription entitlements in without touching the request path.
