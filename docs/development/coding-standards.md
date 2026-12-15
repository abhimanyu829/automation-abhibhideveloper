# Coding standards

These are the conventions this repository actually configures and enforces. When a rule lives in a config file, this page names the file; when the codebase has not adopted a mechanism yet, this page says so instead of describing the intention.

## TypeScript strictness

`packages/config/tsconfig.base.json` is the only base config; `apps/api/tsconfig.json` and `apps/web/tsconfig.json` extend it.

| Setting                                 | Value   | Consequence                                                                       |
| --------------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `strict`                                | `true`  | `strictNullChecks`, `noImplicitAny`, and the rest of the family are on            |
| `noUncheckedIndexedAccess`              | `true`  | Indexing an array or record yields `T \| undefined`; handle it                    |
| `noImplicitOverride`                    | `true`  | An overriding member must be marked `override`                                    |
| `noFallthroughCasesInSwitch`            | `true`  | Every `case` must `break`, `return`, or fall through explicitly                   |
| `noUnusedLocals` / `noUnusedParameters` | `true`  | Dead locals and parameters fail the build (ESLint allows a leading `_` exemption) |
| `useUnknownInCatchVariables`            | `true`  | `catch (error)` is `unknown`; narrow it before use                                |
| `noPropertyAccessFromIndexSignature`    | `false` | Dot access on index signatures is allowed                                         |

Per app: the API targets `ES2023` with `commonjs` and `node` resolution, `experimentalDecorators` and `emitDecoratorMetadata` on, and `strictPropertyInitialization` off for injected fields. The web app targets `ES2022` with `dom` libs, `module: esnext`, `bundler` resolution, `jsx: preserve`, `isolatedModules`, and the `@/*` path alias.

Do not relax these settings for a single feature. If a rule genuinely blocks work, change the base config in its own reviewed change and say why.

## Dependency injection uses explicit `@Inject()` tokens

Every injected constructor parameter is written as `@Inject(TOKEN) private readonly name: Type`. `APP_CONFIG`, `ROOT_LOGGER`, `METRIC_SINK`, and concrete services are all injected this way — see `health.service.ts`, `storage.service.ts`, `database.service.ts`, and `cache.service.ts`.

Why: `pnpm dev:api` runs `tsx watch src/main.ts`, and the migration CLI runs through `tsx`. `tsx` is esbuild-based and does not emit `design:paramtypes` decorator metadata, so a constructor that relies on metadata alone resolves to `undefined` in development while working in the `tsc` build. Explicit tokens behave identically in both, survive minification, and make the DI graph readable without running the application.

Registering a module means naming its providers explicitly. `LoggingModule.forRoot` and `PlatformConfigModule.forRoot` provide `ROOT_LOGGER` and `APP_CONFIG` by value; a new module must export the tokens it wants its consumers to inject.

> The decision is recorded in [`docs/adr/0006-explicit-dependency-injection-tokens.md`](../adr/0006-explicit-dependency-injection-tokens.md): `tsx`/esbuild does not emit `design:paramtypes`, so metadata-based injection resolved to `undefined` in development while the `tsc` build worked. `emitDecoratorMetadata` stays enabled for Nest internals and the Swagger decorators, but no DI resolution depends on it.

## Error handling

- **Throw typed errors, catch rarely.** Handlers throw; the single `AllExceptionsFilter` registered in `bootstrap.ts` is the only error boundary. Do not write per-controller `try/catch` that builds a response.
- **One public envelope.** Failures become `{ error: { code, message, requestId, details? } }`, validated against `apiErrorEnvelopeSchema` from `@saas/contracts`. Clients branch on `code`, never on `message`.
- **Never leak internals.** `exception-mapper.ts` collapses every 5xx to a safe message and drops exception text, stack traces, SQL, and driver output; statuses without a mapping fall back to `An unexpected error occurred`. `P1-API-008` asserts no stack trace, `node_modules` path, or `parse-env` reference appears in a response body.
- **Validation errors carry field detail, not values.** Raise `ValidationFailedError(details)` (from `common/errors/validation-failed.error.ts`) with `{ path, message }` pairs; both are truncated (256 / 512 characters) before they leave the process.
- **Dependency failures are sanitized separately.** `sanitizeDependencyError` maps known SQLSTATE and driver codes to short reasons (`authentication failed`, `timed out`); the original message stays in the redacted server log.
- **Catch narrows, never swallows.** A caught value is `unknown`: check `instanceof Error` or a narrow structural shape, log a `{ name, message }` projection, and rethrow if the caller must know.

## Logging

- **Child loggers per component.** Inject `ROOT_LOGGER` and derive `rootLogger.child({ component: 'storage' })` once in the constructor; store it as a field. No module-level logger, no second pino instance.
- **No `console`.** `no-console` is an ESLint error everywhere except `infra/scripts/**`, the migration CLI, and tests.
- **Structured arguments, short static message.** `this.logger.info({ bucket, created }, 'Created private object-storage bucket')` — the message is a stable string, the varying data is fields.
- **Never log request or response bodies, tokens, cookies, or connection strings.** `common/logging/redaction.ts` is the single central policy; add a path there (and a unit test in `apps/api/test/unit/logging.test.ts`) rather than filtering locally. Redaction only knows field names, so the durable rule is: do not log the container that holds the secret.
- **Never log SQL parameter values.** `DatabaseService.query` logs the first line of the statement, duration, and row count only.
- **Correlation is automatic.** Inside a request, `AsyncLocalStorage` attaches `requestId` to every line; do not pass a request id as a log argument.
- **Levels are configuration.** `LOG_LEVEL` (default `info`) controls output, and `silent` is a supported value; do not gate logging on `NODE_ENV` in application code.

