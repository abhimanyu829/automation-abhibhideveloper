# Phase 2 completion report

**Phase:** 2 — Activepieces core infrastructure, secure self-hosted deployment, and
operational baseline
**Pinned release:** Activepieces `0.95.0`
**Status:** complete, with the limitations in §19
**Gate:** Phase 3 has **not** been started

---

## 1. Executive summary

Activepieces 0.95.0 is deployed as a separate, self-hosted system next to the Phase 1
SaaS platform, and it works: flows execute on a worker, execution history and run logs
persist, a sandbox denies filesystem/environment/network access to user code, a
database backup has been restored into a throwaway database and verified, and nothing
is shared with the SaaS stack — not a database, a queue, a bucket, a credential, a
network, or a port.

**90 of 90 executed tests pass**, against a deployment that was destroyed and rebuilt
from zero for the final run.

The most important finding is not a feature. It is that **healthy containers and a
loading page are not evidence that the platform executes anything**: with
`AP_NETWORK_MODE=STRICT` and an empty SSRF allow-list, all five containers reported
healthy, `/api/v1/health` returned `{"status":"Healthy"}`, the UI loaded — and every
single flow run failed with `INTERNAL_ERROR`. That was found by executing a flow, not
by reading configuration, and it is why this phase's evidence is built on observed run
outcomes.

Three further defects were found only by running the work: the vendor's PostgreSQL
image ships a `psql` that predates `\getenv`, the app refuses to boot unless its S3
bucket already exists, and a multi-hundred-megabyte dump cannot be piped into
`docker compose exec -T`. All are fixed and documented.

## 2. Scope and boundary

**In scope and delivered:** the Activepieces release pin, its deployment, its dedicated
PostgreSQL/Redis/object storage, a working worker, operator access, verified
project/pieces/execution flows, health checks, logs, backup and restore, an integration
capability inventory, test evidence, and this documentation set.

**Out of scope and untouched:** the SaaS product — no tenant model, no onboarding, no
billing, no adapter, no UI changes. No Activepieces internals were forked, patched, or
vendored. Phase 1 files changed only additively (`package.json` scripts); no Phase 1
behaviour was modified.

## 3. What was delivered

| Artefact                                                                  | Purpose                                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `infra/activepieces/compose.yaml`                                         | The deployment: app, worker, PostgreSQL, Redis, S3-compatible storage, dedicated network |
| `infra/activepieces/.env.example`                                         | Every variable documented; placeholders only                                             |
| `infra/activepieces/postgres/init/01-init.sql.sh`                         | Least-privilege role, schema ownership, pgvector                                         |
| `infra/activepieces/scripts/setup-env.mjs`                                | Secret generation; prints lengths, never values                                          |
| `infra/activepieces/scripts/validate-config.mjs`                          | Fail-closed pre-flight validation                                                        |
| `infra/activepieces/scripts/ensure-bucket.mjs` + `s3-client.mjs`          | Bucket provisioning (hand-written SigV4; no SaaS dependency)                             |
| `infra/activepieces/scripts/bootstrap-operator.mjs`                       | Idempotent first-operator + validation project                                           |
| `infra/activepieces/scripts/health-check.mjs`                             | Container state + health + leak scan                                                     |
| `infra/activepieces/scripts/backup-postgres.mjs` / `restore-postgres.mjs` | Verified backup; verified restore into a throwaway database                              |
| `tests/activepieces/**` + `tests/vitest.activepieces.config.ts`           | 90-case Phase 2 suite                                                                    |
| `package.json` (`ap:*` scripts)                                           | The operational surface                                                                  |
| `docs/phase-2/**`                                                         | This documentation set, including 6 ADRs                                                 |

## 4. Pinned release, and how it was verified

