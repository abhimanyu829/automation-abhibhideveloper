# Phase 5 — Stage 5.9: regression and end-to-end verification

Nothing new was built in this stage. Everything here was run against the tree that Stages 5.1–5.7
produced, and the point is to show that Phase 5 changed nothing it was not allowed to change.

## 1. Regression: earlier phases are intact

| Suite                         | Result                            | What it protects                                                      |
| ----------------------------- | --------------------------------- | --------------------------------------------------------------------- |
| API unit (32 files)           | **437 / 437**                     | Phase 1–4 logic, including every Activepieces unit suite              |
| API integration (34 files)    | **358 / 359** in the parallel run | tenancy, RLS, auth, invitations, audit, health, migration, boundaries |
| Web (all)                     | **98 / 98**                       | auth UI, forms, embed loader and component                            |
| Repository guards             | **72 / 72**                       | config drift, secret posture, docs, CI, compose, image contents       |
| Lint (`pnpm lint`)            | exit 0                            |                                                                       |
| API typecheck / web typecheck | exit 0 / exit 0                   |                                                                       |

The single failure is documented in `test-results.md` §3: `PWD-069`, a Phase 4 throttle assertion, returns
`202` where it expects `429` when 34 files share one Redis instance; it passes **40/40** in isolation. It
is not caused by Phase 5 (no rate-limit, auth, or Redis file was touched) and it was not silenced.

Boundary guards prove the _negative_ direction too: `automation-boundary.test.ts` (`APB-231`–`APB-235`)
fails on any new `ACTIVEPIECES_*` string in web sources, any vendor admin credential, any connection
credential column, and any cross-project phrasing in repository sources. They were adjusted twice during
Phase 5 — once to exclude the closed error-code enum by exact membership, once to rename a fixture — and
both changes were narrowed rather than emptied.

## 2. Load baseline (bounded, reproducible)

`pnpm --silent vitest run --config vitest.integration.config.ts test/integration/load-baseline.test.ts`
→ **1 passed**, 65 s wall, `failures: []`.

Configuration: 10 tenants, 10 users each (100 users), 3 workspaces per tenant, concurrency 16,
Node v24.22.0, win32, database connections at end **10** (bounded, not growing).

| Operation         | n   | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
| ----------------- | --- | -------- | -------- | -------- | -------- |
| register          | 100 | 98       | 171      | 574      | 574      |
| verify            | 100 | 70       | 122      | 182      | 182      |
| login             | 100 | 461      | 724      | 819      | 819      |
| sessionValidation | 100 | 115      | 146      | 169      | 169      |
| tenantList        | 100 | 118      | 169      | 196      | 196      |
| workspaceList     | 100 | 217      | 255      | 265      | 265      |
| memberList        | 100 | 298      | 424      | 469      | 469      |
| crossTenantDenial | 100 | 211      | 369      | 408      | 408      |

`crossTenantDenial` is measured on purpose: a refusal must not be _cheaper_ than a success in a way that
lets an attacker infer existence from latency, and it is not — it costs roughly what a member list does,
because it performs the same authorization work before answering.

Phase 5 adds no new hot path to this baseline: every Activepieces route refuses before touching the
database or the network, so the integration cannot regress these numbers. A licensed deployment will need
its own baseline, and that is stated rather than assumed.

## 3. Security and supply-chain checks

| Check              | Command                                      | Result                                                                                                                                                                  |
| ------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependency audit   | `node scripts/security/dependency-audit.mjs` | exit 0                                                                                                                                                                  |
| Image verification | `node infra/scripts/verify-api-image.mjs`    | `{"status":"ready",…}` — documented image builds, carries no credential, boots from environment configuration, reports ready without a manual database edit (`OPS-230`) |
| Secret posture     | `pnpm test:repo` → `P1-INF-009/010`          | passes, with one audit-logged narrowing explained in `test-results.md` §4                                                                                               |
| Environment audit  | `node scripts/security/env-audit.mjs`        | prints names and classifications only, never values                                                                                                                     |

## 4. Catalogue coverage

`node scripts/report/phase4-test-coverage.mjs` → **238/240** Phase 4 catalogue ids referenced,
uncovered: `RLS-187`, `RLS-188`.

Those two remain **DEFERRED**. A background-job RLS subject does not exist in this product, and inventing
a scheduler to make them "covered" is forbidden — so the honest number stays 238/240 and Phase 4 stays
**NOT COMPLETE**.

Phase 5's own catalogue is tracked in `test-plan.md` §3 and `test-results.md` §6; the sections that
describe vendor behaviour are `BLOCKED` with owners, not counted as covered.

## 5. Verification discipline applied

- Every denial test pairs a status assertion with a re-read of the target to prove it did not change.
- "No call happens" is proven with a collaborator that fails the test if it is used, not by inspecting a
  log after the fact.
- Envelopes are printed on status assertions, so a mismatch reports the actual body.
- A green build is treated as a build, not a gate.

## 6. What this stage does not prove

It does not prove the integration works, because the integration cannot work here: no licence, no
provisioned project, no Phase 3 ingress, no alert destination. What it proves is that the code, the
guards, and the documentation are consistent with each other, and that the closed gate behaves exactly as
described in every path that could reach it.
