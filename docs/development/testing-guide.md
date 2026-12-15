# Testing guide

Phase 1 uses five complementary suites. Every suite asserts behaviour that was executed, and no suite
counts a skipped test as a pass.

## Suites at a glance

| Suite                | Command                             | Requires                                       | What it proves                                                                                                                      |
| -------------------- | ----------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Unit (API)           | `pnpm --filter @saas/api test:unit` | nothing (pure functions)                       | configuration validation, request-id policy, log redaction, object-key safety, migration runner semantics, error envelopes, metrics |
| Unit/component (web) | `pnpm --filter @saas/web test`      | nothing (jsdom, injected `fetch`)              | API client behaviour, environment configuration, status mapping, component states, accessibility of the shell                       |
| API integration      | `pnpm test:integration`             | local stack + migrations                       | real HTTP behaviour against real PostgreSQL, Redis, and object storage                                                              |
| Repository checks    | `pnpm test:repo`                    | nothing (reads committed files)                | pinning, compose definition, CI gates, documentation completeness, secret hygiene, clean-clone bootstrap                            |
| Runtime checks       | `pnpm test:runtime`                 | local stack **and** a working container engine | service readiness, persistence, backup/restore proof, image build and non-root enforcement                                          |

`pnpm test:all` runs all five in order. `pnpm check` is the pre-push gate (format, lint, typecheck,
unit, repository checks) and takes roughly four minutes on a cold Windows machine, because the
repository suite does real work rather than only reading files: `P1-REP-001` performs a frozen install,
`P1-REP-006` runs the full `pnpm typecheck`, and `P1-DOC-003` copies the trackable file set into a
temporary directory, installs it, and runs the documented environment bootstrap there. `pnpm verify`
is the release gate (build, integration, runtime).

## Running everything locally

```powershell
pnpm install --frozen-lockfile
pnpm setup:env
pnpm infra:up
pnpm db:migrate

pnpm check            # format, lint, types, unit tests, repo checks
pnpm build            # contracts, API, web
pnpm test:integration # API against the live local stack
pnpm test:runtime     # infra, recovery, containers against the live local stack
```

CI runs exactly these commands (`.github/workflows/ci.yml`): the `quality` job runs
`format:check`, `lint`, `typecheck`, `test`, `test:repo`, and `build`; the `integration` job runs
`setup:env`, `infra:up`, `db:migrate`, `test:integration`, and `test:runtime`; the `containers` job
builds both images, asserts a non-root user, and scans them; the `security` job runs
`pnpm audit --audit-level=high`, gitleaks, and a Trivy filesystem scan.

## Test identifier convention

Test titles carry the acceptance identifier from the Phase 1 brief, for example:

```
it('P1-API-012 propagates a valid request id to the response header and the logs', …)
```

That makes a failing test traceable to a required behaviour without a separate traceability document.
Multiple tests may carry the same identifier when one requirement needs several assertions.

## Where each file lives

| Path                         | Contents                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/unit/`        | pure unit tests (`config.test.ts`, `request-id.test.ts`, `logging.test.ts`, `object-key.test.ts`, `migration-runner.test.ts`, `http-errors.test.ts`, `metrics.test.ts`) |
| `apps/api/test/integration/` | `health.test.ts`, `http-hardening.test.ts`, `database.test.ts`, `redis.test.ts`, `storage.test.ts`, `shutdown.test.ts`                                                  |
| `apps/api/test/helpers/`     | `test-app.ts` (builds the real application graph), `config-fixture.ts`, `log-capture.ts`                                                                                |
| `apps/web/test/`             | `api-client.test.ts`, `env.test.ts`, `platform-status.test.ts`, `platform-status-card.test.tsx`, `pages.test.tsx`                                                       |
| `tests/repo/`                | `repository.test.ts`, `compose.test.ts`, `configuration.test.ts`, `ci.test.ts`, `docs.test.ts`                                                                          |
| `tests/runtime/`             | `infrastructure.test.ts`, `recovery.test.ts`, `images.test.ts`                                                                                                          |

## How the integration suite builds the application

`apps/api/test/helpers/test-app.ts` calls the same `createApplication()` the production bootstrap uses,
with:

- the repository `.env` loaded as the base environment,
- optional per-test overrides (a broken dependency URL, a lowered size limit),
- a captured log destination so assertions can inspect redaction and correlation,
- no listening socket: supertest binds an ephemeral port, so tests never collide with a running dev
  server.

Because the real DI graph, the real clients, and the real validation run, a missing `@Inject()` token
or an unreachable dependency fails a test rather than surfacing in production (ADR-0006).

## Rules

- **Mocks only in tests, and labelled.** Unit tests inject a fake `fetch` or a fake log destination.
  Nothing in `apps/api/src` or `apps/web` contains a mocked client or a hard-coded success path.
- **No test may weaken an assertion to get green.** If behaviour is wrong, fix the behaviour or record
  an explicit blocker in the completion report.
- **Never report a skip as a pass.** Investigate every skip; the Phase 1 report lists skipped counts
  explicitly.
- **No production data.** Every suite uses disposable local containers or in-process fixtures.
- **Assertions on secrets.** The integration and repository suites fail if a credential value appears
  in a log line, a response body, a tracked file, or a documentation example.
- **Confirm a gate can go red.** A green check is only meaningful if the command fails when its subject
  is broken. Before trusting a gate, break it deliberately in a scratch file, run it, and delete the
  file: `pnpm typecheck` should exit non-zero on a type error, `pnpm lint` on a rule violation,
  `pnpm test` on a failing assertion, and `pnpm format:check` on an unformatted file. Phase 1 records
  exactly these four experiments with their observed output in the completion report.

## Reference: full Phase 1 evidence

The exact commands, totals, and results of the last full run are recorded in
`docs/phase-reports/phase-1-completion-report.md`, section 5.
