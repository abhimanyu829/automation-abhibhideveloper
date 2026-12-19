# Requirements Document

## Introduction

Phase 9 joins the screens that already exist (account, organizations and workspaces, marketplace, workspace AI, billing, staff templates, staff AI, staff billing) into a coherent customer portal and staff panel. It adds only what is missing and backed by a real API. No backend service, table or dependency is added.

Preflight findings (from the repository, not from phase reports):

| Item                                                                | Source                                                                                                                                                                                    | Label                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Customer dashboard                                                  | `GET /auth/me`, `GET /tenants`, `GET /tenants/:id/workspaces`, `GET /billing/subscription`, `GET /templates`, `GET /ai/access`, `GET /tenants/:t/workspaces/:w/activepieces/capabilities` | VERIFIED_API                    |
| Role-aware shell and sign-out                                       | `GET /auth/me` (`platformRole`), `POST /auth/logout`                                                                                                                                      | VERIFIED_API                    |
| Staff overview                                                      | `GET /health/ready`, `GET /admin/templates`, `GET /admin/billing/plans`, `GET /admin/billing/provider-status`, `GET /admin/ai/providers`, `GET /templates/deployment-preflight`           | VERIFIED_API                    |
| Marketplace, workspace AI, billing, staff template/AI/billing pages | Phases 6 to 8                                                                                                                                                                             | Already built, reused unchanged |
| Staff user, tenant and workspace directory                          | No list or search route exists for platform staff (permission `platform.tenants.read` has no controller)                                                                                  | NOT_IMPLEMENTED, omitted        |
| Workflow list, run history, activation, embedded editor             | Routes exist but the Phase 5 registry reports them blocked or licence-gated                                                                                                               | BLOCKED, status shown only      |
| Customer invoices                                                   | Only payment records with an optional receipt link exist                                                                                                                                  | Shown as payment history        |

Out of scope: new backend endpoints, Phase 10 metering, charts, support or CRM features, any workflow or deploy action while its capability is not enabled by the backend.

## Glossary

- **Portal**: The authenticated customer area of `apps/web`.
- **Staff_Panel**: The authenticated platform-staff area under `/admin`.
- **App_Shell**: The shared header and navigation rendered by `apps/web/app/layout.tsx`.
- **Dashboard**: The customer overview page at `/dashboard`.
- **Admin_Overview**: The staff overview page at `/admin`.
- **Active_Tenant**: The tenant named by the `tenantId` query parameter and verified by the backend against the caller's memberships.
- **Capability_Status**: The response of the Activepieces capabilities route.

## Requirements

### Requirement 1: Role-aware application shell

**User Story:** As a signed-in user, I want navigation that matches my access and a sign-out control, so that I can reach the pages I may use.

#### Acceptance Criteria

1. WHEN a request carries a valid session, THE App_Shell SHALL show the customer links Dashboard, Organizations, Marketplace, Billing and Account, and a sign-out control.
2. WHEN a request carries no valid session, THE App_Shell SHALL show only the Sign in and Register links.
3. WHERE the current user has a `platformRole`, THE App_Shell SHALL also show the staff links permitted for that role, derived from the existing role-to-ability table in `apps/web/lib`.
4. WHEN the sign-out control is used, THE App_Shell SHALL call `POST /auth/logout` with the CSRF token and then navigate to `/login`.
5. THE App_Shell SHALL contain no statement that billing, templates or AI settings do not exist.
6. THE App_Shell SHALL treat hidden links as presentation only and SHALL NOT replace backend authorization.
7. IF the current-user request fails with an unreachable API, THEN THE App_Shell SHALL render the public links and no error detail.

### Requirement 2: Customer dashboard

**User Story:** As a customer, I want one overview of my organization and workspaces, so that I can see status and move to the right page.

#### Acceptance Criteria

