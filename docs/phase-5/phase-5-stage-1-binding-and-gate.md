# Phase 5 — Stage 1: the binding contract states and the provisioning gate

Stage 1 of the controlled Phase 5 track, after the Stage 0 preflight
([`phase-5-preflight.md`](phase-5-preflight.md)). Design plus the two pieces of machinery that
must exist **before** any adapter: a binding that can say _why_ it has no automation environment,
and a server-side gate that refuses provisioning for a named reason.

No Activepieces capability was enabled, called or claimed in this stage. The gate's job is to make
that impossible to do by accident.

## 1. What was built

### 1.1 Migration 0007 — `automation_capability_states.sql`

Phase 4 allowed exactly two binding states, both meaning "no automation environment":
`unassigned` and `not_provisioned`. Stage 0 established that the reason a workspace has no
environment is one of four things, and that an operator reading a screen or a log needs to know
which. This migration adds the ability to record it — and nothing else:

| Change                                                                       | Why                                                                                                                                                                   |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state` may now be `unassigned`, `not_provisioned` or `provisioning_blocked` | A blocked binding is a real state, distinct from "nobody has looked at it yet".                                                                                       |
| New `blocked_reason text`                                                    | The reason is data, so the API and the UI report the same thing.                                                                                                      |
| `automation_bindings_blocked_reason_paired`                                  | `provisioning_blocked` **must** carry a reason, and an unblocked binding **must not**. Both directions, so a stale reason cannot linger.                              |
| `automation_bindings_blocked_reason_valid`                                   | Closed vocabulary: `licence_required`, `plan_limit`, `infra_blocked`, `not_configured`. Free text would leak vendor detail to clients and drift from the application. |
| `automation_bindings_no_ref_until_provisioned` (tightened)                   | `external_project_ref is null` in **every** state. Unchanged in effect, simpler in form.                                                                              |
| `automation_bindings_state_valid` (extended)                                 | `provisioned` remains illegal. There is still no way to claim readiness.                                                                                              |

Unchanged and re-verified: `automation_bindings_workspace_unique` (one binding per workspace),
`automation_bindings_workspace_in_tenant` (composite FK `(workspace_id, tenant_id)` →
`workspaces(id, tenant_id)`, so a binding cannot straddle two tenants), and `ENABLE` + `FORCE ROW
LEVEL SECURITY` on the table.

### 1.2 `src/tenancy/automation-capability.ts` — the gate

A pure decision function over two configuration inputs. No I/O, no database, no network, nothing
to mock.

| Rule                                       | Behaviour                                                                                | Why it is written that way                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Closed by default                          | Unset, empty or unrecognised `AP_INTEGRATION_MODE` → `disabled`, reason `not_configured` | A typo must close the gate, not open it.                                                                                 |
| Two-key open                               | `AP_INTEGRATION_MODE=enabled` **and** `AP_INTEGRATION_LICENCE_CONFIRMED=true`            | The gate cannot verify a licence, so it refuses without the owner's explicit assertion that written confirmation exists. |
| Nominating a reason, not a generic refusal | Closed states report `licence_required` / `not_configured`                               | An operator must see which document or decision is missing.                                                              |
| `read_only` is not `enabled`               | `read_only` never permits provisioning, even licensed                                    | Reading future status and creating an environment are different permissions.                                             |
| "May" vs "can"                             | An open gate still reports `provisioningImplemented: false`                              | Stage 1 ships the gate, not the adapter. Configuration alone must never imply a working integration.                     |
| No bypass                                  | `assertAutomationProvisioningAllowed` refuses when closed **and** when unimplemented     | There is no branch that returns quietly.                                                                                 |

`AutomationCapabilityDisabledError` carries `code: 'FEATURE_DISABLED'` — the same code
Activepieces answers with — so a client cannot tell whether the ceiling is ours or the vendor's,
and neither needs to.

## 2. Evidence

### 2.1 Migration applied

```
$ node node_modules/tsx/dist/cli.mjs src/database/cli/migrate.ts up
Target: postgres://127.0.0.1:55832/saas
Applied 0007_automation_capability_states.sql (55ms)
Migrations applied this run: 1
exit 0

