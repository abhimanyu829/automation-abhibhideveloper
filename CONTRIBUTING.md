# Contributing

This repository is a single, self-contained SaaS monorepo (pnpm workspaces). Read [`docs/security/phase-1-security-baseline.md`](docs/security/phase-1-security-baseline.md) before changing anything that touches configuration, logging, storage, or CI.

## Prerequisites

- Node.js `24.22.0` (pinned in `.node-version` and `.nvmrc`; `engines` requires `>=24.22.0 <25.0.0`)
- pnpm `11.7.0` (`packageManager` in `package.json`; `>=11.7.0 <12.0.0`)
- A working Docker engine with Compose v2 for the local stack and the container-related tests
- `git`

`engine-strict=true` is set in `.npmrc`, so the wrong Node or pnpm version fails the install instead of producing a subtly broken tree.

## Local setup

Run these from the repository root, in order:

```bash
pnpm install --frozen-lockfile
pnpm setup:env
pnpm infra:up
pnpm db:migrate
pnpm dev:api
pnpm dev:web
```

- `pnpm setup:env` copies `.env.example` to `.env` and `apps/web/.env.example` to `apps/web/.env.local`. It never overwrites an existing file, so local overrides survive.
- `pnpm infra:up` checks for port collisions, then starts PostgreSQL, Redis, and the private S3-compatible service and waits for their health checks. Published ports are bound to `127.0.0.1` only.
- `pnpm db:migrate` applies pending migrations as `saas_migrator`; the API itself connects as `saas_app` and cannot run DDL.
- `pnpm dev:api` serves the API on `http://127.0.0.1:3001` with the global prefix `/api/v1`; `pnpm dev:web` serves the app on `http://127.0.0.1:3000`.
- `pnpm infra:down` stops the stack and keeps data. `pnpm infra:reset -- --yes` permanently deletes the volumes; it refuses to run without the explicit flag.

## Quality gates before a pull request

Every one of these must pass locally; CI runs the same commands and nothing is allowed to fail softly (`ci.yml` contains no `continue-on-error`).

| Command                 | What it proves                                                    | Needs running infra |
| ----------------------- | ----------------------------------------------------------------- | ------------------- |
| `pnpm format:check`     | Prettier formatting of TS, JSON, Markdown, YAML, and CSS          | No                  |
| `pnpm lint`             | ESLint over the whole workspace                                   | No                  |
| `pnpm typecheck`        | `tsc --noEmit` for `@saas/api` and `@saas/web`                    | No                  |
| `pnpm test`             | API unit tests plus web tests                                     | No                  |
| `pnpm test:repo`        | Repository checks: manifests, lockfile, Compose, ignore files, CI | No                  |
| `pnpm test:integration` | API behaviour against the real database, Redis, and bucket        | Yes                 |
| `pnpm test:runtime`     | Runtime, recovery, and container checks (`tests/runtime/`)        | Yes                 |
| `pnpm build`            | Contracts, API, and web production builds                         | No                  |

`pnpm check` runs formatting, lint, typecheck, unit tests, and repository checks in one shot. `pnpm verify` runs the build, integration, and runtime suites. The runtime suite builds both container images and exercises the live Compose stack, so it needs a working Docker engine and takes several minutes.

## Branches and commits

- Branch from `main`; keep a change on one branch and one theme.
- Use `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`, or `sec:` followed by a short imperative summary, for example `feat: add readiness subset filter`.
- Keep commits reviewable. Do not mix a dependency bump with a behavioural change.
- Do not commit generated output (`dist/`, `.next/`, `*.tsbuildinfo`) or local artifacts (`artifacts/`, logs, dumps); both are ignored.
- Never commit a populated `.env`, `apps/web/.env.local`, a key, or a certificate. Local values come from `.env.example` only.

## Review rules for infrastructure and secrets

