# Phase 5 — completion report

**Status: COMPLETE WITH BLOCKED GATES.** Every deliverable the brief names exists and is evidenced.
Gates D, E, F, and I are **BLOCKED** on owner infrastructure (licence, provisioning, Phase 3 ingress, alert
destination) — blocked is not passed, and this report never says otherwise. Phase 6 must not start.

This report states what was built, what was proven, what was refused, and what is still missing. It does
not claim a working vendor integration, because there is none: no token from this deployment has ever
reached Activepieces, and no builder has ever rendered in a customer's browser here.

---

## 1. The honest one-paragraph summary

Phase 5 built the entire SaaS half of an Activepieces integration — the adapter boundary, the pinned
capability registry, the identity and project-binding mapping, the RS256 embed-token service and its key
metadata, the workspace/status/capabilities surface, gated flow/run/connection routes, the browser embed
loader with a pinned SDK version and a strict CSP — and then made all of it refuse, because the
deployment has no Activepieces licence, no project provisioning, and no Phase 3 ingress. Every refusal is
a real HTTP answer with a stable error code, a metric, and an audit record. Nothing was faked to make a
gate look green: not a licence, not a project, not a token exchange, not an iframe, not a mail, not an
alert, and not a scheduler for the Phase 4 jobs that remain deferred.

## 2. Gate status

| Gate | Requirement                                         | Status      | Why                                                                                                                                                                     |
| ---- | --------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A    | Pinned instance + authenticated health/flags        | **PASS**    | 0.95.0 image, digest verified, `/api/v1/health` → `Healthy`                                                                                                             |
| B    | Licensable-capability audit recorded, not guessed   | **PASS**    | 14 capabilities with five states; evidence table in `activepieces-capability-matrix.md`                                                                                 |
| C    | Identity/binding mapping with FORCE RLS, no secrets | **PASS**    | migrations 0007–0009, stable opaque ids, key metadata only                                                                                                              |
| D    | Real token exchange accepted by the vendor          | **BLOCKED** | requires a licence; never attempted, never simulated                                                                                                                    |
| E    | Builder rendered in a real iframe against a project | **BLOCKED** | requires licence + provisioned project + public embed origin                                                                                                            |
| F    | Project provisioning per workspace                  | **BLOCKED** | edition cannot provision; `external_project_ref` constrained null                                                                                                       |
| G    | Workflow/run/connection operations                  | **PARTIAL** | routes and gates implemented and tested; every operation refuses (`LICENSE_GATED` / `CAPABILITY_UNAVAILABLE`)                                                           |
| H    | Execution and activation controls                   | **PARTIAL** | activation refuses `409 PHASE3_INGRESS_NOT_READY`; no flow can execute here                                                                                             |
| I    | Observability                                       | **PASS**    | counters distinguish licence denials from outages, latency carries no identifier, audit covers issue/deny/fail; **alert delivery is a separate blocker** recorded below |
| J    | Documentation set                                   | **PASS**    | 15 §22 documents, a traceability register, three ADRs, stage records 5.1–5.9, and a guard that fails if a documented command does not exist                             |

"PARTIAL" is not a polite "done". Gate G has zero working vendor operations: the routes exist, are
scoped, are tested, and refuse. Gate H is blocked by Phase 3, not by this phase. And there is no alert
destination at all, so nothing pages anyone — an incident would currently be discovered by a customer.
That is recorded as a blocker, not absorbed into a green status.

## 3. What was delivered

### Code

