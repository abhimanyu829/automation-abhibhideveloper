# Repository structure

**Last updated:** 2026-01-05 (Phase 1)
**Scope of this document:** the real directory layout, the naming conventions that keep it navigable,
where the Activepieces boundary is enforced, and how to add a backend module or an API route.

## Workspaces

Four workspaces are declared by `pnpm-workspace.yaml` (`apps/*`, `packages/*`): `apps/api`
(`@saas/api`, NestJS modular monolith serving REST under `/api/v1`), `apps/web` (`@saas/web`, Next.js
App Router), `packages/contracts` (`@saas/contracts`, zod schemas shared by both apps), and
`packages/config` (no manifest — just `tsconfig.base.json`, the strict compiler baseline). Every
command runs from the repository root through `package.json`; runtimes are pinned by `engines`
(Node `>=24.22.0 <25.0.0`, pnpm `>=11.7.0 <12.0.0`), `.node-version`, and `.nvmrc`.

## Directory tree

Excluded: `node_modules/`, `dist/`, `.next/`, `.git/`, and other build output (`*.tsbuildinfo`).
Local-only, git-ignored paths a developer machine may hold: `.env`, `apps/web/.env.local`,
`artifacts/**`, `artifacts/backups/`.

```text
.
├── .github/workflows/        CI plus preregistered staging/production deploy pipelines
├── apps/
│   ├── api/                  @saas/api — NestJS 12.6.3, global prefix /api/v1
│   │   ├── migrations/       plain .sql migrations (0001_platform_metadata.sql)
│   │   ├── scripts/          diagnostic operator scripts (inventory-routes.ts, time-app-creation.ts)
│   │   ├── src/              application source (tree below)
│   │   ├── test/             unit/, integration/, and shared helpers/
│   │   ├── package.json, tsconfig.json, tsconfig.build.json
│   │   └── vitest.unit.config.ts, vitest.integration.config.ts
│   └── web/                  @saas/web — Next.js 16.5.1 App Router, React 19.3.1
│       ├── app/              layout, landing page, error/global-error/not-found boundaries
│       ├── components/       panel, status-badge, platform-status-card (the only client component)
│       ├── lib/              env.ts (browser config), api-client.ts, platform-status.ts
│       ├── test/             jsdom unit/component tests plus setup.ts
│       ├── next.config.ts    security headers and CSP where frame-src is 'none'
│       └── .env.example, package.json, postcss.config.mjs, tsconfig.json, vitest.config.ts
├── artifacts/                git-ignored local runtime output (logs, database backups)
├── docs/
│   ├── adr/                  decision records 0001–0006
│   ├── architecture/         phase-1-scope.md, environment-matrix.md, system-overview.md,
│   │   │                     data-boundaries.md, repository-structure.md, edge-and-network.md
│   │   └── diagrams/         system-boundary.md (Mermaid: boundary, request path, topology)
│   ├── development/          local-setup.md, coding-standards.md, testing-guide.md,
│   │                         environment-variables.md
│   ├── operations/           service-start-stop.md, health-and-logs.md, database-migrations.md,
│   │                         backup-and-restore.md, staging-deployment.md, rollback.md,
│   │                         secret-rotation.md, dependency-outage.md
│   ├── security/             phase-1-security-baseline.md
│   └── phase-reports/        phase-1-completion-report.md
├── infra/
│   ├── docker/               api.Dockerfile, web.Dockerfile, postgres/init/01-init-roles.sh
│   ├── scripts/              backup-db.mjs, backup-db-url.mjs, restore-db.mjs, check-ports.mjs,
│   │                         setup-env.mjs, reset-infra.mjs, lib/common.mjs
│   └── compose/, deploy/, terraform/            reserved; currently empty
├── packages/
│   ├── config/               tsconfig.base.json (strict baseline extended by both apps)
│   └── contracts/            @saas/contracts — src/index.ts holds every cross-boundary schema
├── tests/
│   ├── repo/                 repository, compose, configuration, CI, docs, security, backup-script
│   │                         and clean-clone checks, plus helpers.ts
│   ├── runtime/              infrastructure.test.ts, recovery.test.ts, images.test.ts
│   ├── vitest.repo.config.ts     selects tests/repo/**/*.test.ts
│   └── vitest.runtime.config.ts  selects tests/runtime/**/*.test.ts
├── compose.yaml              PostgreSQL 18.7, Redis 8.12.2, VersityGW v1.12.0 (loopback only)
├── package.json              single entry point for every workspace command
├── pnpm-workspace.yaml, pnpm-lock.yaml
├── eslint.config.mjs, .prettierrc.json, .prettierignore, .editorconfig
│                            `.editorconfig` and Prettier both require LF; `.gitattributes` forces
│                            `eol=lf` so a Windows checkout cannot produce CRLF files that fail
│                            `pnpm format:check`, and shell scripts stay LF for the containers
├── .node-version, .nvmrc, .npmrc, .gitleaks.toml, .dockerignore, .gitignore
├── .gitattributes           forces LF in the repository and in the working tree (see below)
└── .env.example              documented local variables; no real secret
```

