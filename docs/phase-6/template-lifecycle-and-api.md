# Template lifecycle and API

All routes are under `/api/v1`. Errors use the platform envelope
`{ error: { code, message, reason?, details?, requestId } }`, and every response body is parsed against
its `@saas/contracts` schema before it leaves the server.

## Permissions

| Operation                                               | Permission                        | Also requires                             |
| ------------------------------------------------------- | --------------------------------- | ----------------------------------------- |
| Read the admin catalogue, versions                      | `platform.templates.read`         | platform staff membership + `mfa` session |
| Create/patch drafts, upload versions, submit for review | `platform.templates.draft.manage` | same                                      |
| Publish, unpublish, archive                             | `platform.templates.publish`      | same                                      |
| Read the marketplace                                    | authenticated session (any user)  | —                                         |
| Deployment preflight                                    | authenticated session (any user)  | —                                         |

Grants seeded by migration `0010_automation_templates.sql`:

| Role                        | Grants                      |
| --------------------------- | --------------------------- |
| `platform_super_admin`      | read, draft.manage, publish |
| `platform_support_readonly` | read                        |
| `platform_operations`       | read                        |

`@PlatformStaff()` is the first consumer of that decorator; it requires an active platform staff
membership **and** `auth.authLevel === 'mfa'` (ADR-015 §5). A session that stopped at the second-factor
challenge answers `403 MFA_REQUIRED`, verified in `TPL-02`.

## Lifecycle

```
        create                upload (1..n)              publish
  ─────────────►  draft  ──────────────────►  draft  ──────────►  published
                   │  submit                    │                    │
                   ▼                            ▼                    │ unpublish
                in_review ──────────────────────┘                    ▼
                   │                                              in_review
                   │ archive (any live status)                        │
                   ▼                                                  ▼
                archived  ◄──────────────────────────────────────  archived
```

- `draft` → `in_review` (`POST /submit`) is idempotent.
- `published` requires an eligible version (`validation_status ∈ {valid, compatibility_unverified}` —
  i.e. no errors) and moves `published_version_id` and `status` in one statement.
- `unpublish` returns the template to `in_review` and keeps `published_version_id`, so what was
  published is still recorded.
- `archive` is terminal. Publishing or uploading to an archived template answers `409
INVALID_STATUS_TRANSITION`.
- Metadata (`PATCH`) is editable only in `draft` and `in_review`; changing a published listing's
  metadata would silently alter what customers already see.

## Admin endpoints

| Method  | Path                                     | Body                                      | Returns                             |
| ------- | ---------------------------------------- | ----------------------------------------- | ----------------------------------- |
| `POST`  | `/admin/templates`                       | `createTemplateRequest`                   | `201 adminTemplateDetail`           |
| `GET`   | `/admin/templates`                       | — (`status`, `query`, `page`, `pageSize`) | `adminTemplateListResponse`         |
| `GET`   | `/admin/templates/:templateId`           | —                                         | `adminTemplateDetail`               |
| `PATCH` | `/admin/templates/:templateId`           | `updateTemplateRequest`                   | `adminTemplateDetail`               |
| `GET`   | `/admin/templates/:templateId/versions`  | —                                         | `adminTemplateVersionListResponse`  |
| `POST`  | `/admin/templates/:templateId/versions`  | raw ZIP body (`application/zip`)          | `201 templatePackageUploadResponse` |
| `POST`  | `/admin/templates/:templateId/submit`    | —                                         | `adminTemplateDetail`               |
| `POST`  | `/admin/templates/:templateId/publish`   | `{ versionId }`                           | `adminTemplateDetail`               |
| `POST`  | `/admin/templates/:templateId/unpublish` | —                                         | `adminTemplateDetail`               |
| `POST`  | `/admin/templates/:templateId/archive`   | —                                         | `adminTemplateDetail`               |

The upload route is the only non-JSON body in the API. `bootstrap.ts` mounts
`express.raw({ type: ['application/zip', 'application/octet-stream'], limit: config.templates.maxPackageBytes })`
for exactly that path, **before** the JSON parser, so an oversized package is refused by the parser
(`413`, `TEMPLATE_PACKAGE_TOO_LARGE`) instead of being buffered.