| Area      | Artefacts                                                                                                                                                                                                                                           |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adapter   | `activepieces.adapter.ts` (closed operation set `{health, flags}`), `activepieces.transport.ts` (single-host allowlist, redirect refusal, body/time bounds), `activepieces.retry.ts`, `activepieces.pagination.ts`, `activepieces.observability.ts` |
| Gates     | `activepieces.capability-registry.ts` (14 ids, 5 states, `refusalFor`), `activepieces.config.ts` (startup validation naming the variable, never the value)                                                                                          |
| Identity  | `automation-binding.service.ts`, `automation-identity.service.ts`, migrations `0007`–`0009`                                                                                                                                                         |
| Token     | `activepieces.embed-token.ts` (RS256, `kid`, TTL 30–600 s, `jti`, redaction), `automation-signing-key.store.ts` (one active key)                                                                                                                    |
| Surface   | `activepieces.controller.ts` + `workspace`/`workflow`/`connections` services: `GET capabilities                                                                                                                                                     | status | flows | flows/:id | runs | runs/:id | connections`, `POST embed-session`, `POST flows/:id/activate | deactivate` |
| Browser   | `lib/embed-sdk.ts` (exact-version pin 0.17.0, no `async`/`defer`, dedupe, route allowlist), `components/activepieces-embed.tsx`, CSP in `next.config.ts`                                                                                            |
| Contracts | 13 Phase 5 error codes, capability/status/embed/flow/run/connection schemas                                                                                                                                                                         |

### Tests

`439` API unit, `360` API integration (34 files, all green in the final run), `98` web tests (27 of them
embed-specific), `76` repository guards. Full detail and the one flaky failure in `test-results.md`.
Stage 5.9 re-ran everything against the finished tree: web and repository suites green, the load baseline
(100 users / 10 tenants, 0 failures, bounded connections), the dependency audit, and the image-verification
check `OPS-230`. Figures and the Phase 4 coverage number (238/240, `RLS-187`/`RLS-188` deferred) are in
`phase-5-stage-5.9-regression-and-verification.md`.

### Documentation

`pre-implementation-audit.md` (ten answers), `phase-5-preflight.md`, `activepieces-capability-matrix.md`,
`identity-project-mapping.md`, `embed-authentication.md`, `api-contract.md`, `sdk-compatibility.md`,
`architecture.md`, `security-threat-model.md`, `license-and-commercial-gates.md`, `test-plan.md`,
`test-results.md`, `operations-runbook.md`, `deployment-guide.md`, `known-limitations.md`,
`phase-4-carry-over-register.md`, stage records 5.1–5.7, ADR-011, ADR-012, ADR-013.

Catalogue traceability is machine-checked: `node scripts/report/phase5-test-coverage.mjs` reports **123** ids
named by a test, **43** declared unevidenced in `catalogue-traceability.md`, **59** mentioned only in a
document, and **0** in none of the three. The 43 are not satisfied requirements — they are requirements this
deployment does not evidence, listed so that nobody reads the count of tests as the count of met criteria.

## 4. Refusals that were verified, not assumed

| Behaviour                                                                         | Evidence                                                                                              |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| No licence → `403 ACTIVEPIECES_FEATURE_NOT_LICENSED`                              | `activepieces-workspace.test.ts`, `activepieces-workflow.test.ts`, `activepieces-connections.test.ts` |
| Closed capability causes **no** database or network work                          | unit tests assert `bindings.forWorkspace` is never called                                             |
| A fabricated id is answered identically to a plausible one                        | `P5-135`/`P5-120`                                                                                     |
| Activation names `PHASE3_INGRESS_NOT_READY` rather than a generic refusal         | route test, plus a unit test proving the licensed-operator branches                                   |
| Authorisation is refused before the licence gate                                  | viewer gets `403 FORBIDDEN`, so a licence can never become a bypass                                   |
| No credential in a connection payload or the audit log                            | allowlist-mapper test, `sanitizeMetadata` tests                                                       |
| The web app creates no iframe, no script, and no request while the gate is closed | `activepieces-embed.test.tsx`                                                                         |

## 5. Corrections made during the phase (evidence that the gates are real)

These are recorded because each one was a _wrong_ answer that a test or a probe caught:

1. `status` returned `500` because the code selected a `provisioning_blocked` **column** that does not
   exist; it is a `state`. Fixed by reading the state column and deriving the flag.