- **Explicit review required.** Changes to `compose.yaml`, `infra/**`, `.github/workflows/**`, `.gitleaks.toml`, `.dockerignore`, `.gitignore`, `.npmrc`, `eslint.config.mjs`, `.prettierrc.json`, or any file that reads or validates configuration (`.env.example`, `apps/api/src/config/**`) need a reviewer who explicitly signs off on the security implication. These files are the controls, not the plumbing.
- **Never add a real credential to `.gitleaks.toml`.** Its allowlist holds disposable local values only; a real secret must be rotated instead.
- **Never weaken a scan to get green.** Do not add `continue-on-error`, do not lower a Trivy severity, and do not add `|| true` to a script.
- **No secret may ever reach a `NEXT_PUBLIC_*` variable.** Everything with that prefix is compiled into the browser bundle.

## Coding conventions

Configured, not aspirational — `eslint.config.mjs` and `.prettierrc.json` enforce these:

- ESLint for TS/TSX: `@typescript-eslint/no-explicit-any`, `no-non-null-assertion`, `consistent-type-imports` (inline type imports), `no-unused-vars` (leading `_` exempts an unused binding), plus `eqeqeq`, `no-var`, `prefer-const`, and `no-console`. Console output is allowed only in `infra/scripts/**`, the migration CLI, and tests, where a logger does not exist.
- Prettier: single quotes, semicolons, trailing commas everywhere, print width 100, two-space indent, LF line endings, and `proseWrap: preserve` for Markdown. `.editorconfig` mirrors the indent and line-ending rules.

TypeScript strictness, DI tokens, error handling, logging, and the recipes for adding an endpoint or module are documented in [`docs/development/coding-standards.md`](docs/development/coding-standards.md).

## Where tests live

| Location                    | Kind                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------- |
| `apps/api/test/unit`        | Pure unit tests, no containers or network                                                    |
| `apps/api/test/integration` | Real application against real PostgreSQL, Redis, and storage                                 |
| `apps/web/test`             | Web config, API client, components, and pages                                                |
| `tests/repo`                | Repository-level checks on committed files: manifests, Compose, ignore files, CI, docs       |
| `tests/runtime`             | Live-stack and container checks: `infrastructure`, `images`, and `recovery` (backup/restore) |

**Mocks may appear only inside tests.** No mock, fake, stub, or stand-in for a dependency may exist in `apps/**/src` or `packages/**/src`, and any fake used in a test must be named and labelled as one in the file itself. Real in-process implementations are fine (`InMemoryMetricSink` in `apps/api/src/observability/metrics.ts` is the metrics sink, not a test double). Integration tests are expected to use the real services from `compose.yaml`, because a test double would not exercise real access-control behaviour.

## Architectural decisions

Material decisions — schema ownership and migration strategy, configuration and validation, dependency injection style, logging and redaction, deployment provider and environments, tenancy and isolation depth, authentication and session design — require an ADR under `docs/adr/`. ADR-0001 to ADR-0006 already exist and are checked by `tests/repo/docs.test.ts` for the required sections (`Context and problem`, `Decision`, `Alternatives considered`, `Consequences`, `Status`). Use the next free four-digit number and match that structure. ADR-0004 is still status **pending owner decision**: the provider, registry, domain, TLS termination, and secret store are the owner's to choose.

## Activepieces is a separate system

This repository is the SaaS control plane; Activepieces is an external product that arrives in Phase 5+ as an integration over its public API.

- Do not add Activepieces source, a package, or a submodule. `tests/repo/repository.test.ts` fails the build on an `activepieces` directory, an `@activepieces` dependency, or a `.gitmodules` file.
- Do not share its infrastructure. Its database, Redis instance, queues, and credentials belong to that system; this platform's Redis key namespace is `saas:` and must never overlap with Activepieces keys.

## Reporting a security issue

Never open a public issue for a vulnerability. Follow [`SECURITY.md`](SECURITY.md).