## Naming

| Element                     | Convention                                                | Example                                     |
| --------------------------- | --------------------------------------------------------- | ------------------------------------------- |
| Files                       | `kebab-case`, suffixed by role                            | `all-exceptions.filter.ts`, `parse-env.ts`  |
| Classes, types, Zod schemas | `PascalCase` (schemas suffixed `Schema`)                  | `StorageService`, `readinessResponseSchema` |
| Functions, variables        | `camelCase`, verb-first for functions                     | `buildObjectKey`, `resolveRequestId`        |
| Constants                   | `SCREAMING_SNAKE_CASE`                                    | `APP_CONFIG`, `REDACT_PATHS`                |
| Injection tokens            | `SCREAMING_SNAKE_CASE` constant, exported from its module | `ROOT_LOGGER`, `METRIC_SINK`                |
| Routes                      | lowercase, under the global prefix                        | `/api/v1/health/ready`                      |
| Error codes                 | `SCREAMING_SNAKE_CASE`, one of `API_ERROR_CODES`          | `VALIDATION_ERROR`                          |

Boolean names read as assertions (`enableDiagnostics`, `forcePathStyle`, `apiBaseUrlIsFallback`). Units belong in the name (`timeoutMs`, `maxObjectBytes`, `signedUrlTtlSeconds`).

## File layout

```
apps/api/src/<area>/<area>.module.ts       module definition and providers
apps/api/src/<area>/<area>.service.ts      behaviour, one focused responsibility
apps/api/src/<area>/<area>.controller.ts   HTTP mapping only; no business logic
apps/api/src/common/                       cross-cutting: filters, pipes, middleware, logging, errors
apps/api/migrations/NNNN_name.sql          ordered, checksummed SQL migrations
packages/contracts/src/index.ts            every shape that crosses the HTTP boundary
apps/web/lib/ apps/web/components/ apps/web/app/  client logic, presentational units, routes
```

Cross-cutting behaviour goes in `apps/api/src/common/**` and is registered in `bootstrap.ts`; feature code never re-implements validation, logging, or error mapping.

## Adding an API endpoint

1. Define the request and response schemas in `packages/contracts/src/index.ts`. That package is the single source of truth for shapes crossing the boundary, and it must not contain secrets, hostnames, or tenant logic.
2. Add the route to a controller under `apps/api/src/<area>/`. Keep the handler thin; call a service.
3. Validate input. `common/pipes/zod-validation.pipe.ts` (`ZodValidationPipe`) exists for schema-driven body, query, and param validation and raises `ValidationFailedError` with bounded details. No controller uses it yet — the readiness `deps` filter is parsed by hand in `health/readiness-query.ts` — so adopt the pipe for new endpoints rather than adding another hand-rolled parser.
4. Annotate with `@ApiTags`, `@ApiOperation`, and the response decorators. OpenAPI is generated automatically at bootstrap (`SwaggerModule.createDocument`) and served at `/api/v1/docs` with `/api/v1/docs-json`, gated by `ENABLE_API_DOCS`, which validation forces off in staging and production.
5. Throw typed errors and let `AllExceptionsFilter` shape them. If you add a status, extend `codeForStatus` rather than inventing a code outside `API_ERROR_CODES`.
6. Test it: unit tests for pure logic, an integration test against the real stack for behaviour, and a web test if the client consumes it.

## Adding a backend module

1. Create `apps/api/src/<area>/` with a module, a service, and — only if it exposes HTTP — a controller.
2. Declare providers and exports explicitly. Import `LoggingModule` tokens (`ROOT_LOGGER`) and `PlatformConfigModule` tokens (`APP_CONFIG`) rather than reading `process.env`; configuration is parsed once at startup and must not be re-read.
3. If the module owns a dependency the platform cannot run without, add it to `DEPENDENCY_NAMES` in `packages/contracts`, implement `probe(): Promise<ProbeResult>` with `withTimeout` and a sanitized message, and wire it into `HealthService.probeOne` (the `never` exhaustiveness check will force you). Readiness and diagnostics pick it up automatically.
4. Register the module in `AppModule.register(...)`. Do not add an empty module for a future phase — `app.module.ts` states that stubs imply functionality that does not exist.
5. Close resources in `onModuleDestroy`, and add the module's credentials to `.env.example` plus `parse-env.ts` if it needs configuration.
6. Record a material decision in `docs/adr/` before merging.

## Test naming

- Files are `<subject>.test.ts` (or `.test.tsx` for components), placed in the location matching the kind of test (see [`CONTRIBUTING.md`](../../CONTRIBUTING.md)).
- Suites describe the area and the phase, for example `describe('private object storage (P1-STO)')`.
- Test ids may appear at the start of the title: `it('P1-API-011 generates a request id when the client supplies none', …)`. These ids are the stable handle used by the security baseline and the phase reports, so keep an existing id on an existing test and assign a new one rather than renumbering.
- The title states the behaviour and the safety property being proven, not the implementation (`P1-API-008 error responses never include a stack trace`).
- Prefer the real dependency; if a fake is unavoidable, name it as one in the file. Mocks never live outside tests.
