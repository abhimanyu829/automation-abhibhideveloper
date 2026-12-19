# Phase 6 — completion report

**Status: MARKETPLACE IMPLEMENTATION COMPLETE — DEPLOYMENT BLOCKED.**

The catalogue, lifecycle, validation, storage, authorization, audit, and customer browse surface work
end to end and are verified. Actual Activepieces import/provisioning/activation stays blocked by the Phase
5 licensing and Phase 3 ingress constraints, and this phase does not attempt to change that. Nothing here
claims a customer can deploy a workflow.

## 1. Repository state

| Item                        | Value                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------- |
| Branch                      | `main`, no Git remote configured (nothing pushed)                                     |
| Phase 5 baseline            | `e176ead` — `docs(phase-5): correct the gate table and record the final verification` |
| Working tree at report time | Phase 6 changes only (see §2); no unrelated edits                                     |
| Migrations                  | 10 applied, 0 pending, checksums verified by the existing runner                      |
| Activepieces                | pinned 0.95.0, digest `sha256:bd0e6e93…adf39` (unchanged)                             |

## 2. Files created or modified

**API** (`apps/api`)

- `migrations/0010_automation_templates.sql` — **new**, applied (156 ms): two tables, constraints,
  indexes, RLS policies, three `platform.templates.*` permissions and their role grants.
- `src/templates/` — **new module**: `templates.module.ts`, `template.service.ts`,
  `template-admin.controller.ts`, `template-marketplace.controller.ts`, `template-package-validator.ts`,
  `template-manifest.ts`, `zip-reader.ts`, `template-storage.service.ts`, `template-deployment.service.ts`,
  `template-capability-source.ts`, `template.errors.ts`.
- `src/app.module.ts`, `src/bootstrap.ts`, `src/config/parse-env.ts`, `src/authorization/permissions.ts`
  — modified (module wiring, raw-body route, three configuration values, permission catalogue).

**Contracts** (`packages/contracts`)

- `src/index.ts` — Phase 6 error codes, enums, request/response schemas, and the versioned package
  manifest (`templateManifestSchema`, schema version 1) with package extension allow-lists.

**Web** (`apps/web`)

- `lib/templates.ts`, `lib/browser-templates.ts`, `lib/server-templates.ts`, `lib/api-client.ts`
  (raw-body support), `components/deployment-panel.tsx` — new/modified support.
- `app/admin/templates/page.tsx`, `app/admin/templates/create-template-form.tsx`,
  `app/admin/templates/[templateId]/page.tsx`, `app/admin/templates/[templateId]/template-admin-panel.tsx`,
  `app/marketplace/page.tsx`, `app/marketplace/[slug]/page.tsx`, `app/layout.tsx`.

**Tests**

- `test/unit/template-package-validator.test.ts` (18), `test/unit/template-deployment.test.ts` (6),
  `test/integration/template-marketplace.test.ts` (28), `test/helpers/template-package.ts`.
- Four existing fixtures updated because migration 0010 legitimately changed the fact they assert
  (listed in `test-results.md`; no assertion weakened).

**Docs**

- `docs/phase-6/` — this report, `preflight.md`, `template-package-format.md`,
  `template-lifecycle-and-api.md`, `security-and-validation.md`, `test-results.md`.
- `docs/development/environment-variables.md`, `.env.example` — the three new variables.

No ADR was created: every decision in this phase follows an existing convention (module boundaries,
guards, RLS policy style, storage wrapper, error envelope). The one genuinely contestable choice — that
published immutable versions are protected by the _absence_ of an UPDATE policy — is recorded in
`security-and-validation.md` §RLS rather than as an ADR.

## 3. Admin features that work end to end

Verified through the real HTTP surface with a platform super-administrator session at `mfa` level:

- create a draft (201, row visible, invisible to the marketplace);
- duplicate slug → `409 CONFLICT` with the original untouched;
- upload a ZIP package → validated, stored privately, `sha256` recorded, version listed;
- see validation findings, workflow-format status, size, checksum, storage key, required pieces;
- edit draft metadata (refused once published);
- submit for review (idempotent);
- publish a validated version (pointer + status in one statement);
- re-upload the same version → `409 TEMPLATE_VERSION_IMMUTABLE`;
- unpublish (leaves the marketplace, keeps `published_version_id` and all versions);
- archive (terminal; further uploads/publishes → `409 INVALID_STATUS_TRANSITION`).

UI: `/admin/templates` (list + create form) and `/admin/templates/[id]` (metadata, upload with limits,
validation findings, version history with checksum and object key, lifecycle actions).

## 4. Customer marketplace features that work end to end

- `/marketplace`: published-only list, search over name/summary/tags, category filter, pagination, a
  visible "deployment is not available" note per row.