```text
apps/api/src/
├── main.ts, bootstrap.ts, app.module.ts   entry point, middleware/DI wiring, root module
├── config/                                config.module.ts (APP_CONFIG), load-env.ts, parse-env.ts
├── common/                                logging/ (pino logger, request-context, redaction),
│                                          errors/, filters/, middleware/, pipes/,
│                                          probe.ts, dependency-error.ts
├── health/                                module, controller, service, readiness-query
├── database/                              module, service (pg pool), migrations/runner, cli/migrate
├── cache/                                 module, service (ioredis, bounded retry)
├── storage/                               module, service (S3 client), object-key
└── observability/                         module, metrics.ts, http-metrics.interceptor
```

## Where the never-add-Activepieces rule is enforced

The rule is stated in the root `package.json` description and in
[ADR-0001](../adr/0001-application-architecture.md). Enforcement is by repository checks
(`pnpm test:repo`, run in the CI `quality` job `Repository configuration checks`), not by a linter
rule:

| Check      | File                            | What it asserts                                                                                                                                                         |
| ---------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-REP-003 | `tests/repo/repository.test.ts` | no `activepieces` or `packages-activepieces` entry at the repository root; no `@activepieces` dependency in any `package.json` outside `node_modules`; no `.gitmodules` |
| P1-INF-002 | `tests/repo/compose.test.ts`    | the Compose stack contains exactly `postgres`, `redis`, `object-storage` — no service whose name contains `activepieces` (and none containing `kafka`)                  |
| P1-RED-006 | `tests/repo/compose.test.ts`    | no environment key on the Redis service mentions Activepieces; persistence stays off and `maxmemory-policy` stays `noeviction`                                          |

Supporting signals: the `REDIS_KEY_PREFIX` comment in `.env.example` forbids sharing an instance or
namespace with Activepieces, and `apps/web/next.config.ts` ships `frame-src 'none'` in its CSP, with the
embedded builder documented as a deliberate future allowlist change rather than a wildcard.

## Naming conventions