2. `embed_session` refused tenant owners: they hold no workspace membership row, so
   `mapSaasRoleToVendorRole(context.workspaceRole)` returned `null`. Fixed to
   `workspaceRole ?? tenantRole`.
3. A missing licence answered `409 PROJECT_NOT_PROVISIONED` — the downstream consequence — instead of the
   commercial refusal. Fixed by moving the capability gate before the binding read.
4. A test `ACTIVEPIECES_BASE_URL` override had no effect because the module read `process.env` at factory
   time, violating the Phase 1 config rule. Fixed by `ActivepiecesModule.register(resolved)` and passing
   the app's parsed environment.
5. An integration test expected the licence code for activation; the registry ranks the Phase 3 ingress
   dependency first, correctly. The **test** was wrong and was corrected, not the gate.

## 6. What is missing, with owners

| Missing                                                           | Owner                              | Unblocks                               |
| ----------------------------------------------------------------- | ---------------------------------- | -------------------------------------- |
| Activepieces licence + written commercial confirmation            | product / commercial               | Gate D, E, F, and every licensed route |
| Project provisioning capability                                   | vendor edition (needs the licence) | `external_project_ref` can be non-null |
| Phase 3 Gate E: public HTTPS origin, TLS, observed triggered runs | Phase 3 owner                      | activation family, licence or not      |
| Alert destination                                                 | owner                              | `P5-205`; without it, no paging        |
| Remote Git + CI                                                   | owner                              | reproducible remote evidence           |
| Rotation of local dev secrets (`P4-KI-40`)                        | owner                              | safe non-development use               |

## 7. Phase 4 carry-over — explicitly unchanged

- Phase 4 remains **NOT COMPLETE**. Nothing in this report changes that, and no Phase 5 work was used to
  justify changing it.
- `RLS-187` and `RLS-188` remain **DEFERRED**, not passed. No scheduler or background job was invented to
  close them; a real job subject does not exist in this product.
- `P4-KI-40` (local development secrets printed during an early probe) remains **OPEN** with rotation
  required before any non-development use. The corrective control (`scripts/security/env-audit.mjs`)
  prints names and classifications only.

## 8. Compliance statement

No paid or Enterprise capability was enabled. No entitlement was bypassed by database writes, private
endpoints, modified vendor code, or shared administrative credentials. `AP_NETWORK_MODE=STRICT`,
`SANDBOX_CODE_ONLY`, the SSRF allowlist, FORCE RLS, transaction-local scoping, and the non-superuser
runtime role are intact and untouched. No provisioning success, shared-project fallback, CI result, mail
delivery, staging TLS, or alert was fabricated. Every vendor capability is recorded as verified,
licence-gated, infrastructure-blocked, or not started, behind a server-side gate.

## 8a. Final verification (this tree, this machine)

| Check                                | Result                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| API unit                             | 439 passed / 439, 33 files                                                            |
| API integration                      | 360 passed / 360, 34 files, ~295 s                                                    |
| Web                                  | 98 passed / 98                                                                        |
| Repository guards                    | 76 passed / 76                                                                        |
| API typecheck / web typecheck / lint | exit 0 / exit 0 / exit 0                                                              |
| Migrations                           | 9 applied, 0 pending                                                                  |
| Load baseline                        | 100 users / 10 tenants, ailures: [], 10 connections at end                            |
| Dependency audit, image verification | exit 0;                                                                               |
| eady, no credential (OPS-230)        |
| Catalogue traceability               | 123 cited by a test, 43 declared unevidenced with a reason, 59 document-only, 0 drift |
| Git                                  | clean tree; Phase 5 delivered across the Stage 5.5–5.9 commits                        |

## 9. Recommendation

The correct next action is commercial and infrastructural, not technical: obtain the licence and written
confirmation, pass Phase 3 Gate E, provision a secret-manager resolver, then return to Gate D and Gate E
of this phase. Writing more Phase 5 code before that would produce more refusals and no more working
capability — and a Phase 6 built on an unlicensed, unprovisioned integration would be built on nothing.
