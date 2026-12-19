# Phase 5 — SaaS automation API contract

The routes in this document are SaaS-owned. They are not Activepieces endpoints, they do not proxy
one, and their paths are the only automation surface a customer's browser is given.

The brief's §12 proposed a shorter spelling, `/api/v1/workspaces/:workspaceId/activepieces/...`. What
is implemented nests the workspace under its tenant, `…/tenants/:tenantId/workspaces/:workspaceId/…`,
because that is how every Phase 4 workspace route is spelled and because `TenantGuard` resolves a
workspace selector against the caller's own memberships. The deviation is recorded here rather than
left for a reader to discover by diffing the brief.

Authentication is the Phase 4 session cookie. Mutation requires `x-csrf-token` matching the CSRF
cookie. Every response carries `x-request-id`, and every error body carries the same value as
`error.requestId`.

---

## 1. Implemented routes

### `GET /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/capabilities`

Guards: `AuthGuard`, `TenantGuard`, `PermissionGuard`. Permission: `workspace.read`.

Returns the server-computed capability registry. No vendor call is made, so the answer is available
even while Activepieces is down — that distinction is the point of a separate `status` route.

```json
{
  "version": "0.95.0",
  "edition": null,
  "licenceConfirmed": false,
  "phase3IngressReady": false,
  "capabilities": [
    { "id": "instance_health", "state": "AVAILABLE", "detail": "…" },
    { "id": "embed_session", "state": "LICENSE_GATED", "detail": "…" }
  ]
}
```

`state` is one of `AVAILABLE`, `LICENSE_GATED`, `INFRA_BLOCKED`, `NOT_CONFIGURED`,
`NOT_IMPLEMENTED` — the same vocabulary the server uses internally, deliberately not translated for
clients. `edition` is `null` because the edition is reported by the vendor instance, not asserted by
this service; a client must not infer it from `licenceConfirmed`.

### `GET /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/status`

Guards: `AuthGuard`, `TenantGuard`, `PermissionGuard`. Permission: `workspace.read`.

Performs one bounded health probe and reads local state. An unreachable vendor is reported, not
raised: `reachable: false`, `healthy: false`.

```json
{
  "version": "0.95.0",
  "reachable": true,
  "healthy": true,
  "latencyMs": 12,
  "licenceConfirmed": false,
  "phase3IngressReady": false,
  "binding": { "state": "unassigned", "provisioned": false },
  "embed": {
    "available": false,
    "refusalCode": "ACTIVEPIECES_FEATURE_NOT_LICENSED",
    "keyId": null,
    "origin": null
  }
}
```

`healthy: true` with `licenceConfirmed: false` is a normal, expected combination and the reason the
two fields are separate. `binding.provisioned` is computed from the presence of a project reference,
never from the state name. `embed.origin` is an origin, never a URL with a path or query.

### `POST /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/embed-session`

Guards: `AuthGuard`, `CsrfGuard`, `TenantGuard`, `PermissionGuard`. Permission: `workspace.update`
(admins and editors; viewers may read status but may not obtain a session that lets the vendor's UI
change anything). Rate limit: the `sensitive` bucket under operation name
`activepieces-embed-session`.

Success (only reachable on a licensed, provisioned deployment — not this one):

```json
{ "token": "<jwt>", "kid": "<key id>", "expiresAt": "2026-01-01T00:03:00.000Z", "role": "EDITOR" }
```

Refusals, in the order they are evaluated:

| Order | Condition                              | Status | Code                                     |
| ----- | -------------------------------------- | ------ | ---------------------------------------- |
| 1     | no session                             | 401    | `UNAUTHENTICATED`                        |
| 2     | missing/invalid CSRF                   | 403    | `FORBIDDEN`                              |
| 3     | not a member, or no `workspace.update` | 403    | `FORBIDDEN` / `MEMBERSHIP_REQUIRED`      |
| 4     | rate limited                           | 429    | `RATE_LIMITED` (+ `retry_after_seconds`) |
| 5     | SaaS role has no vendor equivalent     | 403    | `ACTIVEPIECES_CAPABILITY_UNAVAILABLE`    |
| 6     | no licence / capability closed         | 403    | `ACTIVEPIECES_FEATURE_NOT_LICENSED`      |
| 7     | no binding row for this workspace      | 409    | `ACTIVEPIECES_BINDING_MISMATCH`          |
| 8     | binding carries no project reference   | 409    | `ACTIVEPIECES_PROJECT_NOT_PROVISIONED`   |
| 9     | signing key unresolvable               | 503    | `ACTIVEPIECES_CAPABILITY_UNAVAILABLE`    |

