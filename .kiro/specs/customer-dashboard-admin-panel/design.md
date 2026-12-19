# Design Document

## Overview

Frontend-only change in `apps/web`. All data comes from existing API clients (`lib/session-client`, `lib/templates`, `lib/billing`, `lib/ai`, `lib/api-client`). Pages are React Server Components that fetch with the request's cookie, so there is no client data cache and no cross-tenant staleness (Requirement 2.9). The tenant is chosen with `?tenantId=` and the workspace through the URL, matching the existing billing and workspace pages. No dependency, state library, endpoint or migration is added.

## Architecture

```mermaid
flowchart LR
  L[app/layout.tsx] --> SH[components/app-nav.tsx server]
  SH --> ME[GET /auth/me]
  SH --> SO[sign-out-button.tsx client]
  D[app/dashboard/page.tsx] --> ME
  D --> T[GET /tenants]
  D --> W[GET /tenants/:id/workspaces]
  D --> B[GET /billing/subscription]
  D --> M[GET /templates]
  D --> C[GET .../activepieces/capabilities]
  A[app/admin/page.tsx] --> R[GET /health/ready]
  A --> AT[GET /admin/templates]
  A --> AP[GET /admin/billing/plans + provider-status]
  A --> AI[GET /admin/ai/providers]
  A --> DP[GET /templates/deployment-preflight]
  AL[app/admin/layout.tsx] --> N[admin-nav by platformRole]
```

## Components and Interfaces

- `lib/portal-nav.ts` (pure): `customerLinks()` and `staffLinks(platformRole)`. Staff links reuse `lib/billing-permissions.ts` abilities plus a small role table for templates and AI that mirrors the permission catalogue (UX only). Returns `[]` for an unknown or null role.
- `components/app-nav.tsx` (server): calls `createServerSessionClient().me()`; renders public links on failure, otherwise customer links, staff links and `SignOutButton`. No error detail is rendered.
- `components/sign-out-button.tsx` (client): `POST /auth/logout` through the existing browser client with the CSRF token, then `router.push('/login')`. Disabled while pending; shows a failure message on error. The existing session client is reused if it already has a logout method.
- `app/layout.tsx`: replaces the hard-coded `PRIMARY_LINKS`, the stale metadata description and the footer text with `AppNav` and neutral text.
- `app/page.tsx`: tries `me()`; on success `redirect('/dashboard')`; otherwise renders a trimmed public landing (hero, live platform status, sign-in and register links; the two stale feature lists are removed).
- `app/dashboard/page.tsx`: `requireSession()`; picks the Active_Tenant from `?tenantId=` if it matches a membership, else the first active membership; fetches workspaces, subscription (only if the membership role is `tenant_owner` or `tenant_admin`, which are the roles holding `tenant.billing.read`; the API stays authoritative), published template total, and capabilities for the first workspace. Each card is a small server component wrapped so one failure renders `StateBox` for that card only. Cards: Organization and workspaces, Subscription, Templates, Workflows status.
- `app/dashboard/loading.tsx`, `error.tsx`: the existing conventions.
- `components/capability-status-card.tsx`: lists `capabilities[]` with `StatusBadge`, shows `licenceConfirmed` and `phase3IngressReady`, and the fixed sentence "Workflows are not available in this deployment" when any entry is not enabled. It accepts only the contract type and renders no workflow metrics.
- `app/admin/layout.tsx`: server layout; `me()`; if `platformRole` is null renders `StateBox` not-permitted and no children; else renders the sub-navigation from `staffLinks` above the children. Existing staff pages keep their own guards.
- `app/admin/page.tsx`: `requireSession()`, then parallel fetches. A helper `settle(result)` maps `ok` to data, 403 to `hidden`, anything else to `unavailable`. Cards: Readiness, Templates by status, Billing plans and provider state, AI gateway, Deployment blockers.

Contracts used (no change): `CurrentUserResponse`, `TenantListResponse`, `WorkspaceListResponse`, `MarketplaceTemplateListResponse` (total), `ActivepiecesCapabilitiesResponse`, admin template list, plan list, provider status, AI provider list, deployment preflight.

## Data Models

None. No table, cache or client store is added.

## Error Handling

| Condition                                | Result                                           |
| ---------------------------------------- | ------------------------------------------------ |
| `me()` 401 on a protected page           | Existing `requireSession()` redirect to `/login` |
| `me()` unreachable in the shell          | Public links only                                |
| Tenant refused (membership, suspended)   | `SessionFailureView`; no tenant data             |
| One dashboard or overview source fails   | Unavailable notice for that card; others render  |
| Source returns 403 on the staff overview | Card omitted                                     |
| Sign-out fails                           | Inline message; stays on page                    |

## Testing Strategy

About 12 focused vitest cases in `apps/web/test` using the existing mocking style (mocked clients, no live fixtures presented as data), plus the existing web, api and repo suites as regression.

1. Pure `portal-nav`: customer links fixed; staff links by role (super admin, support, operations, unknown, null) and no staff links for null.
2. App shell: signed-out shows only public links; signed-in shows customer links and sign-out; staff role adds staff links; unreachable shows public links.
3. Sign-out: calls logout then navigates; failure shows message and does not navigate.
4. Dashboard: lists only returned workspaces; omits subscription card on 403 and shows no zero; template total from API; empty state without tenant; refused tenant shows failure view and no data.
5. Capability card: blocked capability shows the not-available sentence and no workflow metrics; error shows unavailable.
6. Admin: no platform role shows not-permitted and makes no staff call; 403 card omitted; failing card shows unavailable while others render; no directory card.

Server-side authorization is not retested here; it is covered by Phases 4 to 8.

## Correctness Properties

### Property 1: Staff links follow the role table

_For any_ role value (including null and unknown strings), `staffLinks(role)` contains an entry only if the role table grants it, and is empty for null or an unknown role.

**Validates: Requirements 1.3, 5.2**

### Property 2: Unknown is never rendered as zero

_For any_ failed or forbidden summary result, the card mapper returns `unavailable` or `hidden` and never a numeric count.

**Validates: Requirements 2.7, 4.4, 4.5**
