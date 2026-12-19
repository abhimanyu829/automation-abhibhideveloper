# Phase 5 — Stage 5.6: workflow and run operations

**Status: IMPLEMENTED_BUT_LICENSE_GATED — every route refuses; the gate order and its tests are what
this stage delivers.**

The brief's Stage 5.6 exit condition is "all operations are scoped/audited/tested; production
activation remains blocked until Phase 3 Gate E passes". The second half holds trivially here — nothing
can be activated — and the first half is what was built: the routes, the shared gate sequence, the id
handling, and the tests that prove a refusal never depends on a vendor answer.

---

## 1. Routes

| Route                             | Permission                | Capability consulted | Refusal on this deployment              |
| --------------------------------- | ------------------------- | -------------------- | --------------------------------------- |
| `GET …/flows`                     | `workspace.read`          | `flows_list`         | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` |
| `GET …/flows/:flowId`             | `workspace.read`          | `flow_metadata`      | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` |
| `GET …/runs`                      | `workspace.read`          | `run_history`        | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` |
| `GET …/runs/:runId`               | `workspace.read`          | `run_history`        | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` |
| `POST …/flows/:flowId/activate`   | `workspace.update` + CSRF | `activation`         | **409 `PHASE3_INGRESS_NOT_READY`**      |
| `POST …/flows/:flowId/deactivate` | `workspace.update` + CSRF | `flow_authoring`     | 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` |

`?limit` is bounded to 1–50 and defaults to 20; `?limit=5000` is a `400 VALIDATION_ERROR` **before**
any gate runs, so a client cannot spend the vendor's quota by asking for a large page.

Paths unmounted by design: no `POST …/flows` (creation) and no `DELETE`. Both are vendor writes that
this edition cannot serve, and a route that exists only to refuse is a promise with an HTTP verb.

## 2. The gate sequence, and why the order is the security property

```
capability gate → binding read (tenant-scoped) → provisioning check → (vendor call)
```

Three consequences follow, and each is tested:

1. **No I/O before the gate.** `P5-131/P5-015` asserts `bindings.forWorkspace` is never called when
   the capability is closed. A disabled capability that still reads the database is a disabled
   capability with a side effect.
2. **No enumeration oracle.** `P5-135/P5-120` requests a plausible flow id and a fabricated one and
   gets byte-identical refusals. That is only true because the answer never depended on the id; a
   route that looked the flow up first would leak existence through timing or status.
3. **The Phase 3 dependency is named, not hidden.** Activation answers `409 PHASE3_INGRESS_NOT_READY`
   rather than a generic licence refusal. The registry ranks activation's ingress dependency above its
   licence dependency because **no licence would open activation while the ingress gate is blocked** —
   the ingress block is the proximate, actionable cause. The licence is still required; it is simply
   not the binding constraint for this one capability.

### Distinguishing the two activation refusals

The HTTP layer reports the registry's verdict. The service also checks the operator switch and the
ingress flag itself, in that order, and unit tests exercise both branches with a licensed fake:

| Configuration                                                     | Refusal                                                                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| licence absent                                                    | capability gate (registry ranks the ingress dependency for `activation`)                       |
| licence present, `ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED=false` | `409 WORKFLOW_ACTIVATION_BLOCKED`                                                              |
| licensed, switch on, `PHASE3_PUBLIC_INGRESS_READY=false`          | `409 PHASE3_INGRESS_NOT_READY`                                                                 |
| licensed, switch on, ingress ready, project provisioned           | `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` — the project API client does not exist and is not faked |

That last row is the one that keeps this stage honest: with every external condition satisfied, the
route still does not invent an empty flow list. It says the operation is not available on this
deployment, because it is not.

## 3. Identifier handling

Flow and run ids are opaque. `activepiecesIdSchema` accepts `[A-Za-z0-9_-]{8,64}` and nothing else:
no path segments, no query strings, no scheme. The check is a **shape** check, never a decode — an id
from another tenant is not distinguishable by format, and pretending otherwise would be a second,
weaker authority than the binding.

Step inputs and outputs are deliberately outside the contract. A run summary carries `id`, `flowId`,
`status`, `startedAt`, `finishedAt`; adding payloads would put customer data and connection-derived
values into a SaaS response with no data-handling decision behind it.

## 4. Verification

| Command                                                                                                          | Result |
| ---------------------------------------------------------------------------------------------------------------- | ------ |
| `pnpm --silent vitest run --config vitest.unit.config.ts test/unit/activepieces-workflow.test.ts`                | 6/6    |
| `pnpm --silent vitest run --config vitest.integration.config.ts test/integration/activepieces-workspace.test.ts` | 11/11  |
| `pnpm --silent tsc --noEmit -p tsconfig.json`                                                                    | exit 0 |
| `pnpm lint`                                                                                                      | exit 0 |

Integration-level additions to the route suite: `P5-131/P5-132` (bounded query, refusal),
`P5-135/P5-120` (no oracle; malformed id → 400), `P5-139/P5-152` (activation blocked, no token-shaped
text), `P5-180` (CSRF on the workflow write routes).

Unit-level (`activepieces-workflow.test.ts`, explicit fakes): gate-before-I/O, `BINDING_MISMATCH`
versus `PROJECT_NOT_PROVISIONED`, activation switch versus ingress, deactivation not gated on Phase 3,
and the no-fabrication row above.

## 5. What is NOT claimed

- No flow was listed, created, updated, activated, deactivated, or deleted against a real instance.
- No run was read. `P5-149`/`P5-150` (run history/detail scoped to a workspace) are BLOCKED, not
  passed: they require a provisioned project, which requires a licence this deployment does not have.
- The vendor call is absent rather than stubbed. There is no project-API client, no project API key,
  and no endpoint this edition serves; writing one now would produce a typechecked lie.

## 6. Blocker register (unchanged)

| Blocker                                        | Owner                | Effect on this stage                                                             |
| ---------------------------------------------- | -------------------- | -------------------------------------------------------------------------------- |
| No Activepieces licence / written confirmation | Product + commercial | all routes refuse at the capability gate                                         |
| No project provisioning on this edition        | Vendor edition       | `PROJECT_NOT_PROVISIONED` is the second gate and is unreachable behind the first |
| Phase 3 Gate E (public ingress / TLS)          | Phase 3 owner        | activation stays closed even if licensed                                         |
| No alert destination, no remote CI             | Owner                | metrics/logs only; see Gate I                                                    |