- `/marketplace/[slug]`: description, version, Activepieces range, required pieces, setup instructions,
  pricing **labelled informational**, and the deployment panel rendering the API's own answer with the
  blocked capabilities named.
- Draft, archived, and superseded versions are `404` to a customer; customer payloads contain no id,
  storage key, checksum, or URL.
- Backend-enforced: the API selects published rows only; the UI merely renders what it is given.

## 5. Package format and validation

ZIP with required `manifest.json` (schema version 1, `.strict()`) and required `workflow.json`, optional
`README.md` and `assets/**` (`.md .txt .png .svg .jpg .jpeg .gif`). Documented in
`template-package-format.md`.

Validation is static and never executes anything: size → archive readability → entry limits (compressed
5 MiB / uncompressed 25 MiB / 200 entries, each configurable) → path/symlink/special-file/duplicate
refusal → manifest presence and schema → slug reconciliation → workflow JSON object → extension
allow-list → best-effort credential scan. Errors ⇒ `invalid` (cannot be published); warnings ⇒
`compatibility_unverified` (publishable, admin reviewed); otherwise `valid`.

**Workflow format is `unverified`.** No Activepieces 0.95.0 export fixture exists in this repository and
no import format is documented offline, so the validator refuses to invent one. Every version in this
build therefore reports `compatibility_unverified`, and the deployment preflight reports
`WORKFLOW_IMPORT` blocked.

## 6. Storage privacy and checksum evidence

- Objects live under `buildObjectKey('platform', ['templates', templateId, versionId, 'package.zip'])`
  in the private bucket; no public URL, no signed URL, no customer download route.
- The digest is computed server-side from the validated bytes; a client-supplied checksum is neither
  accepted nor trusted. `TPL-23` reads the object back through the storage service and verifies it
  against the recorded `sha256`.
- An invalid package is **not stored at all** — no row, no object — and is audited as `denied`
  (`TPL-25`).
- Every version has its own object key, which is what makes "immutable" physical rather than nominal.

## 7. RLS and authorization evidence

- `FORCE ROW LEVEL SECURITY` retained on both new tables; the runtime role is unchanged (non-superuser,
  non-`BYPASSRLS`, non-owner).
- Policies: published-only reads for authenticated customers; staff reads for any status;
  staff-only inserts/updates; **no** delete policy on either table and **no** update/delete policy on
  versions.
- `TPL-12` proves the database itself refuses an `UPDATE` and a `DELETE` of a version issued as the
  runtime role (0 rows affected, row still present).
- Guards: `@PlatformStaff()` + `@RequirePermission('platform.templates.*')` + `mfa` session level.
  `TPL-02` proves both the un-stepped-up refusal (`MFA_REQUIRED`) and that completing the challenge is
  what grants access. Read-only staff can list but not create or publish.
- Customer visibility is enforced in SQL (`status = 'published'`), not in the browser.

## 8. Audit evidence

`TPL-24` reads the `audit_events` rows back and asserts actor, outcome, and target for
`template.created`, `template.updated`, `template.version.uploaded`, `template.submitted`,
`template.published`, `template.unpublished`, `template.archived`, plus a `denied` record for a rejected
upload. Events carry `actorType: 'platform_staff'` and never contain workflow contents.

## 9. Test commands and exact counts

| Command                                                        | Result                           |
| -------------------------------------------------------------- | -------------------------------- |
| `apps/api`: `vitest run --config vitest.unit.config.ts`        | **463 passed**, 35 files, exit 0 |
| `apps/api`: `vitest run --config vitest.integration.config.ts` | **388 passed**, 35 files, exit 0 |
| `apps/web`: `vitest run --config vitest.config.ts`             | **98 passed**, 10 files, exit 0  |
| root: `pnpm --silent test:repo`                                | **76 passed**, 9 files, exit 0   |
| root: `pnpm --silent lint`                                     | exit **0**                       |
| `apps/api` + `apps/web`: `tsc --noEmit`                        | exit **0** both                  |
| `apps/api`: migration `status`                                 | 10 applied, 0 pending            |

The Phase 6 cases themselves: 18 validator + 6 deployment (unit), 28 marketplace (integration) = **52
executable cases covering the 32 required IDs**; the mapping is in `test-results.md`.

One real defect was found by the regression run and fixed rather than worked around: a startup check made
the whole API refuse to boot when the object-storage ceiling was configured below the package limit. It is
now a derived effective limit. Details in `test-results.md`.

## 10. Acceptance gates

