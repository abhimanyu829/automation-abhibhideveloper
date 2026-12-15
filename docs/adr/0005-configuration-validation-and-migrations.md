# ADR-0005 — Hand-written configuration validation and a plain-SQL migration runner

- **Status:** Accepted (Phase 1)
- **Date:** 2026-01-05
- **Related:** ADR-0002, ADR-0006

## Context and problem

Two framework decisions had to be made immediately, because every later phase builds on them:

1. **Configuration validation.** The API must fail fast at startup when a mandatory variable is
   missing or malformed, must not echo secrets in the error, must not fall back to an unsafe default
   in staging/production, and must give an actionable message that names the offending _variable_.
2. **Database migrations.** The migration system must be deterministic, ordered, version-controlled,
   inspectable, safe to re-run, safe to run concurrently, and _not_ executed automatically at boot.

Both problems have popular libraries (`class-validator` + `@nestjs/config`, `zod`, `node-pg-migrate`,
`knex`, `Prisma Migrate`, `TypeORM`). The question was whether adopting one now was justified for a
foundation phase with a single migration and no business schema.

## Decision

### Configuration

- One module, `apps/api/src/config/parse-env.ts`, exports `parseEnvironment(env)` returning a frozen,
  typed `AppConfig`. It performs no I/O, takes the environment as an argument, and is therefore
  fully unit-testable without mutating `process.env`.
- The parser **collects every issue before failing** and throws a single `ConfigurationError` whose
  message lists variable names plus a reason ("must be an absolute http(s) URL", "must be one of …").
  Values are never echoed; secrets are never in the message or in logs.
- Cross-field rules live with the fields: wildcard CORS origins are rejected outside development,
  `STORAGE_AUTO_CREATE_BUCKET` is rejected in staging/production, `DATABASE_SSL=false` is rejected
  outside development/test, and a production build cannot inherit a placeholder public base URL.
- Hardened defaults are explicit and visible in one place (ports, timeouts, pool size, body limit,
  signed-URL TTL, retry budget). There is no silent "if production use X" branch: staging/production
  must supply their own values.
- `.env.example` and `docs/development/environment-variables.md` are checked against the parser by
  the repository test suite, so a new variable cannot be added without documentation.

### Migrations

- `apps/api/migrations/*.sql` — plain SQL, ordered by filename, each wrapped in its own transaction.
- `apps/api/src/database/migrations/runner.ts` — a small executor with a `SqlExecutor` interface so it
  can be unit-tested without a database (`P1-DB-101…119`).
- Guarantees:
  - the ledger table is `public.schema_migrations` (version, name, checksum, applied_at, duration),
  - each file's **sha256 checksum** is stored; an edited, already-applied migration is reported as a
    mismatch instead of being silently ignored,
  - execution is serialised by the PostgreSQL advisory lock `2024050101`, so two replicas or a
    developer and CI cannot apply the same migration twice,
  - a failed migration rolls back that file's transaction and stops the run with a non-zero exit code
    and a credential-free message,
  - `pnpm db:status` reports applied/pending/mismatched without changing anything,
  - the CLI uses `MIGRATION_DATABASE_URL` (the owning role) and refuses to touch a
    `NODE_ENV=production` database without `--allow-production`, because a production migration
    requires a verified backup first,
  - the application **never** runs migrations during startup.
- Roll-forward is the supported direction. Rollback of an applied migration is a deliberate,
  separately reviewed operation (expand/contract), documented in
  `docs/operations/database-migrations.md`.

## Alternatives considered

| Alternative                                       | Why rejected                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@nestjs/config` + `class-validator`              | Requires decorator metadata (see ADR-0006) and hides the important property in this phase: the validator must be a pure, testable function that reports _all_ issues without leaking values. The project also needs environment-independent parsing for tests.                            |
| `zod` for configuration                           | Excellent for request schemas (and used in `@saas/contracts`), but the configuration rules here are cross-field, need human-readable remediation text, and must never stringify a secret; a ~200-line explicit parser is easier to review and test than a schema plus custom refinements. |
| `node-pg-migrate` / `knex` / `TypeORM` migrations | Each brings an ORM/query-builder world view, its own ledger format, and its own CLI behaviour. Phase 1 has no entities yet — it needs an idempotent SQL runner, an advisory lock, checksums, and status output; that is ~300 lines and can be reviewed in one sitting.                    |
| `Prisma` (with its own migrate engine)            | Adds a schema language, a generated client, and a binary; a large commitment to make before any domain model exists, and its migrate engine owns the ledger.                                                                                                                              |
| Auto-migrate on application boot                  | Races multiple replicas, makes rollback impossible, hides schema changes inside a process start, and violates the requirement that production migrations be explicit.                                                                                                                     |

## Consequences

- **Security:** fail-fast validation with no secret in the message; migrations run as a role that the
  runtime process does not hold; no `synchronize`-style schema mutation at runtime.
- **Operational:** `pnpm db:status` is the pre-release check; the advisory lock makes concurrent runs
  safe; checksum mismatches surface immediately. The cost is that schema authoring is plain SQL — no
  generated types. When a domain model arrives, an ORM may be adopted **for queries** while these SQL
  migrations remain the only schema authority (a later ADR).
- **Migration/reversal:** adopting `node-pg-migrate` or an ORM later means importing the existing
  ledger rows into its format; because the ledger is an ordinary table with checksums, that is a
  mechanical conversion rather than a rewrite of history.
