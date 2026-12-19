# Implementation Plan: Customer Dashboard and Administrator Panel

## Overview

TypeScript, Next.js App Router, `apps/web` only. Reuse existing clients and components. Do not add dependencies, endpoints or migrations. Keep tests few.

## Tasks

- [x] 1. Navigation and shell
  - [x] 1.1 Add `lib/portal-nav.ts` and `components/sign-out-button.tsx`
    - Pure `customerLinks()` and `staffLinks(platformRole)` reusing `lib/billing-permissions.ts` and a small role table for templates and AI mirroring `permissions.ts`
    - Sign-out client component posting to `/auth/logout` with CSRF through the existing browser client, then navigating to `/login`
    - _Requirements: 1.1, 1.3, 1.4, 1.6, 6.3_
  - [x] 1.2 Add `components/app-nav.tsx` and update `app/layout.tsx`
    - Server component using `createServerSessionClient().me()`; public links on failure or no session; remove stale metadata and footer text
    - _Requirements: 1.1, 1.2, 1.3, 1.5, 1.7_
  - [x] 1.3 Write tests for nav, shell and sign-out, including Property 1
    - **Property 1: Staff links follow the role table**
    - **Validates: Requirements 1.3, 5.2**
    - _Requirements: 1.1, 1.2, 1.3, 1.4_

- [x] 2. Customer dashboard
  - [x] 2.1 Add `app/dashboard/page.tsx`, `loading.tsx`, `error.tsx` and card components
    - Tenant and workspace cards, subscription card (owner or admin memberships only), published template total, per-card failure handling, empty state, tenant failure view
    - Redirect signed-in users from `/` to `/dashboard` and trim the public landing in `app/page.tsx`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 6.1, 6.2, 6.4_
  - [x] 2.2 Add `components/capability-status-card.tsx` and show it on the dashboard
    - Render capability states from the contract and the fixed not-available sentence; no workflow metrics
    - _Requirements: 3.1, 3.2, 3.3, 3.4_
  - [x] 2.3 Write dashboard and capability card tests, including Property 2
    - **Property 2: Unknown is never rendered as zero**
    - **Validates: Requirements 2.7, 4.4, 4.5**
    - _Requirements: 2.3, 2.7, 2.8, 2.10, 3.2, 3.3_

- [x] 3. Staff panel
  - [x] 3.1 Add `app/admin/layout.tsx` with permission-aware sub-navigation and not-permitted state
    - _Requirements: 5.1, 5.2, 5.3_
  - [x] 3.2 Add `app/admin/page.tsx`, `loading.tsx` and card components
    - Readiness, template counts, plans and provider state, AI gateway, deployment blockers; `settle()` mapping to data, hidden or unavailable; links to existing staff pages; no directory card
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 6.1, 6.2_
  - [x] 3.3 Write admin layout and overview tests
    - _Requirements: 4.1, 4.4, 4.5, 5.3_

- [x] 4. Checkpoint: web verification
  - Run `apps/web` tests, `tsc --noEmit` and lint for `apps/web`, then `pnpm test:repo`. Ask the user if questions arise.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "3.1"] },
    { "id": 2, "tasks": ["1.3", "2.1", "3.2"] },
    { "id": 3, "tasks": ["2.3", "3.3"] },
    { "id": 4, "tasks": ["4"] }
  ]
}
```
