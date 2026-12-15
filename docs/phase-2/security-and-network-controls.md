# Security and network controls

The controls in force on the Activepieces deployment, why each exists, what it was
proven to do, and what remains exposed.

## Threat model in one paragraph

Workflow definitions and Code steps are **untrusted code from tenants**. The engine
runs them inside the Activepieces worker, which sits next to a database, a queue, an
object store, and the SaaS platform's own containers. The realistic attacks are:
escape the sandbox, reach an internal service or the cloud metadata endpoint, steal
the encryption key or a connection credential, abuse a public port, or poison the
data that later phases will trust.

## Controls in force

| #   | Control                                              | Implementation                                                                                                                         | Verified by                                   |
| --- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1   | Code steps cannot read the filesystem                | `AP_EXECUTION_MODE=SANDBOX_CODE_ONLY`                                                                                                  | P2-SEC-002                                    |
| 2   | Code steps cannot read process environment (secrets) | same                                                                                                                                   | P2-SEC-004                                    |
| 3   | Code steps cannot reach the cloud metadata endpoint  | sandbox + `AP_NETWORK_MODE=STRICT`                                                                                                     | P2-SEC-006                                    |
| 4   | Code steps cannot reach the database                 | sandbox + `STRICT`                                                                                                                     | P2-SEC-007                                    |
| 5   | Unsafe execution modes cannot be configured          | `validate-config.mjs` refuses `UNSANDBOXED`, `SANDBOX_PROCESS`, `SANDBOX_CODE_AND_PROCESS`; `ee` also refuses `UNSANDBOXED` at startup | P2-SEC-001                                    |
| 6   | Egress cannot be silently opened                     | validator refuses `UNRESTRICTED`                                                                                                       | P2-SEC-010                                    |
| 7   | SSRF exemptions cannot become a blanket bypass       | validator refuses anything wider than `/29`; refuses `STRICT` with an empty list                                                       | P2-SEC-012, P2-SEC-010                        |
| 8   | No container is privileged or gains privileges       | `no-new-privileges` on all five services                                                                                               | P2-SEC-013                                    |
| 9   | No container can control Docker                      | no `/var/run/docker.sock` mount anywhere                                                                                               | P2-SEC-014                                    |
| 10  | The worker exposes no network surface                | worker publishes zero ports                                                                                                            | P2-SEC-015                                    |
| 11  | Data services are not remotely reachable             | PostgreSQL, Redis, object storage bound to `127.0.0.1` only                                                                            | P2-DB-004, P2-RED-004, P2-STO-016, P2-DPL-010 |
| 12  | Redis requires authentication                        | generated password; `NOAUTH`/`WRONGPASS` on missing/wrong credentials                                                                  | P2-RED-001, P2-RED-002                        |
| 13  | PostgreSQL requires authentication over the network  | scram on the bridge address; wrong password refused                                                                                    | P2-DB-003                                     |
| 14  | The database role is least-privilege                 | no superuser/createdb/createrole/bypassrls                                                                                             | P2-DB-003                                     |
| 15  | The superuser password never reaches the app         | explicit env map instead of `env_file`                                                                                                 | P2-ARC-004                                    |
| 16  | The bucket is private                                | anonymous access refused                                                                                                               | P2-STO-002                                    |
| 17  | No secret is committed                               | `.env` git-ignored (existing rule), placeholders only in `.env.example`, distinct from SaaS secrets                                    | P2-CFG-006/007/009/010                        |
| 18  | No secret is logged                                  | log scan for all six generated values across app and worker                                                                            | P2-OPS-004                                    |
| 19  | Public registration is closed after bootstrap        | `INVITATION_ONLY_SIGN_UP`                                                                                                              | P2-AUTH-011                                   |
| 20  | The health endpoint leaks nothing                    | no topology, host, or secret in the body                                                                                               | P2-APP-012                                    |
| 21  | Configuration is validated before containers start   | fail-closed validator runs first in `pnpm ap:up`                                                                                       | P2-CFG-001…005                                |

## The one exemption, stated plainly

`AP_SSRF_ALLOW_LIST=10.213.248.10` — the app container.

It exists because STRICT blocks private addresses and the worker must reach the app
over the private compose network; without it every run fails with `INTERNAL_ERROR`
(measured, see [ADR-005](architecture-decisions/ADR-005-execution-sandbox-and-egress.md)).
It names one host, on a dedicated `/24` with static addresses, and the validator
refuses anything wider than `/29`.

**Residual risk:** if the network is recreated with another subnet, or the app
container is re-addressed, the exemption no longer matches. The symptom is total
execution failure, not a silent hole — the safe direction.

## Residual risks, accepted with eyes open