`0.95.0`, image `ghcr.io/activepieces/activepieces:0.95.0`, manifest digest
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`, identical on
Docker Hub and GHCR when compared **by digest** rather than tag. Documentation was read
at the tag, not on the docs site's `latest`. The release's breaking changes —
`AP_WORKER_CONCURRENCY` default 1, invalid environment values now fatal, four variables
removed — are mapped variable-by-variable in
[release-and-configuration-inventory.md](release-and-configuration-inventory.md).

Evidence: P2-DPL-003, P2-DPL-013, P2-APP-007, P2-ARC-009.

## 5. Architecture and separation

Two independent systems in one repository, meeting only at an API that does not exist
yet. The Activepieces stack is its own Compose project, network
(`activepieces-backend`, `10.213.248.0/24`), five containers, four volumes, and its own
secrets.

Separation is **mechanical, not conventional**: `validate-config.mjs` refuses a
configuration that names a SaaS database, role, bucket prefix, port, or known SaaS
secret, and the suite asserts the runtime as well — five containers on one network and
none on the other, no SaaS credential inside an Activepieces container, the PostgreSQL
superuser password absent from both app and worker environments, a distinct bucket
namespace, and distinct storage credentials.

See [architecture.md](architecture.md) for the separation table and
ADR-002 for the decision.

## 6. Deployment implementation

Five services mirroring the vendor's supported topology, with six deliberate deviations,
all recorded in ADR-006 and all but one a strengthening: worker replicas 1 instead of 5
(the vendor's `deploy.replicas` is inert outside Swarm and would over-commit a host), a
non-superuser application role, authenticated and persistent Redis, loopback-only
published ports, an included S3-compatible server, and pinned internal addresses.

`pnpm ap:up` is ordered for a reason and is idempotent: validate → generate `.env` →
infrastructure → **provision the bucket** → app + worker → bootstrap the operator. The
bucket step exists because the app validates S3 at boot and exits if the bucket is
missing.

See [deployment-runbook.md](deployment-runbook.md).

## 7. Configuration and secret management

Nine generated values, none committed, none logged, all verified by test: the
encryption key (32 hex, `openssl rand -hex 16` equivalent), JWT secret (64 hex), the
database/Redis/storage passwords, and the bootstrap operator password (48 hex). `.env`
is git-ignored under a pre-existing rule (asserted, not assumed), `.env.example` holds
placeholders only, and the encryption key and JWT secret appear nowhere in the SaaS
`.env`.

The pre-flight validator fails closed on: missing values, malformed or wrong-length
secrets, non-`true`/`false` booleans, non-integer or out-of-range numbers, leftover
placeholders, `UNSANDBOXED`, process-level sandbox modes, `UNRESTRICTED` egress, SSRF
exemptions wider than `/29`, `STRICT` with an empty allow-list in this topology, an
execution-retention window that undercuts the paused-flow timeout, and any reuse of a
SaaS resource.

Evidence: P2-CFG-001…011, P2-SEC-001/010/012, P2-STO-014, P2-OPS-004.

## 8. Database

Dedicated instance (`pgvector/pgvector:0.8.0-pg14`, because 0.95.0 requires the `vector`
extension), database `activepieces`, and a single non-superuser role `ap_app` that owns
its schema — because Activepieces runs its own migrations at every boot, so a DML-only
role cannot start the application (ADR-003). The bootstrap superuser is used only for
provisioning and restores and is never given to app or worker.

Verified: 95 public tables and pgvector created by the application's own migrations;
`ap_app` is not superuser/createdb/createrole/bypassrls; a wrong password over the
network is refused; PostgreSQL is loopback-only; neither SaaS role exists in that
cluster. The vendor image's loopback-`trust` rule inside the container is documented and
confined (P2-DB-003).

## 9. Redis and the queue

Redis here is a **job queue**, not a cache: BullMQ holds work that has not run yet. So
it runs with a password, AOF persistence, and `maxmemory 256mb` / `noeviction` — a full
queue fails loudly instead of silently dropping jobs. This deliberately diverges from
the SaaS Redis, which holds no durable data yet.

Verified: `NOAUTH` without credentials, `WRONGPASS` with a wrong one, AOF directory
present, `noeviction` and `256mb` on the command line, loopback-only, separate volume.
Queue behaviour is also proven end-to-end: a run queued by the API is picked up by the
worker and completed.

## 10. File storage

Execution data (run logs, step files, webhook payloads, flow bundles) lives in a
private S3-compatible bucket; permanent files stay in PostgreSQL. Signed URLs are
**off locally** by necessity — the bucket is only reachable as a container hostname or a
loopback port, so a signed URL would point somewhere one of the parties cannot resolve —
and **must be on in staging/production** (ADR-004).

Verified: the bucket refuses anonymous read and list; the namespace and credentials
differ from the SaaS stack; a run log written by the worker is read back, zstd-decoded,
and parsed as the run's execution state including the step output.

## 11. Admin access and bootstrap

The first account on a fresh platform becomes its ADMIN; afterwards sign-up is closed
(`INVITATION_ONLY_SIGN_UP`), which is a security property, not a gap — and it makes
bootstrapping a scripted step. `pnpm ap:bootstrap` creates the operator and the
validation project idempotently and refuses to guess when a platform user already
exists. The credential is generated into the git-ignored `.env`; no working credential
is committed.

Verified: sign-in works and the account is ADMIN; a wrong password is refused and not
echoed; project/worker/user endpoints require a principal; self-service sign-up returns
403 once the platform exists.

See [admin-access-and-bootstrap.md](admin-access-and-bootstrap.md).

## 12. Security controls — untrusted execution

Workflow code is treated as untrusted tenant code. `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY`
is the only multi-tenant-appropriate, unprivileged mode (the vendor uses it for its own
cloud), and `AP_NETWORK_MODE=STRICT` installs an in-process SSRF guard.

**Four escape attempts were executed and all four were denied**: reading
`/etc/passwd` ("Only the step's own directory is readable…"), reading `process.env`
("Requires env access"), reaching `169.254.169.254` ("Requires net access…"), and
reaching `postgres:5432`. That also means Code steps legitimately have no network,
filesystem, or environment access — a real product limitation, recorded in §19.

Evidence: P2-SEC-002/004/006/007, P2-SEC-001.

## 13. Security controls — network, runtime, secrets

- All four published ports bound to `127.0.0.1`; the worker publishes none.
- No container is privileged; all carry `no-new-privileges`; none mounts the Docker
  socket.
- The bucket is private; PostgreSQL and Redis require authentication over the network.
- The health endpoint reveals no topology or secret.
- No generated secret appears in app or worker logs (verified by scanning for all six).
- Log rotation is bounded (`10m × 3`).

Residual risks accepted and written down: the vendor image runs as root with no
supported rootless variant; the SSRF guard is in-process and documented by the vendor as
best-effort; `ap_app` owns its schema; the object store has a single root identity.

See [security-and-network-controls.md](security-and-network-controls.md).

## 14. Licensing and feature gates

`AP_EDITION=ee`, free plan, no licence key (ADR-001). No paid feature is enabled, called,
or claimed. The gates were **measured** rather than read: creating a second team project
returns `402 FEATURE_DISABLED` with "Maximum limit of 1 team project(s) reached for this
plan".

Two findings shape later phases: multi-tenancy via projects is a paid capability, and
APIs for cross-project management are documented as Platform/Enterprise only. The SaaS
adapter's cross-project API therefore depends on a commercial licence.

See [activepieces-license-and-feature-matrix.md](activepieces-license-and-feature-matrix.md).

## 15. Integration capability inventory

Every endpoint the future adapter can rely on was exercised: sign-in, projects, flow
creation and mutation (26 operations through one endpoint, including `ADD_ACTION` and
`CHANGE_STATUS`), execution via `test-step` (which creates a real run), run reads, run
listing, pieces, and the worker registry.

Two facts a naive client would get wrong, both observed: **there is no
`/v1/flows/{id}/publish`** (publishing is `LOCK_FLOW` then `LOCK_AND_PUBLISH`), and a
Code step is a built-in step type, not a piece — `@activepieces/piece-code` does not
exist. Also recorded: `TESTING` runs are readable by id but do not appear in project run
history.

See [activepieces-integration-capability-inventory.md](activepieces-integration-capability-inventory.md).

## 16. Operational baseline

`pnpm ap:status`, `ap:health`, `ap:logs`, `ap:backup`, `ap:restore`, `ap:test`.
`ap:health` fails closed: non-healthy service, non-200 health, or a leak pattern in the
health body all exit non-zero. The app container's healthcheck is a real probe, proven
able to fail by pointing it at a closed port.

Monitoring guidance is written but **not implemented**: the alert table in
[monitoring-and-alerting.md](monitoring-and-alerting.md) is a specification. The key
insight it carries is that container health and the liveness endpoint are necessary and
insufficient — the synthetic execution check is the signal that proves the system works.

## 17. Backup and restore

A backup is three things, not one: the database dump, `AP_ENCRYPTION_KEY`, and the
object store. The dump alone produces a platform whose stored connections cannot be
decrypted — so the manifest records a key **fingerprint** and the restore refuses to
proceed on a mismatch.

Executed: a 36.3 MB verified dump (631 TOC entries, 95 tables), a restore into a
throwaway database that verified table count, pgvector, row counts and — the point —
that the **unprivileged application role** can read the restored data, then dropped the
throwaway database. Two refusals were also executed: a wrong encryption key is stopped
before anything is written, and a corrupted archive is stopped by the checksum guard.

Not delivered: scheduling, off-host storage, and drill cadence. See §19.

## 18. Testing

90 cases across four suites (config 26, deployment 41, platform 16, recovery 7), all
passing, on a stack rebuilt from zero: `down -v` → regenerate secrets → `ap:up` →
bootstrap → suite.

The suite is built on observation rather than intent: sandbox claims are tested by
attempting the escape; the health probe is proven able to fail; the restore guards are
proven to refuse; the validator is proven to reject unsafe fixtures. Six real defects
and five wrong test assumptions were found this way — the distinction matters and is
recorded in [test-results.md](test-results.md).

Not run, with reasons: webhook-triggered and scheduled flows (no public HTTPS origin),
TLS, documentation assertions (reviewed manually here), and CI execution (no runner; the
repository still has no remote — a Phase 1 owner action that now affects two phases).

## 19. Known issues, deferred items, and gate

The full list with owner actions is in
[known-issues-and-deferred-items.md](known-issues-and-deferred-items.md). The items that
most constrain later phases:

1. **Commercial licence question** — may `ee` code run inside the eventual SaaS without
   a licence? Must be answered before Phase 5 embedding.
2. **Multi-tenancy is paid** — projects (and cross-project API keys) require a tier, so
   the tenant-isolation design in Phase 3/4 depends on a commercial decision.
3. **Code steps have no network/filesystem/env** — a containment win and a product
   limitation that must not be promised away.
4. **The SSRF exemption is address-based** — a subnet change breaks execution loudly;
   monitoring must include a synthetic execution check.
5. **No ingress, TLS, staging, production, log shipping, alerting, scheduled backups, or
   CI** for this system — all deferred with named owners.

**Not delivered and not claimed:** worker sizing validated under load, public webhook
ingress, secrets-manager integration, upgrade automation, and any paid Activepieces
capability.

**Gate statement.** Phase 2 is complete: Activepieces 0.95.0 is deployed as a separate
system under a secure baseline, executes flows on a real worker, records history and
logs, enforces a sandbox and egress policy that were attacked and held, and has a
backup that was actually restored. Phase 3 has not been started, no later-phase work is
begun, and nothing here should be read as a Phase 3 design.
