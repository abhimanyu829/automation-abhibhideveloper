# ADR-012 — Tenant and workspace model, and the automation binding contract

- **Status:** Accepted and implemented
- **Phase:** 4
- **Date:** 2026-05-03
- **Related:** ADR-011 (sessions), ADR-013 (RLS), ADR-015 (platform staff)

## Context

The product's ownership model must be unambiguous before any customer data, workflow, or billing record exists, because every later phase inherits it. Two errors are unrecoverable once customers are onboarded: a workspace that can drift between tenants, and a tenant that can end up with no owner.

Phase 4 also has to touch Activepieces without crossing into Phase 5. The Activepieces deployment is a separate system on a pinned version; the free plan refuses a second team project, cross-project API keys need an unlicensed capability, and there is no vendor confirmation that `ee` code may be shipped in a commercial SaaS. Any design that assumes otherwise would bake a licensing risk into the schema.

## Decision

### 1. Three levels: user → tenant membership → tenant → workspace

`users` is a global identity and carries no tenant claim. `tenants` is the customer security and administrative boundary. `workspaces` is a collaboration boundary inside exactly one tenant.

A user may belong to zero, one, or many tenants, with a different role in each. A tenant may own many workspaces. A workspace belongs to exactly one tenant.

Tenant membership is a prerequisite for any workspace access, and it is explicit: matching an email domain never grants membership. Only an invitation accepted by a verified account, or an authorised administrator action, creates one.

### 2. A workspace cannot move between tenants — enforced by the database

`workspaces` carries `unique (id, tenant_id)` in addition to its primary key, and `workspace_memberships` references `(workspace_id, tenant_id)` as a **composite foreign key**. This is the load-bearing constraint: a membership row whose `tenant_id` disagrees with the workspace's tenant is unrepresentable, not merely discouraged. A client that swaps `workspace_id` while keeping a valid `tenant_id` receives a constraint failure or an empty result, never a row from another customer.

Any future cross-tenant transfer must be a separate privileged process with its own approvals and integrity checks — never a normal user API.

### 3. Membership is a state, not a presence

`tenant_memberships` and `workspace_memberships` carry a status, and there is no DELETE policy on `tenant_memberships` (ADR-013): ending a membership is a status change, because the history of who had access, and when, is part of the security record.

Revoking a tenant membership immediately invalidates workspace access inside that tenant, even where workspace membership rows are retained for history. The check is evaluated on every request against current state, never against a claim in a session.

### 4. The last-owner invariant is transactional

A tenant must always have at least one active owner, including under concurrency. Ownership transfer and member removal both take a row lock on the tenant's owner set inside a single transaction, so two simultaneous operations cannot each observe "another owner exists" and both commit. Transfer requires the target to be an active, verified member, and requires step-up authentication.

### 5. Platform authority is a separate table, and the application cannot write it

`platform_staff_memberships` is a global table with a separate permission namespace (`platform.*`). Tenant roles never map to platform permissions, and a tenant owner never satisfies a platform check — the resolvers are different functions reading different tables (ADR-015).

Migration `0004` revokes INSERT, UPDATE and DELETE on `platform_staff_memberships`, `roles`, `permissions` and `role_permissions` from every grantee except the migration role. A compromised API process therefore cannot mint itself platform staff status or add a permission to its own role.

### 6. The automation binding is a contract with no fake state

`automation_environment_bindings` exists, and it can only say `unassigned` or `not_provisioned`. `external_project_ref` must be null — a check constraint enforces both facts.

This is deliberate and is the phase boundary in schema form:

- A workspace with no verified binding cannot be represented as workflow-ready.
- An unassigned binding cannot authorise execution.
- No Activepieces project id is ever fabricated, because none exists.
- Phase 4 never writes to the Activepieces database; the two systems keep separate databases.

When the Phase 5 adapter establishes a real binding, it will add a new state and populate the reference under its own verified integration and its own licence decision. That is a migration, not a reinterpretation of this one.

## Consequences

**Positive**

- Cross-tenant workspace access is impossible at the constraint level, not just in service code.
- The last-owner invariant survives concurrency because it is enforced with a lock inside a transaction.
- The Activepieces licensing question cannot be accidentally answered by code: without a real binding state, nothing can claim execution.
- The permission catalogue and staff table are protected from the application's own role.

**Negative / accepted costs**

- Two membership tables mean two checks on every workspace request (active tenant membership _and_ workspace authorisation). That is intended defense in depth, and the join is indexed.
- Membership history accumulates rows, because revocation is a status change. Storage grows with churn; audit value outweighs it.
- Every tenant/workspace creation is a multi-statement transaction, so an unfinished onboarding cannot be represented — a default-workspace failure rolls the tenant back entirely.
- A workspace that is archived keeps its rows and its memberships. Archiving is reversible; deletion is a separate, audited operation.

## Verification

`P4-RLS-171…190` for the boundary, plus the tenant/workspace catalogue cases (`TEN-091…110`, `WSP-111…130`, `INV-131…150`, `RBAC-151…170`). The binding contract is covered by the `APB-231…240` guard cases: no Activepieces table is written, no project id is fabricated, and the handover states that provisioning belongs to the adapter phase and remains subject to the licensing decision.