1. **The container runs as root.** The vendor image declares no `User`. Mitigations
   in place: `no-new-privileges`, no added capabilities, no host mounts, no Docker
   socket, and a sandbox that never executes user code as a privileged process. A
   `user:` override on the vendor image is unsupported and untested, so it was not
   invented here.
2. **The SSRF guard runs in-process.** The vendor documents it as best-effort
   defence in depth, not a hard boundary. The real containment is the worker's
   network reachability plus the sandbox's permission model.
3. **`ap_app` owns its schema** (it must, to migrate). A compromised app could drop
   its own tables; the database is a dedicated instance reachable only in-network.
4. **PostgreSQL trusts loopback inside its own container.** This is the vendor
   image's default (`host all all 127.0.0.1/32 trust`) and is confined to the
   container because the port is never published publicly. Asserted in P2-DB-003
   together with the loopback-only binding. Whether it should be tightened is
   recorded in known issues; tightening it would break `docker exec` administration
   this phase relies on.
5. **The object store has a single root identity.** No per-bucket IAM locally, so
   least privilege on the storage side is unproven and deferred to a real object
   store.
6. **No TLS, no ingress, no rate limiting, no MFA.** Local-only deployment. The
   published app port is `127.0.0.1`, so the exposure is the local machine.
7. **`POSTHOG_PROJECT_TOKEN` is served to the frontend** even with
   `AP_TELEMETRY_ENABLED=false`. Treat "telemetry off" as an application setting,
   not a network guarantee.
8. **Workers run untrusted code with internet egress for pieces.** Piece actions can
   reach the internet by design; only Code steps are denied network access. A tenant
   cannot be prevented from exfiltrating data they already have access to through a
   piece — that is a product-level control, not an infrastructure one.

## Network boundaries, concretely

```
host (127.0.0.1 only)
  ├── :8080   ap-app        ← the only intended human entry point
  ├── :55833  ap-postgres   ← operator/debug access, not public
  ├── :56380  ap-redis      ← operator/debug access, not public
  └── :59001  ap-object-storage ← operator/debug access, not public
      no port  ap-worker (no inbound surface at all)

activepieces-backend 10.213.248.0/24 — app .10, storage .11, postgres .12, redis .13, worker .14
saas-platform-backend — the SaaS stack; no Activepieces container is a member (P2-ARC-002)
```

Outbound: the app and worker need internet for the piece catalog
(`AP_PIECES_SYNC_MODE=OFFICIAL_AUTO`) and for pieces that call external APIs. The
image pull happens at deploy time.

## Secrets inventory

| Secret                           | Length / format                       | Where it lives                                                   | Rotation impact                                                                               |
| -------------------------------- | ------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `AP_ENCRYPTION_KEY`              | 32 hex chars (`openssl rand -hex 16`) | `.env` only, never in a container env var that reaches user code | **Changing it orphans every stored connection.** Back it up with the database                 |
| `AP_JWT_SECRET`                  | 64 hex chars (`openssl rand -hex 32`) | `.env`                                                           | Invalidates sessions                                                                          |
| `AP_POSTGRES_PASSWORD`           | 64 hex chars                          | `.env`, postgres init, app/worker env                            | Must also be re-synced inside PostgreSQL (`ALTER ROLE … PASSWORD`), or the app cannot connect |
| `AP_POSTGRES_SUPERUSER_PASSWORD` | 64 hex chars                          | `.env`, postgres service only                                    | Provisioning/restore only                                                                     |
| `AP_REDIS_PASSWORD`              | 64 hex chars                          | `.env`, redis command line, app/worker env                       | Restart both sides together                                                                   |
| `AP_S3_SECRET_ACCESS_KEY`        | 64 hex chars                          | `.env`, storage service, app/worker env                          | Restart both sides together                                                                   |
| `AP_OPERATOR_PASSWORD`           | 48 hex chars                          | `.env`, created once via the API                                 | No API to change it — see [admin bootstrap](admin-access-and-bootstrap.md)                    |

Nothing in this table is committed. `pnpm ap:setup-env` prints **lengths only**;
the same rule is applied in every script's output, and P2-OPS-004 asserts that none
of these values appear in container logs.

## What to do when a control trips

| Signal                                          | Meaning                                                  | First response                                                      |
| ----------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------- |
| `SSRFBlockedError` in the worker log            | The allow-list does not match the app's address          | Re-pin the address; do not widen the range                          |
| `NOAUTH` from Redis clients                     | Redis password drift                                     | Align `.env` and restart app+worker+redis                           |
| `password authentication failed` in the app log | PostgreSQL password drift after a `--force` regeneration | `ALTER ROLE ap_app PASSWORD …` inside the container                 |
| Validation exits 1                              | An unsafe or inconsistent `.env`                         | Read the named variable; the validator is fail-closed on purpose    |
| Anonymous S3 read succeeds                      | Bucket policy regression                                 | Stop, treat as a security incident, re-check credentials and bucket |