| Kind                            | Convention                                                                        | Examples                                                                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Files and directories           | kebab-case, always                                                                | `object-key.ts`, `platform-status-card.tsx`                                                                                       |
| NestJS files                    | kebab-case plus a role suffix                                                     | `health.module.ts`, `health.controller.ts`, `all-exceptions.filter.ts`, `request-id.middleware.ts`, `http-metrics.interceptor.ts` |
| API tests                       | `*.test.ts` in `apps/api/test/unit` or `apps/api/test/integration`                | `config.test.ts`, `health.test.ts`                                                                                                |
| Web tests                       | `*.test.ts` / `*.test.tsx` in `apps/web/test`                                     | `platform-status-card.test.tsx`, `pages.test.tsx`                                                                                 |
| Repository checks               | `*.test.ts` in `tests/repo`                                                       | `compose.test.ts`, `repository.test.ts`                                                                                           |
| Runtime checks                  | `*.test.ts` in `tests/runtime`, selected by `tests/vitest.runtime.config.ts`      | `infrastructure.test.ts`, `recovery.test.ts`, `images.test.ts`                                                                    |
| Migrations                      | `<version>_<snake_case_name>.sql`, ascending numeric order                        | `0001_platform_metadata.sql`                                                                                                      |
| Shell and Node operator scripts | `NN-name.sh` (Postgres init, run once per volume) and `.mjs` (in `infra/scripts`) | `01-init-roles.sh`, `backup-db.mjs`                                                                                               |
| Package names                   | `@saas/<app-or-package>`                                                          | `@saas/api`, `@saas/contracts`                                                                                                    |
| Environment variables           | SCREAMING_SNAKE_CASE, validated in `apps/api/src/config/parse-env.ts`             | `DATABASE_URL`, `STORAGE_SIGNED_URL_TTL_SECONDS`                                                                                  |
| Database identifiers            | snake_case                                                                        | `schema_migrations.execution_ms`                                                                                                  |
| Infrastructure names            | `saas-*` containers, `saas-platform-*` volumes, project `saas-platform`           | `saas-postgres`, `saas-platform-object-data`                                                                                      |
| Test identifiers                | `P1-<AREA>-<NNN>` in the test name                                                | `P1-REP-003`, `P1-INF-005`                                                                                                        |

Lint rules that shape new code (`eslint.config.mjs`): `no-console` is an error except in
`infra/scripts/**`, `apps/api/src/database/cli/**`, and `apps/api/test/**`;
`@typescript-eslint/no-explicit-any`, `consistent-type-imports`, `no-non-null-assertion`, `eqeqeq`,
`prefer-const`, and `no-var` are errors.

## Adding a backend module

1. **Contract first.** Add the zod schema and its inferred types to `packages/contracts/src/index.ts`,
   keeping the rules at the top of that file (no secrets, no hosts, no business logic).
2. **Create the module folder** `apps/api/src/<module>/` with `<module>.module.ts`,
   `<module>.service.ts`, and (if it serves HTTP) `<module>.controller.ts`. Both apps consume contracts
   from `dist`; the root `dev:api`, `lint`, `typecheck`, `test`, and `db:migrate` scripts run
   `pnpm build:contracts` for you.
3. **Inject dependencies explicitly.** Use `@Inject(APP_CONFIG)`, `@Inject(ROOT_LOGGER)`, and
   `@Inject(SomeService)` tokens rather than relying on emitted `design:paramtypes` metadata
   ([ADR-0006](../adr/0006-explicit-dependency-injection-tokens.md)). Never read `process.env` inside a
   module: configuration is parsed once in `createApplication()` and passed as an immutable value.
   Implement `OnModuleDestroy` for any client you open, so `app.close()` drains it.
4. **Register it.** Add the module to the `imports` array in `AppModule.register()`
   (`apps/api/src/app.module.ts`), as a sibling of `HealthModule`. Routes are automatically served
   under `/api/v1` because the prefix is set once in `apps/api/src/bootstrap.ts`.
5. **If it persists data,** add a new migration in `apps/api/migrations/` (never edit an applied one)
   and apply it with `pnpm db:migrate`, which uses `MIGRATION_DATABASE_URL` (`saas_migrator`). New
   tables reach the runtime role through the default privileges in `01-init-roles.sh`, so no manual
   grant is needed; data placement rules are in [data boundaries](data-boundaries.md).
6. **Test it.** Pure logic goes in `apps/api/test/unit/`; anything needing the real stack goes in
   `apps/api/test/integration/` and starts the real application through `startTestApplication()`
   (`apps/api/test/helpers/test-app.ts`), which builds the full DI graph and drives it with supertest
   without binding a port. Use `assertNoSecretsInText()` from the same helper to prove no local
   credential reaches a response or a log line.
7. **Verify with existing commands:** `pnpm --filter @saas/api test:unit`, `pnpm test:integration`
   (needs `pnpm infra:up` and `pnpm db:migrate` first), then `pnpm check`.

## Adding an API route

1. Put the handler on the module's controller with `@Controller('<segment>')` and an HTTP decorator;
   the final path is `/api/v1/<segment>/<route>`.
