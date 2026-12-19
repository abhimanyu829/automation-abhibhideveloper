# Phase 6 preflight — template marketplace

Required by §2 of the Phase 6 brief. Written before any implementation, from the repository and the
runtime state of this checkout. Nothing here is inferred from a route existing.

Session date: the working tree was clean at `e176ead` (Phase 5 close-out) when this audit began.

## 1. Current commit and working-tree status

| Item         | Value                                                                             |
| ------------ | --------------------------------------------------------------------------------- |
| HEAD         | `e176ead docs(phase-5): correct the gate table and record the final verification` |
| Working tree | clean (`git status --short` empty)                                                |
| Branch       | `main`, no remote configured (so remote CI stays BLOCKED, as Phase 1 recorded)    |
| Node / pnpm  | v24.22.0 / 11.7.0                                                                 |

## 2. Activepieces version observed

Pinned and unchanged: **`0.95.0`**, image `ghcr.io/activepieces/activepieces:0.95.0`, digest
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`. The pin lives in
`apps/api/src/integrations/activepieces/activepieces.config.ts` (`PINNED_ACTIVEPIECES_VERSION`). Phase 6
does not upgrade, restart, or reconfigure the vendor instance.

## 3. Actual capability-registry values (measured, not inferred)

Measured by evaluating the shipped registry against this deployment's configuration — no
`ACTIVEPIECES_*` variable is set in any local env file, so the defaults apply:

```
parseActivepiecesEnvironment → issues: []
embedEnabled=false projectApiEnabled=false workflowActivationEnabled=false publicEmbedUrl=null
```

| Capability                                                                     | Actual state (no licence)            | State if a licence were supplied    |
| ------------------------------------------------------------------------------ | ------------------------------------ | ----------------------------------- |
| `instance_health`                                                              | `AVAILABLE`                          | `AVAILABLE`                         |
| `instance_flags`                                                               | `AVAILABLE`                          | `AVAILABLE`                         |
| `project_provisioning`                                                         | `LICENSE_GATED` (`licence_required`) | **`NOT_IMPLEMENTED`**               |
| `flow_authoring`                                                               | `LICENSE_GATED` (`licence_required`) | **`NOT_IMPLEMENTED`**               |
| `flows_list`                                                                   | `LICENSE_GATED` (`licence_required`) | `NOT_CONFIGURED` (`not_configured`) |
| `run_history`                                                                  | `LICENSE_GATED` (`licence_required`) | `NOT_IMPLEMENTED`                   |
| `connections`                                                                  | `LICENSE_GATED` (`licence_required`) | `NOT_IMPLEMENTED`                   |
| `embed_session` / `embedded_builder`                                           | `LICENSE_GATED` (`licence_required`) | `NOT_CONFIGURED`                    |
| `activation`, `webhook_triggers`, `scheduled_triggers`, `production_execution` | `INFRA_BLOCKED` (`infra_blocked`)    | `INFRA_BLOCKED` (`infra_blocked`)   |

**The decisive observation for Phase 6:** template deployment is blocked by _two independent_
causes, and buying a licence removes only the first. With a licence, `project_provisioning` and
`flow_authoring` remain `NOT_IMPLEMENTED` — the adapter has no provisioning or flow-creation
operation — and `activation` stays `INFRA_BLOCKED` on Phase 3 Gate E. Phase 6 therefore cannot make a
template deployable by any amount of code in this phase, and will not pretend otherwise.

## 4. Private object storage

`apps/api/src/storage/storage.service.ts` — provider-neutral S3 client over the configured private
bucket. Relevant properties, all already tested in Phase 1:

- bucket is private; every access is server-side;
- keys must live under a fixed namespace (`platform`), validated by `assertKeyInNamespace`;
- `putObject` refuses empty bodies and anything above `config.storage.maxObjectBytes`;
- `getSignedDownloadUrl` clamps TTL to `config.storage.signedUrlTtlSeconds`.

**Configured and reachable**: the storage probe passes in the local stack (`/health` reports
`storage: ok`), and the Phase 1 integration suite exercises put/get/delete/signed-URL against it.
No new storage provider, bucket, or public-read policy is introduced by Phase 6.

## 5. Existing authority, audit, and rate-limit surfaces to reuse

| Need                         | Existing implementation                                                                                        | Note                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Platform staff identity      | `platform_staff_memberships` + `authorization.resolvePlatformStaff`                                            | needs an `auth_level = 'mfa'` session (`ADR-015 §5`)                                  |
| Admin route guard            | `@PlatformStaff()` + `@RequirePermission(...)` in `authorization/decorators.ts`, enforced by `PermissionGuard` | **no controller uses `@PlatformStaff()` yet** — Phase 6 is the first consumer         |
| Permission catalogue         | `apps/api/src/authorization/permissions.ts` (code) and `migrations/0003_access_catalogue.sql` (runtime)        | new keys must be added in **both**, plus a migration that seeds them                  |
| Platform-scope SQL predicate | `app_is_platform_staff()` (migration 0005, `SECURITY DEFINER`)                                                 | lets a global table be staff-writable without granting SELECT on the membership table |
| Transaction scope            | `withTransaction(client, { userId, tenantId: null }, …)`                                                       | `tenantId: null` is the supported non-tenant scope — no fake tenant id is invented    |
| Audit                        | `AuditService.record(tx, event)` / `recordDetached(event)`, `actorType: 'platform_staff'`                      | free-text `action`, closed `outcome`, credential redaction already widened in Phase 5 |
| Rate limit                   | `RateLimitService.sensitiveBucket(operation, subject, ip)` + `consume()` + `rateLimited()`                     | same mechanism the embed-session route uses                                           |
| CSRF                         | `CsrfGuard` on mutations                                                                                       | reused unchanged                                                                      |
| Validation pipe              | `ZodValidationPipe(schema, 'body' \| 'query' \| 'param')`                                                      | contracts schemas are the single source                                               |

`TEMPLATE_PERMISSION_DENIED` from the brief is **deliberately not added** as an error code: a refusal
is already `FORBIDDEN` from the guard, and Phase 5 established the same rule when it refused to add
`WORKSPACE_ACCESS_DENIED`. Two codes for one refusal is how clients branch on the wrong one.

## 6. Test commands and baseline

| Suite             | Command                                                                                | Baseline             |
| ----------------- | -------------------------------------------------------------------------------------- | -------------------- |
| API unit          | `cd apps/api && pnpm --silent vitest run --config vitest.unit.config.ts`               | 439/439, 33 files    |
| API integration   | `cd apps/api && pnpm --silent vitest run --config vitest.integration.config.ts`        | 360/360, 34 files    |
| Web               | `cd apps/web && pnpm --silent vitest run --config vitest.config.ts`                    | 98/98                |
| Repository guards | `pnpm test:repo`                                                                       | 76/76                |
| Migrations        | `cd apps/api && node node_modules/tsx/dist/cli.mjs src/database/cli/migrate.ts status` | 9 applied, 0 pending |
| Typecheck / lint  | `pnpm --silent tsc --noEmit -p apps/api/tsconfig.json`, `pnpm lint`                    | exit 0               |

Development database: `postgres://127.0.0.1:55832/saas` (non-superuser runtime role `saas_app`).