1. WHEN an unauthenticated visitor opens `/dashboard`, THE Dashboard SHALL redirect to `/login` through the existing session requirement.
2. WHEN a signed-in user opens `/`, THE Portal SHALL redirect to `/dashboard`, and WHEN a visitor without a session opens `/`, THE Portal SHALL show the existing public landing page without the stale feature lists.
3. THE Dashboard SHALL list only the tenants returned by `GET /tenants` and, for the Active_Tenant, only the workspaces returned by `GET /tenants/:tenantId/workspaces`.
4. WHERE the caller has `tenant.billing.read`, THE Dashboard SHALL show the subscription status, plan name and period end returned by `GET /billing/subscription`.
5. THE Dashboard SHALL show the published template count only from the total returned by `GET /templates`.
6. WHEN a workspace is listed, THE Dashboard SHALL link to that workspace page and to its AI page.
7. IF a summary source returns an error, THEN THE Dashboard SHALL omit that card or show an unavailable notice and SHALL NOT show zero or a default value.
8. IF the caller has no tenant, THEN THE Dashboard SHALL show an empty state linking to organization creation.
9. WHEN the Active_Tenant changes, THE Dashboard SHALL fetch all tenant-specific data again on the server and SHALL hold no client-side cache of the previous tenant's data.
10. IF the backend refuses the Active_Tenant with a membership or suspension error, THEN THE Dashboard SHALL show the existing session failure view and no data for that tenant.

### Requirement 3: Activepieces truthfulness

**User Story:** As a customer, I want to be told plainly what workflow features are not available, so that I am not misled.

#### Acceptance Criteria

1. WHERE a workspace is selected, THE Dashboard SHALL show a status card built from `Capability_Status` listing each capability state and whether the licence is confirmed.
2. IF `Capability_Status` reports any blocked or licence-gated capability, THEN THE Dashboard SHALL state that workflows are not available and SHALL show no workflow count, run count, activation control or editor link.
3. IF the Capability_Status request fails, THEN THE Dashboard SHALL show an unavailable notice and SHALL NOT infer a state.
4. THE Portal SHALL keep the existing marketplace deployment panel, which renders deployment as available only when the backend preflight reports ready.

### Requirement 4: Staff overview

**User Story:** As platform staff, I want an overview of real platform state, so that I can see what needs attention.

#### Acceptance Criteria

1. WHEN a user without a `platformRole` opens `/admin`, THE Staff_Panel SHALL show a not-permitted state and request no staff data.
2. WHEN platform staff open `/admin`, THE Admin_Overview SHALL show platform readiness from `GET /health/ready`.
3. THE Admin_Overview SHALL show template counts by status from `GET /admin/templates`, the plan count from `GET /admin/billing/plans`, the payment provider state from `GET /admin/billing/provider-status`, the AI gateway state from `GET /admin/ai/providers`, and the deployment blockers from `GET /templates/deployment-preflight`.
4. IF a source returns 403 for the staff role, THEN THE Admin_Overview SHALL omit that card.
5. IF a source fails for another reason, THEN THE Admin_Overview SHALL show an unavailable notice for that card and still render the other cards.
6. THE Admin_Overview SHALL show no hard-coded count, status or chart, and SHALL link each card to its existing staff page.
7. THE Admin_Overview SHALL show no user, tenant or workspace directory, because no backend route provides one.

### Requirement 5: Staff navigation

**User Story:** As platform staff, I want a consistent sub-navigation, so that I can move between staff areas.

#### Acceptance Criteria

1. THE Staff_Panel SHALL render a sub-navigation under `/admin` with Overview, Templates, Billing plans, Subscriptions, Webhooks and AI.
2. THE Staff_Panel SHALL show only the sub-navigation entries that the current `platformRole` is permitted to use according to the existing role-to-ability table.
3. WHEN a customer without a `platformRole` opens any `/admin` page, THE Staff_Panel SHALL show the not-permitted state, and every staff API call SHALL remain refused by the backend.

### Requirement 6: Interaction quality of new pages

**User Story:** As a user, I want predictable states on the new pages, so that failures are understandable.

#### Acceptance Criteria

1. THE Dashboard and Admin_Overview SHALL provide a loading state, an empty state and an error state with a retry link.
2. THE new pages SHALL use the existing components (`Panel`, `PageHeader`, `StateBox`, `StatusBadge`, `SessionFailureView`) and the existing styling tokens.
3. THE sign-out control and every link SHALL be keyboard operable with a visible focus indicator and an accessible name.
4. THE new pages SHALL render without horizontal scrolling at a 360 pixel viewport width.
5. THE new pages SHALL log no personal, payment or secret data to the browser console.
