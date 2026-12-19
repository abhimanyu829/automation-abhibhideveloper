# Phase 5 — architecture

## 1. Where Phase 5 sits

```
  Browser (SaaS UI, Next.js)
    │  session cookie, CSRF header
    ▼
  SaaS API (NestJS)  ──────────────►  SaaS PostgreSQL (FORCE RLS)
    │   ActivepiecesModule              tenants, workspaces, memberships,
    │   ├── ActivepiecesAdapter         audit, automation bindings,
    │   │     └── transport (1 host)    external identities, signing-key metadata
    │   ├── ActivepiecesWorkspaceService
    │   ├── ActivepiecesWorkflowService
    │   ├── ActivepiecesConnectionsService
    │   ├── ActivepiecesEmbedSessionService ──► signing key (secret ref only)
    │   └── AutomationBindingService / AutomationIdentityService (tenancy)
    │
    └──► Activepieces 0.95.0 (pinned image)  ── owns flows, runs, connections, pieces
            ▲
            └── browser iframe, loaded by the pinned Embed SDK from the vendor CDN
```

Three authorities, deliberately separate:

- **SaaS** owns customer identity, tenant/workspace authorization, the identity mapping, the embed
  token, entitlements, audit, and every refusal.
- **Activepieces** owns flows, runs, connections, and their credentials. The SaaS never reads its
  database and never copies its secrets.
- **The browser** renders the SaaS UI and hosts the vendor's iframe. It never signs a token, never
  holds a platform key, and never chooses a project.

## 2. The single adapter boundary

`ActivepiecesAdapter` is the only object in the codebase that can reach the vendor. That is enforced
by construction rather than by convention:

- the transport's operation set is closed (`ACTIVEPIECES_OPERATIONS = {health, flags}`);
- the module exports the adapter and the capability registry, not a transport or a URL;
- `ActivepiecesModule.register(resolved)` receives configuration as a value parsed once at bootstrap,
  so no module reads `process.env` (a Phase 1 rule, and the reason a test override previously had no
  effect).

`docs/phase-5/architecture-decisions/ADR-011` records the boundary and the gate contract;
`ADR-012` records the token and key lifecycle; `ADR-013` records the SDK pin.

## 3. Request path (embed session)

1. Browser posts to `…/activepieces/embed-session` with the session cookie and `x-csrf-token`.
2. `AuthGuard` → `CsrfGuard` → `TenantGuard`/`PermissionGuard` (`workspace.update`).
3. Rate limit (sensitive bucket, per user).
4. `ActivepiecesWorkspaceService.embedSession`:
   role mapping → **capability gate** → tenant-scoped binding read → external identity (idempotent)
   → provisioning check → `ActivepiecesEmbedSessionService.mint`.
5. Mint: capability re-check → active signing key → secret resolver → claims → RS256 sign → metadata-only
   log → audit event.
6. Response: token, `kid`, expiry, role. Nothing else. The vendor's iframe exchanges the token itself.

The order in step 4 is a deliberate correction made in Stage 5.5: the first implementation checked the
binding before the licence and answered `409 PROJECT_NOT_PROVISIONED` — the downstream consequence —
instead of the commercial refusal that actually applies. Only one of those tells a customer what to do.

## 4. Data model added by Phase 5

| Table                                                         | Purpose                                  | Notable constraints                                                                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `automation_environment_bindings` (Phase 4, extended by 0007) | tenant → workspace → project binding     | `external_project_ref` **null in every state**; blocked state must name a reason from a closed vocabulary                                             |
| `automation_external_identities` (0008)                       | SaaS user → stable opaque vendor user id | `unique(workspace_id,user_id)`, `unique(workspace_id,external_user_id)`, `ap u_[0-9a-f]{32}` shape check, composite FK to `workspaces(id, tenant_id)` |
| `automation_signing_keys` (0009)                              | signing-key **metadata**                 | `kid` pk, `algorithm = 'RS256'`, exactly one active key, no key material in any column                                                                |

All three are FORCE-RLS. `automation_external_identities` has no delete policy: an identity is disabled,
never removed, so a vendor reference can never be silently reused by a different user.

## 5. Capability registry and the gate contract

Fourteen capability ids (`instance_health`, `instance_flags`, `embed_session`, `embedded_builder`,
`flows_list`, `flow_metadata`, `flow_authoring`, `run_history`, `connections`, `project_provisioning`,
`activation`, `webhook_triggers`, `scheduled_triggers`, `production_execution`), five states
(`AVAILABLE`, `LICENSE_GATED`, `INFRA_BLOCKED`, `NOT_CONFIGURED`, `NOT_IMPLEMENTED`).

`refusalFor(entry)` is the single mapping from a state to an error code, so a new capability cannot be
added without deciding what happens when it is unavailable. The registry ranks dependencies per
capability: `activation` reports `PHASE3_INGRESS_NOT_READY` rather than a licence refusal, because no
licence would open activation while the public ingress gate is blocked.

## 6. Failure isolation

| Failure                  | Customer sees                                                                     | System does                             |
| ------------------------ | --------------------------------------------------------------------------------- | --------------------------------------- |
| Vendor unreachable       | `status.reachable = false`; workflow routes refuse `503 ACTIVEPIECES_UNAVAILABLE` | bounded probe, metric per call outcome  |
| Licence absent           | `403 ACTIVEPIECES_FEATURE_NOT_LICENSED`                                           | refusal counted separately from outages |
| Project not provisioned  | `409 ACTIVEPIECES_PROJECT_NOT_PROVISIONED`                                        | never falls back to a shared project    |
| Signing key unresolvable | refusal, no partial token                                                         | fails closed before signing             |
| SaaS database error      | `500 INTERNAL_ERROR`                                                              | no vendor call is attempted             |

## 7. Deliberate absences

- No proxy route. A browser cannot ask the SaaS to reach a vendor path.
- No background job. Nothing in Phase 5 needs one, so `RLS-187`/`RLS-188` stay deferred rather than
  being closed by inventing a scheduler.
- No connection credentials in the SaaS database, and no "connection status mirror".
- No project provisioning. The edition cannot do it and the licence does not exist; the code says so
  instead of pretending.