The token is never logged, never persisted, and never returned by any other route. `kid` is returned
so an operator can correlate an incident with a signing key without seeing the token.

## 2. Routes reserved for later stages

Not implemented. Listed so the capability matrix and this contract do not drift apart.

| Route                             | Stage | Gate                                                 |
| --------------------------------- | ----- | ---------------------------------------------------- |
| `GET …/flows`                     | 5.6   | project API licensed **and** binding provisioned     |
| `GET …/flows/:flowId`             | 5.6   | same, plus ownership check against the bound project |
| `POST …/flows`                    | 5.6   | same, never retried                                  |
| `PATCH …/flows/:flowId`           | 5.6   | same                                                 |
| `POST …/flows/:flowId/activate`   | 5.6   | **blocked** until Phase 3 Gate E passes              |
| `POST …/flows/:flowId/deactivate` | 5.6   | same as flows, activation-independent                |
| `GET …/runs`, `GET …/runs/:runId` | 5.6   | project API licensed                                 |
| `GET …/connections`               | 5.7   | licensed; metadata only, never a secret              |

No route in this table may be added without a capability gate and without an entry in
`docs/phase-5/activepieces-capability-matrix.md`.

## 3. Error envelope

Unchanged from Phase 4: `{ "error": { "code", "message", "requestId", "details"? } }`, with `code`
drawn from the closed `API_ERROR_CODES` set. Phase 5 added thirteen codes:

```
ACTIVEPIECES_FEATURE_NOT_LICENSED   ACTIVEPIECES_UNAVAILABLE        ACTIVEPIECES_RESOURCE_NOT_FOUND
ACTIVEPIECES_CAPABILITY_UNAVAILABLE ACTIVEPIECES_TIMEOUT            ACTIVEPIECES_REQUEST_REJECTED
ACTIVEPIECES_VERSION_INCOMPATIBLE   ACTIVEPIECES_AUTH_FAILED        WORKFLOW_ACTIVATION_BLOCKED
ACTIVEPIECES_PROJECT_NOT_PROVISIONED ACTIVEPIECES_RATE_LIMITED      PHASE3_INGRESS_NOT_READY
ACTIVEPIECES_BINDING_MISMATCH
```

`WORKSPACE_ACCESS_DENIED` from the brief's §13 list was deliberately **not** added. `FORBIDDEN`
already expresses that refusal, and two codes for one condition is how clients end up branching on
the wrong one. `PHASE3_INGRESS_NOT_READY` was added because it names a different owner and a
different remedy.

Vendor refusal codes carry a customer-safe message. The vendor's status code, the vendor's message,
and the correlation id go to the structured log; they do not go to the response.

## 4. Response validation

Every response body is parsed against its `@saas/contracts` zod schema before it is returned
(`activepiecesCapabilitiesResponseSchema`, `activepiecesStatusResponseSchema`,
`activepiecesEmbedSessionResponseSchema`). A field that does not conform is a defect in this service,
and it surfaces as a 500 rather than as a contract violation delivered to a client.

## 5. Frontend consumption

| Route output               | Used for                                                                  |
| -------------------------- | ------------------------------------------------------------------------- |
| `capabilities[].state`     | whether to render the builder, and which truthful state to render instead |
| `status.embed.origin`      | the only value the component may give the SDK as `instanceUrl`            |
| `status.embed.refusalCode` | the reason shown when the builder is unavailable                          |
| `embed-session.token`      | passed straight to `activepieces.init`; never stored                      |

The component renders a non-ready state from props and creates no iframe, no script, and no request
unless `state === 'ready'`. With this deployment's configuration that is every render, which is why
the eight component tests assert the refusal states rather than a rendered builder.