$ node node_modules/tsx/dist/cli.mjs src/database/cli/migrate.ts status
Applied migrations: 7
Pending migrations: 0
```

### 2.2 Constraints refuse what they must (manual probes, `psql`, transaction rolled back)

```
state=provisioning_blocked, blocked_reason=null          -> violates automation_bindings_blocked_reason_paired
state=provisioning_blocked, blocked_reason='because'      -> violates automation_bindings_blocked_reason_valid
state=not_provisioned,       external_project_ref='proj'  -> violates automation_bindings_no_ref_until_provisioned
```

### 2.3 Automated tests

| Suite                             | Command                                                                                           | Result                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Unit — gate decision function     | `pnpm --silent vitest run --config vitest.unit.config.ts test/unit/automation-capability.test.ts` | **10 passed (10)**, exit 0                                                               |
| Integration — binding constraints | `... test/integration/automation-capability.test.ts`                                              | **8 passed (8)**, exit 0                                                                 |
| Migration-affected suites         | `deployment-config`, `migration-lifecycle`, `automation-capability`                               | **14 passed (14)**, exit 0                                                               |
| Full integration                  | `pnpm --silent vitest run --config vitest.integration.config.ts`                                  | **323 passed (323) over 30 files**, exit 0 — the 315 Round 45 cases plus this stage's 8  |
| Full unit                         | `pnpm --silent vitest run --config vitest.unit.config.ts`                                         | **343 passed (343) over 24 files**, exit 0 — the 333 Round 45 cases plus this stage's 10 |
| Typecheck                         | `pnpm --silent tsc --noEmit -p tsconfig.json`                                                     | exit 0                                                                                   |
| Lint                              | `pnpm lint` (repository-wide)                                                                     | exit 0                                                                                   |

The unit cases prove, among others: the default is closed; a licence-less `enabled` is refused
with `licence_required`; `read_only` never provisions; the open state is reachable only with both
keys and still reports unimplemented; falsy licence strings ("false", "0", "no", "later") do not
open it; a typo'd mode closes it while a case-normalised `ENABLED` is accepted.

The integration cases prove, against the real database under FORCE RLS: a blocked binding must say
why (both directions), the reason vocabulary is enforced, an invented project reference is refused
in **every** state, an unknown state is refused, a binding for another tenant's workspace is
refused (and the composite FK is asserted structurally, so the guarantee survives a service bug),
and a runtime session with no tenant context sees zero rows.

### 2.4 Two defects this stage found in its own work

1. **`read_only` could provision.** The first implementation checked "not disabled" rather than
   "is enabled", so `read_only` + licence confirmation returned `enabled: true`. Caught by the
   read_only test; the mode is now checked explicitly. This is exactly the class of bug a gate
   exists to prevent, which is why the gate has a test per state rather than one happy path.
2. **A test encoded the wrong expectation.** The first typo case asserted that `'ENABLED '`
   (upper case, trailing space) must stay closed. The parser deliberately normalises case and
   whitespace so an operator can write `ENABLED`; the test now asserts that normalisation
   _opens_ the gate while a word outside the vocabulary closes it. Correcting the test, not the
   parser, is the right call here — but it is recorded rather than quietly edited.

## 3. Security findings

- No new attack surface: Stage 1 adds no route, no controller and no UI. The gate is a library
  module, and the migration only tightens constraints.
- `P4-KI-40` (local development secrets printed into an operator transcript during the Stage 0
  preflight) remains open with its remediation in the Phase 4 register;
  `scripts/security/env-audit.mjs` is the corrective control.
- The gate's refusal is server-side and cannot be reached by a request: there is no endpoint that
  sets `AP_INTEGRATION_MODE`, and the decision is computed from the process environment.

## 4. Remaining blockers (unchanged by this stage)

| Blocker                                                       | Status      | Consequence                                                                                                |
| ------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| No written vendor confirmation for shipping `ee` code         | owner       | Every ee capability stays gated; `AP_INTEGRATION_LICENCE_CONFIRMED` stays unset, so the gate stays closed. |
| No Activepieces licence key                                   | owner       | Project provisioning unavailable.                                                                          |
| Free plan answers `402 FEATURE_DISABLED` for a second project | vendor/plan | Tenant-per-project isolation impossible on this plan; not worked around.                                   |
| No public DNS/TLS (ADR-009)                                   | owner       | No webhook ingress, no scheduling, no customer activation.                                                 |
| No mail credentials / alert destination / git remote          | owner       | Unchanged from the Phase 4 register.                                                                       |

Also open from Stage 0, and _not_ fixed here: Phase 4's deferred `RLS-187`/`RLS-188` remain
deferred in [`../phase-4/phase-4-carry-over-register.md`](../phase-4/phase-4-carry-over-register.md),
and Phase 4 remains **NOT COMPLETE**.

## 5. What Stage 2 may do

Stage 2 is the first stage that may touch the workspace surface, still without any Activepieces
call:

1. Expose the binding state through the existing workspace detail response — or a dedicated
   read route under `/tenants/:tenantId/workspaces/:workspaceId/automation-binding` — always
   reporting `ready: false` and the reason, with a permission from the Phase 4 catalogue.
2. Persist `provisioning_blocked` (with its reason) when a workspace is created, driven by the same
   gate decision, so a client never sees `unassigned` where the truth is "blocked by licence".
3. Add the tests that assert the closed direction at the HTTP boundary: the route reports
   `ready: false`, the refusal code is stable, and no request field can change the state.
4. Update the OpenAPI contract and the permission matrix documentation.

Stage 2 must not: call Activepieces, mint tokens, provision projects, enable customer-facing
automation actions, or weaken `STRICT` / `SANDBOX_CODE_ONLY` / the SSRF allowlist.

## 6. Commit

`phase-5 stage 1: gate automation provisioning and let a binding say why it is blocked`
(direct parent: `d47b074`, the Stage 0 preflight commit).
