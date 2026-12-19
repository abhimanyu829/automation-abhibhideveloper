# Phase 5 — identity and project mapping

## 1. The mapping

```
SaaS tenant ─► SaaS workspace ─► automation binding ─► (vendor project, when provisioned)
SaaS user   ─► workspace identity row ─► stable opaque external user id ─► vendor external user
```

Two rows carry it, both FORCE-RLS and both tenant-scoped:

| Row                               | Holds                                                                      | Never holds                                 |
| --------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| `automation_environment_bindings` | tenant, workspace, provider, state, blocked reason, `external_project_ref` | a project reference unless provisioned      |
| `automation_external_identities`  | workspace, user, `external_user_id`, state                                 | email, name, role, or any vendor credential |

## 2. Stable identifiers

**External user id: `apu_` + 32 hex characters**, generated with `randomBytes(16)`.

Chosen so that it:

- cannot be a sequential value a caller could enumerate;
- cannot be derived from an email (which changes) or from the SaaS user id (which is the platform's
  internal identifier and should not leak);
- can be constrained in the database (`check (external_user_id ~ '^apu_[0-9a-f]{32}$')`), so a hand-
  written row cannot invent a different shape.

Uniqueness is enforced twice, in both directions the vendor could confuse:

- `unique (workspace_id, user_id)` — one identity per member per workspace;
- `unique (workspace_id, external_user_id)` — one vendor identity per workspace, never shared.

The composite foreign key `(workspace_id, tenant_id) → workspaces (id, tenant_id)` means a row cannot
name a workspace belonging to another tenant, even if someone bypassed row-level security.

**Never accepted from the browser.** There is no request field for either id: they are derived from the
session and the binding, in that order. `P5-036`/`P5-037` are satisfied by absence of the input.

## 3. Lifecycle

| Phase                  | Trigger                                       | Change                                                                   |
| ---------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| `pending`              | first authorized request for a member         | row inserted (idempotent `insert … on conflict do nothing` then re-read) |
| provisioned / verified | **not reachable** — requires a vendor project | no code path sets it                                                     |
| `disabled`             | member removed or suspended                   | state flips; the row is kept                                             |
| deleted                | **never**                                     | there is no delete policy on the table                                   |

Concurrency: `ensureIdentity` uses an insert-on-conflict followed by a re-read, so two simultaneous
requests for the same member produce one row and both callers receive the same id (`P5-048`, `P5-049`,
`P5-215`).

History is retained deliberately. An identity that could be deleted could be re-created with a
different id, and any vendor-side reference to the old id would silently become a reference to a
different person.

## 4. Role mapping

One function, `mapSaasRoleToVendorRole`, is the only translation:

| SaaS role            | Vendor project role | Why                                                                                 |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------- |
| `tenant_owner`       | `ADMIN`             | owns the tenant; holds no workspace membership row, so it must be mapped explicitly |
| `tenant_admin`       | `ADMIN`             | administers all workspaces                                                          |
| `workspace_admin`    | `ADMIN`             | manages the workspace                                                               |
| `workspace_editor`   | `EDITOR`            | authors flows                                                                       |
| `workspace_operator` | `VIEWER`            | may act on runs, not author                                                         |
| `workspace_viewer`   | `VIEWER`            | reads                                                                               |

Nothing is ever mapped to `ADMIN` by default. An unknown role returns `null`, and `null` means _no
embed session at all_ — not "pick a default".

### The honest limit

Vendor project roles are only `ADMIN`, `EDITOR`, `VIEWER`. The vendor cannot distinguish
`workspace_operator` from `workspace_viewer`, so **the iframe cannot enforce the SaaS RBAC model**.
Where SaaS is stricter, SaaS enforces it: every vendor-backed route requires a SaaS permission before
the capability gate (`workspace.read` for reads, `workspace.update` for writes and for minting a
session). A viewer is refused `POST embed-session` with `403 FORBIDDEN` even while the licence gate
would also have refused it — authorization runs first, which is what stops a licence ever becoming a
bypass (`P5-070`).

## 5. Tenant isolation evidence

| Property                                                       | Evidence                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A foreign workspace id is indistinguishable from a missing one | `P5-062`, Phase 4 tenancy suites                                             |
| Mapping reads are tenant-scoped and RLS-enforced               | `automation-external-identities.test.ts`, real `saas_app` role               |
| Two tenants cannot share a project                             | `check (external_project_ref is null)` in every state, migration 0007        |
| No email-derived identity                                      | schema has no email column; id is random (`P5-042`–`P5-044` by construction) |
| Concurrent creation does not duplicate                         | `P5-048`/`P5-049` (identity suite), `P5-215` (route suite)                   |
| Disabled identity keeps history                                | no delete policy; state column only (`P5-050`)                               |

## 6. Provisioning: the part that does not exist

`external_project_ref` is constrained to `null` in every binding state. That is not an oversight; it
is the schema saying _this deployment cannot provision a project_. Consequences:

- `ACTIVEPIECES_PROJECT_NOT_PROVISIONED` is a normal answer, not an anomaly;
- `AutomationBindingService.isProvisioned` reads the **reference**, never the state name, so a state
  string cannot make an unprovisioned workspace look ready;
- there is no fallback path, no "shared project" constant, and no reconciliation job that could create
  one silently (`P5-046`, `P5-047`).

Provisioning becomes possible only with a licence and a reviewed migration that introduces a
provisioned state plus an adapter operation to create the project. Neither exists, and this document
does not pretend it does.