| Gate                   | Status                         | Evidence                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A — Preflight          | **PASS**                       | `docs/phase-6/preflight.md`: commit, tree, pinned version, measured registry, storage facts, permission/audit reuse, baselines, conflicts, plan                                                                                                      |
| B — Package contract   | **PASS**                       | `template-package-format.md`; manifest schema v1 in `@saas/contracts`; AP 0.95.0 workflow format documented as **unverified** because no fixture exists                                                                                              |
| C — Admin lifecycle    | **PASS**                       | §3; `TPL-01/03/04/10/11/12/24/25/26`                                                                                                                                                                                                                 |
| D — Customer catalogue | **PASS**                       | §4; `TPL-13…TPL-18`, `TPL-22`                                                                                                                                                                                                                        |
| E — Storage            | **PASS**                       | §6; `TPL-04/05/23/25`                                                                                                                                                                                                                                |
| F — Authorization/RLS  | **PASS**                       | §7; `TPL-02/12/14/19/20/21`                                                                                                                                                                                                                          |
| G — Audit              | **PASS**                       | §8; `TPL-24`                                                                                                                                                                                                                                         |
| H — Deployment truth   | **PASS (refusal correctness)** | Preflight derives `ready:false` from the live registry and names `LICENCE`, `PROJECT_PROVISIONING`, `WORKFLOW_IMPORT`, `ACTIVATION_INGRESS`; `TPL-27/28/29/30` plus the integration parity test. **Actual deployment capability: BLOCKED** — see §11 |
| I — Tests              | **PASS**                       | §9                                                                                                                                                                                                                                                   |
| J — Docs and handoff   | **PASS**                       | Six Phase 6 documents, env reference, `.env.example`; runbook steps below                                                                                                                                                                            |

Gate H is a _refusal_ gate: it passes because the system refuses and explains. Deployment itself is not
passed and is not claimed.

## 11. Phase 5 dependency status (measured, not inferred)

| Capability                                                          | State in this deployment                                  | Consequence                                |
| ------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------ |
| `project_provisioning`                                              | `LICENSE_GATED`                                           | `LICENCE` + `PROJECT_PROVISIONING` blocked |
| `flow_authoring` / workflow import                                  | `NOT_IMPLEMENTED` (and `LICENSE_GATED` without a licence) | `WORKFLOW_IMPORT` blocked                  |
| `activation` (and webhook/scheduled triggers, production execution) | `INFRA_BLOCKED` (Phase 3 ingress gate)                    | `ACTIVATION_INGRESS` blocked               |
| Token exchange, embedded iframe                                     | blocked as reported by Phase 5                            | unchanged by this phase                    |

No vendor endpoint was called, no Activepieces project was created, no row was written to the vendor
database, and no `402 FEATURE_DISABLED` was worked around.

## 12. Remaining owner actions and external blockers

1. **Activepieces licence** — supply a licence permitting commercial SaaS embedding (Phase 5 blocker 1).
2. **Written commercial-embedding permission** and the provider/plan that includes projects
   (Phase 5 blocker 2).
3. **Phase 3 Gate E** (public ingress/DNS/TLS acceptance) before activation can be enabled.
4. **A verified 0.95.0 workflow export fixture** — the only way `workflow_format_status` becomes
   `verified`; until then packages remain `compatibility_unverified` by design.
5. Secret-manager binding for the embed-token signing key and an alert destination (Phase 5 carry-over).

Until 1–4 are supplied, `ready` stays `false` and no deployment code path exists to enable.

## 13. Documentation

- `docs/phase-6/preflight.md`
- `docs/phase-6/template-package-format.md`
- `docs/phase-6/template-lifecycle-and-api.md`
- `docs/phase-6/security-and-validation.md`
- `docs/phase-6/test-results.md`
- `docs/phase-6/phase-6-completion-report.md` (this file)
- `docs/development/environment-variables.md` (+ `.env.example`)

## 14. Operator runbook

1. `pnpm --silent --filter @saas/contracts build`, then `apps/api`: `migrate.ts up` (expects `0010`).
2. Sign in as a platform super-administrator **with MFA enrolled** (`@PlatformStaff()` requires `mfa`).
3. `/admin/templates` → create a draft → open it → upload the ZIP → read the validation findings.
4. Publish the validated version; check `/marketplace` shows it and the detail page explains the blocked
   deployment.
5. `GET /api/v1/templates/deployment-preflight` for the environment-wide capability answer.

## 15. Operational notes and limitations

- Uploads are validated in memory (5 MiB default); a temp-directory pipeline was rejected as more failure
  modes for no gain at this size.
- The rate limiter's sensitive bucket is shared with auth flows; the integration suite raises its ceiling
  in its own harness rather than exercising the limiter (`AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS=50` there).
- Migration `0010` is a data-mutating migration (site of the three permission grants) and is already
  applied; as always, it must not be edited after the fact — a correction belongs in `0011`.
- The catalogue is global, so the integration suite makes its slugs unique per run instead of deleting
  rows a real operator may have created.
