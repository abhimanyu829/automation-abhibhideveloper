# Phase 5 — Stage 5.3: workspace/user identity mapping

Brief §7 and §20 Stage 5.3: mapping lifecycle, opaque IDs, role mapping, tenant-scoped access,
idempotency, concurrency protection, audit. Exit: "isolation proven with real `saas_app` role and
actual app services; no shared-project fallback."

Depends on Stage 5.2 (`900cd66`).

## 1. What was added, and what was deliberately not added

| Decision                                                                                         | Why                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New table `automation_external_identities` (migration 0008)                                      | The Phase 4 binding contract maps _workspace → environment_; a per-member identifier is a different fact and would have been a nullable column abused for two meanings |
| Extended, not duplicated, the Phase 4 boundary                                                   | The new table reuses `workspaces(id, tenant_id)` through a composite FK and the Phase 4 RLS pattern verbatim — no second tenancy model                                 |
| `state` allows only `pending` and `disabled`                                                     | There is no `provisioned` because no adapter exists. A state that cannot be reached cannot be claimed                                                                  |
| No `DELETE` policy                                                                               | History survives a suspension (P5-050) and a departed member's identifier cannot be reissued to someone else. `disableIdentity` is the only way to take access away    |
| `external_user_id` generated server-side, shape enforced by a `check`                            | `apu_` + 32 hex. Not derived from an email (which changes) or from the user id (which is ours to keep private), and not sequential (P5-034/035)                        |
| One identity per `(workspace_id, user_id)` and one member per `(workspace_id, external_user_id)` | Two unique constraints: a member cannot have two identities, and two members cannot share one                                                                          |

## 2. Role mapping: the vendor model is narrower than ours

Activepieces 0.95.0 ships exactly `ADMIN` / `EDITOR` / `VIEWER` (audit §9.2, read from the shipped
bundle). This platform has seven tenant/workspace roles. The mapping therefore grants the same or
_less_ privilege, never more:

| SaaS role                                                                  | Vendor role | Reasoning                                                                                                                                             |
| -------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenant_owner`, `tenant_admin`, `workspace_admin`                          | `ADMIN`     | Full workspace administration                                                                                                                         |
| `workspace_editor`                                                         | `EDITOR`    | Authors flows                                                                                                                                         |
| `workspace_operator`                                                       | `VIEWER`    | May run, not author. The vendor has no operator role, so the mapping takes the least-privileged option and the SaaS backend keeps the real permission |
| `workspace_viewer`                                                         | `VIEWER`    | Read-only                                                                                                                                             |
| `tenant_member`                                                            | **none**    | Tenant membership is not access to any workspace's automation                                                                                         |
| `platform_super_admin`, `platform_support_readonly`, `platform_operations` | **none**    | Platform staff must not inherit a customer project role through this path                                                                             |
| anything unrecognised                                                      | **none**    | Returns `null` rather than guessing; callers treat `null` as "no embed session"                                                                       |

`mapSaasRoleToVendorRole` is the only place this lives, and a test asserts every value it can return
is one of the three roles the installed release actually has.

## 3. Evidence

| Check                        | Command                                                                                  | Result                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Role mapping unit tests      | `… vitest.unit.config.ts test/unit/activepieces-role-mapping.test.ts`                    | **9 passed (9)**, exit 0                                        |
| Identity mapping integration | `… vitest.integration.config.ts test/integration/automation-external-identities.test.ts` | **9 passed (9)**                                                |
| Migration count guard        | `… test/integration/deployment-config.test.ts`                                           | **2 passed**, now expecting eight applied migrations            |
| Both together                | the command above                                                                        | **11 passed (11)**, exit 0                                      |
| Migration state              | `migrate.ts up`, `migrate.ts status`                                                     | `Applied 0008 … (135ms)`, `Applied migrations: 8`, `Pending: 0` |
| Typecheck / lint             | `tsc --noEmit`, `eslint`                                                                 | exit 0 / exit 0                                                 |

What the integration suite proves, through the real `saas_app` runtime role:

- one identity per member per workspace, stable on repeated calls (same row id, same
  `external_user_id`, same `created_at`);
- **eight concurrent** `ensureIdentity` calls produce exactly one row and one identifier — the
  `on conflict do nothing` plus an in-transaction re-read is the idempotency mechanism, not a check
  performed in application memory;
- the same user in a second workspace gets a _different_ identifier;
- renaming the user's email leaves the identifier unchanged (P5-043);
- a foreign tenant holding a perfectly valid context of its own lists **zero** rows for our
  workspace, and a null-scope read sees zero (P5-040/041);
- `disableIdentity` keeps the row and its identifier and reports `state: 'disabled'`, and a
  subsequent `ensureIdentity` neither mints a new identifier nor silently re-enables it (P5-050);
- a `delete` from a runtime session affects no rows — there is no delete policy (P5-051);
- the schema refuses a non-opaque identifier and refuses `state: 'provisioned'`, so the "cannot claim
  readiness" property is enforced by the database, not only by code.

## 4. Not done in this stage, and why

- **No provisioning.** Every row is `pending`; `project_provisioning` remains `LICENSE_GATED` in the
  capability registry. Nothing in this stage can produce a vendor project reference, and the Phase 4
  constraint still forbids one (`external_project_ref is null` in every state).
- **No HTTP surface.** These are services; routes come with the embed-session endpoint (Stage 5.4/5.5)
  and must authorize through the existing `AuthorizationEvaluator`.
- **No audit events yet** for identity creation: Stage 5.8 owns the audit wiring, and adding events
  now would mean an audit action without a route that could produce it. Recorded so it is not
  mistaken for done.

## 5. Blockers unchanged

Licence (provisioning, embed, flows, runs, connections), Phase 3 Gate E (activation family). Phase 4
remains **NOT COMPLETE**; `RLS-187`/`RLS-188` remain deferred.

## 6. Stage 5.4 (next)

Embed-token service, behind the licence gate: RS256 signing with a `kid`, the version-specific claims
the pinned release expects, a short expiry, key material only via a secret reference (never in the
database or the bundle), an emergency-rotation path, and refusal when the gate is closed — which is
the state today, so the honest deliverable is a fully tested signer plus a `BLOCKED_BY_LICENSE`
status for the end-to-end exchange (`P5-090`).