## 7. Conflicts between the brief and this codebase

| Brief                                                                                    | Reality                                                                                                                       | Resolution                                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/workspaces/:workspaceId/activepieces/...` paths (§12 of the Phase 5 brief) | Phase 5 shipped flat `/tenants/:tenantId/workspaces/:id/activepieces/...`                                                     | not touched by Phase 6                                                                                                                                     |
| Admin paths `/api/v1/admin/templates`                                                    | no existing `admin/` route namespace, but `@PlatformStaff()` exists for exactly this                                          | Phase 6 introduces `admin/templates`; global prefix `/api/v1` is unchanged                                                                                 |
| "32 focused tests"                                                                       | the repository's suites are unit + integration + repo + web with stable IDs                                                   | Phase 6 uses the `TPL-01…TPL-32` ids exactly as the brief lists them                                                                                       |
| Workflow export format                                                                   | **no Activepieces 0.95.0 flow-export fixture exists in this repository**, and no licensed project is available to produce one | packages are validated structurally and recorded as `workflow_format_status = 'UNVERIFIED'`; deployment stays blocked. No import format is invented (§4.1) |
| Customer package download                                                                | deployment is impossible, so a downloaded zip is unusable                                                                     | not implemented; the storage key is never exposed to a customer response                                                                                   |
| Antivirus scanner                                                                        | none configured                                                                                                               | static validation only, and the docs say so in those words                                                                                                 |

## 8. Implementation plan (this phase, in order)

1. **Migration `0010_automation_templates.sql`** — `automation_templates` + `automation_template_versions`, indexes, constraints, `FORCE ROW LEVEL SECURITY`, and policies that let a customer read only published rows while staff write through `app_is_platform_staff()`. Versions get **no UPDATE or DELETE policy**, so immutability is enforced by the database rather than by a service guard. Also seeds the three new permissions and grants them to platform roles.
2. **Package contract** — versioned manifest schema, conservative limits, and a dependency-free strict ZIP reader (central directory only; nothing is ever extracted to disk or executed).
3. **Validator** — bounded structural validation with stable error codes, best-effort placeholder-vs-secret heuristic that never echoes a value.
4. **Admin lifecycle API** — draft, edit, upload version, submit, publish, unpublish, archive, version list. Every mutation audits and is rate limited.
5. **Customer API** — published-only list/search/category/detail/version, plus a deployment preflight that reads the live capability registry.
6. **Minimal UI** — admin list/detail (`/admin/templates`), customer marketplace list/detail (`/marketplace`).
7. **Tests** — the 32 focused cases, then the four regression suites and typecheck/lint.
8. **Docs and commit** — six Phase 6 documents, one ADR only if a real decision needs recording.

Deliberately out of scope, per §1.2: billing, AI, background jobs, a search engine, a scanner
service, per-tenant template copies, and any Activepieces write.