Rate limits (existing limiter, sensitive bucket): `template-package-upload` and `template-publish`,
keyed by the acting staff member and the client IP, on top of the per-operation limits.

## Customer endpoints

| Method | Path                                    | Returns                                             |
| ------ | --------------------------------------- | --------------------------------------------------- |
| `GET`  | `/templates`                            | `marketplaceTemplateListResponse` — published only  |
| `GET`  | `/templates/deployment-preflight`       | `templateDeploymentPreflightResponse`               |
| `GET`  | `/templates/:slug`                      | `marketplaceTemplateDetail` (includes `deployment`) |
| `GET`  | `/templates/:slug/versions/:version`    | `marketplaceTemplateVersion`                        |
| `POST` | `/templates/:slug/deployment-preflight` | `templateDeploymentPreflightResponse`               |

`GET /templates` supports `query` (name, summary, tags — `ILIKE` with escaped wildcards), `category`,
`tag`, `sort` (`newest` | `name`), `page`, `pageSize` (≤50). `total` is the filtered count, not the page
length.

`AuthGuard` only — no tenant or workspace guard, because the catalogue is a global platform resource and
a tenant guard would imply a tenancy that does not exist.

**There is no download route.** Package objects are private, and serving bytes to a customer would be the
one place a storage key could leak. The honest customer artefact is the deployment preflight.

## Error codes (this phase)

| Code                              | Status                      | When                                                                                                                                                                     |
| --------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TEMPLATE_NOT_FOUND`              | 404                         | Unknown slug (customer), or staff read of an unknown id. Customer lookups also answer this for drafts and archived templates, so the refusal is not an existence oracle. |
| `TEMPLATE_NOT_PUBLISHED`          | 404                         | A staff-visible template has no published version (version read during `in_review`).                                                                                     |
| `TEMPLATE_VERSION_NOT_FOUND`      | 404                         | Unknown or not-currently-published version.                                                                                                                              |
| `TEMPLATE_PACKAGE_INVALID`        | 400                         | Validator found errors. `details.findings[]` carries `{ code, severity, path, message }`.                                                                                |
| `TEMPLATE_PACKAGE_TOO_LARGE`      | 413                         | Body or an entry exceeds the configured limit.                                                                                                                           |
| `TEMPLATE_VERSION_IMMUTABLE`      | 409                         | Re-uploading an existing `(template, version)` pair.                                                                                                                     |
| `TEMPLATE_DEPLOYMENT_UNAVAILABLE` | 200 (in the preflight body) | The capability registry reports a blocked link.                                                                                                                          |
| `INVALID_STATUS_TRANSITION`       | 409                         | Publish/upload/patch in a status that forbids it.                                                                                                                        |
| `CONFLICT` (`reason: slug_taken`) | 409                         | Duplicate slug.                                                                                                                                                          |

`TEMPLATE_PERMISSION_DENIED` was deliberately **not** introduced: denials stay `FORBIDDEN` /
`MFA_REQUIRED`, which is what every other guarded route answers, and a template-specific denial code
would be a second vocabulary for the same decision.

## Deployment preflight

`TemplateDeploymentService.evaluate(capabilities)` maps the Phase 5 registry to four customer-visible
blockers:

| Blocker                | Source capability      | Condition                |
| ---------------------- | ---------------------- | ------------------------ |
| `LICENCE`              | `project_provisioning` | state is `LICENSE_GATED` |
| `PROJECT_PROVISIONING` | `project_provisioning` | state ≠ `AVAILABLE`      |
| `WORKFLOW_IMPORT`      | `flow_authoring`       | state ≠ `AVAILABLE`      |
| `ACTIVATION_INGRESS`   | `activation`           | state ≠ `AVAILABLE`      |

`ready` is true only when none are blocked; an entry missing from the registry counts as blocked (a
registry that cannot answer is not a yes). **In this build all four are blocked**, so the answer is
always `ready: false` with `TEMPLATE_DEPLOYMENT_UNAVAILABLE` — see `phase-6-completion-report.md` for the
measured states.

No capability, credential, or attempt is made to change that: no vendor call, no job queue, no
deployment record, no `queued`/`deployed` status anywhere in the schema.
