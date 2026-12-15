# ADR-0006 — Explicit dependency-injection tokens instead of emitted decorator metadata

- **Status:** Accepted (Phase 1)
- **Date:** 2026-01-05
- **Related:** ADR-0001, ADR-0005

## Context and problem

The NestJS API is developed with `tsx` (esbuild) and built with `tsc`. Nest's constructor injection
can work in two ways:

1. **Reflect metadata** — `emitDecoratorMetadata` writes parameter types into `design:paramtypes`,
   and Nest resolves the provider from the type. This requires the compiler to emit that metadata.
2. **Explicit tokens** — `@Inject(TOKEN)` on every parameter, where `TOKEN` is a string or a symbol.

During Phase 1 the application failed at startup with:

- `Nest can't resolve dependencies of the HealthService (?, ?, ?)` and
- silently `undefined` constructor arguments (a service received `undefined` and produced
  `Non-string log message` output),

because `tsx`/esbuild does **not** emit `design:paramtypes`. The failure mode is dangerous: with
`emitDecoratorMetadata` present in the `tsc` build but absent under `tsx`, development and production
would behave differently, and one of them would break in a way that type checking cannot catch
(the types are erased, so the compiler is satisfied).

## Decision

- **Every** constructor parameter that is injected carries an explicit decorator:
  `@Inject(APP_CONFIG)`, `@Inject(ROOT_LOGGER)`, `@Inject(METRIC_SINK)`, or `@Inject(SomeService)`.
  Token constants live next to the module that provides them (`APP_CONFIG` in
  `config/config.module.ts`, `ROOT_LOGGER` in `common/logging/logging.module.ts`, `METRIC_SINK` in
  `observability/observability.module.ts`).
- Services and controllers are also registered by their concrete class, so class tokens are explicit
  too — no injection relies on emitted metadata.
- `emitDecoratorMetadata` stays enabled in `tsconfig` (it is still required by some Nest internals and
  by the Swagger decorators for schema generation), but **no DI resolution depends on it**.
- The rule is enforceable by review and by the integration suite: any provider whose metadata is
  missing fails to construct the application, and `apps/api/test/integration/*` builds the real
  application graph on every run, so an omission is a red test rather than a runtime `undefined`.
- Logging is defensive in the same spirit: `asMessage()` in `common/logging/nest-logger.ts`
  JSON-serialises non-string messages (length-capped) instead of emitting a useless placeholder.

## Alternatives considered

| Alternative                                                                                           | Why rejected                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rely on `emitDecoratorMetadata` in the `tsc` build only, and run `tsx` with a `reflect-metadata` shim | esbuild cannot emit the metadata at all; the shim does not help. Development and production would still diverge.                                                      |
| Switch the dev runner to `ts-node`/`swc` with metadata support                                        | Adds a heavier toolchain, slower reloads, and a second compiler to keep in sync; it also leaves the same class of bug latent for anyone who later changes the runner. |
| Use `@nestjs/testing`'s `overrideProvider` everywhere instead of fixing injection                     | Hides the defect in tests while production still receives `undefined`.                                                                                                |
| Use `forwardRef`/`ModuleRef` lookups                                                                  | Adds indirection and does not address the root cause.                                                                                                                 |

## Consequences

- **Security:** not directly a security control, but it removes a class of "silently undefined
  dependency" failure that could, for example, leave a logger or a config object unset and produce a
  weak default in a security-relevant path.
- **Operational:** development (`tsx`) and production (`node dist/main.js`) now construct the exact
  same graph, so a green local boot is meaningful evidence for a release.
- **Cost:** every new injectable must remember its decorator. This is a single, reviewable convention,
  documented in `docs/development/coding-standards.md`, and it is cheaper than a production-only
  failure.
- **Reversal:** if the project ever moves to a compiler that emits full metadata reliably, the explicit
  decorators remain valid and can simply be kept.