2. Parse inbound values either with the hand-rolled style used by
   `apps/api/src/health/readiness-query.ts` (precise, stable messages) or with `ZodValidationPipe`
   from `apps/api/src/common/pipes/zod-validation.pipe.ts` — the pipe exists and is unit-testable,
   though no controller uses it yet because Phase 1 exposes no request body. Validate the outgoing
   payload against its contract schema before returning, exactly as `HealthService` does, so an
   accidental shape change fails loudly instead of reaching the browser.
3. Throw (`HttpException`, `NotFoundException`, `ValidationFailedError`) instead of hand-writing error
   responses: `AllExceptionsFilter` produces the single
   `{ error: { code, message, requestId, details? } }` envelope and logs the redacted detail.
4. Document the route with `@ApiTags`/`@ApiOperation` so it appears under `/api/v1/docs` when
   `ENABLE_API_DOCS` is enabled.
5. Add an integration test in `apps/api/test/integration/` asserting status codes and the response
   shape, and add a matching method to `apps/web/lib/api-client.ts` if the browser consumes it — that
   client returns `{ ok: true, data } | { ok: false, error }` and never throws.
6. Respect the baseline that already applies to every route: no credential or host in a response, the
   `x-request-id` header echoed and logged, CORS origins from `WEB_ALLOWED_ORIGINS`, and no
   authentication yet (it arrives with the identity phase).

## Where checks run

| Command                                                            | Scope                                                                                | Needs running infrastructure                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `pnpm format:check` / `pnpm format`, `pnpm lint`, `pnpm typecheck` | Prettier, ESLint (`eslint.config.mjs`), both apps plus contracts                     | no                                                                        |
| `pnpm test`                                                        | API unit tests and web tests                                                         | no                                                                        |
| `pnpm test:repo`                                                   | `tests/repo/**/*.test.ts` — files, scripts, Compose definition, workflows            | no (invokes `docker compose config` and `pnpm install --frozen-lockfile`) |
| `pnpm test:integration`                                            | `apps/api/test/integration/**/*.test.ts` against real PostgreSQL, Redis, and storage | yes                                                                       |
| `pnpm test:runtime`                                                | `tests/runtime/**/*.test.ts` — infrastructure, recovery, images (22 cases)           | yes                                                                       |
| `pnpm test:all`                                                    | unit, repo, integration, runtime                                                     | yes                                                                       |
| `pnpm check`                                                       | `format:check`, `lint`, `typecheck`, `test`, `test:repo`                             | no                                                                        |
| `pnpm build` / `pnpm verify`                                       | contracts, API, web builds; `verify` adds integration and runtime suites             | depends                                                                   |

CI maps these onto four jobs in `.github/workflows/ci.yml`: `quality` (format, lint, typecheck, tests,
repo checks, builds), `integration` (real services plus migrations and both suites), `containers`
(non-root assertion, no `.env` in the image, Trivy scans), and `security`
(`pnpm audit --audit-level=high`, gitleaks with `.gitleaks.toml`, Trivy filesystem misconfig/secret
scan). Nothing uses `continue-on-error`.

## Known gaps in the current tree

Reserved directories with no files yet: `infra/compose`, `infra/deploy`, and `infra/terraform` — they
exist so a provider decision (ADR-0004) lands in a predictable place, and they are deliberately empty
rather than filled with speculative IaC. `packages/config` holds `tsconfig.base.json` plus a minimal
`package.json` (no sources, no dependencies) so the workspace and the container build contexts are
consistent; its `typecheck` script is a no-op by design.

The tree has no git history: the repository is initialized but nothing is committed, so a
history-based secret scan in CI has nothing to scan yet.

`pnpm test:repo` is not a fast suite: it runs a real frozen install, a real `pnpm typecheck`, and a
clean-clone bootstrap in a temporary directory, so it takes roughly two to three minutes.

## Related documents

- [System overview](system-overview.md)
- [Data boundaries](data-boundaries.md)
- [ADR-0001 — application architecture](../adr/0001-application-architecture.md)
- [ADR-0005 — configuration validation and migrations](../adr/0005-configuration-validation-and-migrations.md)
- [Environment variables](../development/environment-variables.md)
