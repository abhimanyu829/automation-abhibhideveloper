# Phase 2 implementation plan

The plan as executed, including where reality diverged from it. Steps that
changed are marked **↺** with what was learned — an unchanged plan next to a
delivered system is usually a plan nobody followed.

## Boundary

In scope: Activepieces only — its own deployment, its own data, its own
operational baseline, and the evidence that it works. Out of scope: everything
SaaS product (tenant model, onboarding, billing, adapter, UI). Phase 3 is not
started.

## Steps

| #   | Step                                                                                                                                                 | Gate before moving on                                                                                               | Outcome                                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1   | Inspect the Phase 1 handover                                                                                                                         | Nothing in Phase 1 changes; resource and credential collisions are known                                            | Done — [phase-1-handover-inspection.md](phase-1-handover-inspection.md)                                            |
| 2   | Choose and pin the release; verify it against the vendor's own docs for _that_ release                                                               | A version, an image digest, and the breaking changes read in the release's own documentation                        | Done — 0.95.0, digest recorded in [release-and-configuration-inventory.md](release-and-configuration-inventory.md) |
| 3   | Read the licensing, sandbox, storage, queue and network documents for the pinned release                                                             | The sandbox mode, the egress mode, and the storage shape are decided from documentation, not guesswork              | Done — ADR-001, ADR-004, ADR-005                                                                                   |
| 4   | Decide edition and licence position                                                                                                                  | Recorded with its open question                                                                                     | Done — ADR-001, [licence matrix](activepieces-license-and-feature-matrix.md)                                       |
| 5   | Write the deployment: compose, env template, secret generation, config validation, postgres init, bucket provisioning, health check, backup, restore | `docker compose config` is valid; secrets are generated, never committed; the validator refuses unsafe combinations | Done                                                                                                               |
| 6   | Bring the stack up                                                                                                                                   | All five services healthy, health endpoint healthy                                                                  | Done **↺** three real failures (below)                                                                             |
| 7   | Create the operator and the validation project                                                                                                       | Reproducible from zero with one command, idempotent                                                                 | Done **↺** (below)                                                                                                 |
| 8   | Prove execution, not rendering                                                                                                                       | A run the worker actually executed, with its output, and a failure with its message                                 | Done — P2-FLW-011/013/015                                                                                          |
| 9   | Prove the security controls by attempting to defeat them                                                                                             | User code cannot read files, read env, reach metadata, or reach the database                                        | Done — P2-SEC-002/004/006/007                                                                                      |
| 10  | Prove recovery                                                                                                                                       | A backup is taken, verified, restored into a throwaway database, and read back as the unprivileged role             | Done — P2-DR-001…006                                                                                               |
| 11  | Prove separation from the SaaS platform                                                                                                              | No shared network, credential, database, bucket, port, or image                                                     | Done — P2-ARC-002…011                                                                                              |
| 12  | Write the operational documents                                                                                                                      | Runbooks that match the commands that exist                                                                         | Done                                                                                                               |
| 13  | Report honestly                                                                                                                                      | Every test ID is either executed or explicitly not run with a reason                                                | Done — [test-results.md](test-results.md)                                                                          |

## Where the plan changed, and why

### ↺ The app refused to boot until the bucket existed

The first `up` failed: `NoSuchBucket ... BucketName: activepieces-local-private`
thrown from the app's own startup validation. Activepieces validates the S3
bucket at boot and **does not create it**. The vendor's example compose never
mentions this because it omits S3 entirely.

Change: added `ensure-bucket.mjs` (a small hand-written SigV4 client, so the AP
scripts do not import SaaS dependencies) and made `pnpm ap:up` provision the
bucket _before_ starting app and worker.

### ↺ `\getenv` does not exist in psql 14

The vendor's supported PostgreSQL image is `pgvector/pgvector:0.8.0-pg14`, whose
`psql` predates `\getenv`. The first init script died with
`invalid command \getenv` and the container never became healthy.

Change: the init script now uses psql's backtick substitution
(`\set app_role \`printf '%s' "$AP_APP_ROLE"\``) inside a quoted heredoc, which
works on both old and new clients.

### ↺ STRICT egress silently broke every flow run

This is the one that matters. With `AP_NETWORK_MODE=STRICT` the engine installs
an in-process SSRF guard that blocks non-unicast destinations — and a Docker
bridge network is RFC1918. The worker's own progress callbacks to the app were
blocked, so **every run ended in `INTERNAL_ERROR`** while the app stayed healthy,
the worker stayed healthy, the health endpoint returned `{"status":"Healthy"}`,
and the UI loaded perfectly. A page loading is not proof that workers work.

Change: the compose network is now a dedicated `/24` with pinned addresses, and
`AP_SSRF_ALLOW_LIST` names exactly one host — the app container — instead of a
private range. The config validator now refuses `STRICT` with an empty allow-list
in this topology, because that combination cannot work.

### ↺ A 395 MB dump could not be piped into `docker compose exec -T`

The first backup failed verification with `spawnSync docker EOF`. The archive is
~395 MB (it carries the piece metadata for 778 synced integrations), and piping
it into a container's stdin fails part way on this host.

Change: both scripts copy the archive into the database container with
`docker cp` and point `pg_dump`/`pg_restore` at the file, and both hash by
streaming instead of buffering.

### ↺ The bootstrap operator was a hardcoded credential

The first operator was created by hand, and its password ended up hardcoded in
the test suite — a committed credential, even a disposable one, is the wrong
default.

Change: `pnpm ap:setup-env` generates `AP_OPERATOR_PASSWORD` into the git-ignored
`.env`, `pnpm ap:bootstrap` creates the first account from it (idempotently, and
refusing to guess when a platform user already exists), and the tests read the
credential from the environment. The stack was then destroyed and rebuilt from
zero to prove the path works: `down -v` → `ap:setup-env --force` → `ap:up` →
operator created → suite green.

## Ordering rules that turned out to matter

1. **Bucket before app** — the app validates S3 at boot and exits otherwise.
2. **Database init before app** — the app runs its own TypeORM migrations at boot,
   which requires the role to own the schema.
3. **Validate before start** — `pnpm ap:up` runs the fail-closed validator first,
   so an unsafe `.env` never reaches a container.
4. **Restore into a throwaway database** — a restore that overwrites the live
   database proves only that data can be destroyed.
