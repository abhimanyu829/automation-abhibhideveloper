# Phase 2 test plan

Every test ID for this phase, what it proves, and how it is executed. Results are in
[test-results.md](test-results.md); an ID that was not executed is marked there as
**not run** with the reason, and never as passed.

## Suites

| Suite                                   | Command        | Scope                                                                                                  |
| --------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| `tests/activepieces/config.test.ts`     | `pnpm ap:test` | Configuration validation and separation invariants (no stack required for most cases)                  |
| `tests/activepieces/deployment.test.ts` | `pnpm ap:test` | Live deployment: containers, version, health, database, queue, storage, isolation, hardening, logs     |
| `tests/activepieces/platform.test.ts`   | `pnpm ap:test` | Operator access, projects/flows/pieces through the API, **real execution**, sandbox and egress denials |
| `tests/activepieces/recovery.test.ts`   | `pnpm ap:test` | Backup, restore, and the guards that refuse a bad restore                                              |

Configuration: `tests/vitest.activepieces.config.ts`. It is intentionally **not** part
of `pnpm test`: Activepieces is a separate system with its own lifecycle, and the
recovery suite restarts containers and writes multi-hundred-megabyte artefacts.

## Testing philosophy applied here

1. **Observation beats assertion of intent.** "The sandbox blocks filesystem access"
   is tested by _attempting_ to read `/etc/passwd` in a real flow and recording the
   denial — not by reading the env var.
2. **Negative controls.** The health probe is proven able to fail (P2-APP-005); the
   restore guards are proven to refuse (P2-DR-005/006); the validator is proven to
   reject unsafe fixtures (P2-SEC-001/010/012).
3. **Nothing is marked passed without execution.** Where a capability could not be
   exercised in this environment (public HTTPS webhook ingress, TLS), the ID is not
   run, with the reason written down.

## Test IDs

### P2-ARC — architecture and separation

| ID         | Proves                                                                                                          | Test                         |
| ---------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| P2-ARC-002 | The two systems share no Docker network; the five Activepieces containers are debuggable by name prefix         | deployment                   |
| P2-ARC-002 | The validator refuses a host port owned by the SaaS stack                                                       | config                       |
| P2-ARC-003 | Activepieces cannot use the SaaS database name or password                                                      | config (2 cases)             |
| P2-ARC-004 | No Activepieces container carries a SaaS credential; the PostgreSQL superuser password never reaches app/worker | deployment (2 cases), config |
| P2-ARC-005 | The bucket namespace is not the SaaS namespace                                                                  | config, deployment           |
| P2-ARC-009 | App and worker run the same pinned release                                                                      | deployment                   |

### P2-CFG — configuration and secrets

| ID         | Proves                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| P2-CFG-001 | A complete valid configuration is accepted; a missing file is reported clearly; a placeholder is refused |
| P2-CFG-002 | A missing required value fails closed and names the variable                                             |
| P2-CFG-003 | A malformed or wrong-length encryption key is refused                                                    |
| P2-CFG-004 | Booleans must be exactly `true`/`false` (0.95.0 rule); the live configuration passes the validator       |
| P2-CFG-005 | A non-integer and an out-of-range number are refused                                                     |
| P2-CFG-006 | `infra/activepieces/.env` is git-ignored and untracked                                                   |
| P2-CFG-007 | `.env.example` holds placeholders only, never a live secret                                              |
| P2-CFG-009 | The encryption key is unique, not reused from the SaaS stack                                             |
| P2-CFG-010 | The JWT secret is unique, not reused from the SaaS stack                                                 |
| P2-CFG-011 | Generated secrets match the vendor's documented formats and lengths                                      |

### P2-DPL — deployment

| ID         | Proves                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| P2-DPL-001 | The Compose file is valid and all five services run healthy                                               |
| P2-DPL-003 | Every image is pinned to an explicit version; app and worker are the same pinned release; no floating tag |
| P2-DPL-005 | Each service has its own persistent, per-system named volume                                              |
| P2-DPL-007 | Restarting the app preserves platform data                                                                |
| P2-DPL-010 | Every published port is bound to `127.0.0.1`                                                              |
| P2-DPL-013 | The running image resolves to the recorded immutable digest                                               |

### P2-APP — application

| ID         | Proves                                                                           |
| ---------- | -------------------------------------------------------------------------------- |
| P2-APP-001 | The web UI is served                                                             |
| P2-APP-004 | The documented health endpoint reports healthy                                   |
| P2-APP-005 | The health probe fails when the port is not answering (negative control)         |
| P2-APP-007 | The running release matches the pin; `/flags` reports edition, version, pgvector |
| P2-APP-008 | The worker reaches the app over the private network                              |
| P2-APP-009 | The worker has registered with the app (live telemetry, not just a process)      |
| P2-APP-012 | The health endpoint reveals no topology or secrets                               |

### P2-DB — database

| ID        | Proves                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-DB-001 | Activepieces uses its own database; no SaaS database exists in that cluster                                                                                                     |
| P2-DB-002 | Neither SaaS role exists in the Activepieces cluster                                                                                                                            |
| P2-DB-003 | The application role is not superuser/createdb/createrole/bypassrls; a wrong password over the network is rejected; the vendor loopback-trust rule is confined to the container |
| P2-DB-004 | PostgreSQL is not reachable from outside loopback                                                                                                                               |
| P2-DB-007 | 95 tables and pgvector exist, created by the application's own migrations                                                                                                       |

### P2-RED — queue and cache

| ID         | Proves                                                          |
| ---------- | --------------------------------------------------------------- |
| P2-RED-001 | Redis requires authentication (`NOAUTH`)                        |
| P2-RED-002 | A wrong Redis password is rejected (`WRONGPASS`)                |
| P2-RED-004 | Redis is not reachable from outside loopback                    |
| P2-RED-006 | AOF is on (directory exists), `noeviction`, bounded `maxmemory` |
| P2-RED-012 | The queue instance and dataset are separate from the SaaS stack |

### P2-STO — object storage

| ID         | Proves                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------ |
| P2-STO-002 | The bucket exists and refuses anonymous read and list                                      |
| P2-STO-006 | The bucket namespace differs from the SaaS bucket                                          |
| P2-STO-007 | Storage credentials differ from the SaaS storage credentials                               |
| P2-STO-014 | The validator refuses an execution-retention window that undercuts the paused-flow timeout |
| P2-STO-016 | The object-storage port is loopback-only                                                   |

### P2-AUTH — operator access

| ID          | Proves                                                                |
| ----------- | --------------------------------------------------------------------- |
| P2-AUTH-002 | The platform operator signs in and is an ADMIN, verified              |
| P2-AUTH-004 | A wrong password is rejected, and is not echoed                       |
| P2-AUTH-005 | Project, worker and user endpoints require an authenticated principal |
| P2-AUTH-011 | Self-service registration is closed once the platform exists          |

### P2-FLW — flows, pieces, execution

| ID         | Proves                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| P2-FLW-001 | A validation project exists                                                                             |
| P2-FLW-002 | The free plan refuses a second team project (`402 FEATURE_DISABLED`) — the licensing boundary, measured |
| P2-FLW-004 | The piece catalog is synced (778 pieces) and includes webhook, schedule, manual-trigger                 |
| P2-FLW-010 | A flow can be created; a new version starts at `EMPTY` trigger / `DRAFT`                                |
| P2-FLW-011 | **A Code step executes on the worker and returns its output** (`{ok:true,sum:5}`)                       |
| P2-FLW-013 | A failing step records its failure and the tenant-visible message                                       |
| P2-FLW-015 | A completed run is retrievable from execution history                                                   |
| P2-FLW-024 | The run log is written to object storage, compressed, and reads back                                    |

### P2-SEC — security

| ID         | Proves                                                                         |
| ---------- | ------------------------------------------------------------------------------ |
| P2-SEC-001 | `UNSANDBOXED` and `SANDBOX_PROCESS` are refused by the validator               |
| P2-SEC-002 | User code cannot read the filesystem                                           |
| P2-SEC-004 | User code cannot read process environment secrets                              |
| P2-SEC-006 | User code cannot reach the cloud metadata endpoint                             |
| P2-SEC-007 | User code cannot reach the Activepieces database                               |
| P2-SEC-010 | `UNRESTRICTED` egress is refused; `STRICT` with an empty allow-list is refused |
| P2-SEC-012 | A broad private CIDR in the allow-list is refused                              |
| P2-SEC-013 | No container is privileged; all carry `no-new-privileges`                      |
| P2-SEC-014 | No container mounts the Docker socket                                          |
| P2-SEC-015 | The worker publishes no port                                                   |

### P2-OPS — operations

| ID         | Proves                                                              |
| ---------- | ------------------------------------------------------------------- |
| P2-OPS-001 | Both the app and the worker write logs                              |
| P2-OPS-002 | The worker log records the effective execution mode and concurrency |
| P2-OPS-004 | No generated secret value appears in the container logs             |
| P2-OPS-005 | Log rotation is bounded (`10m × 3`)                                 |

### P2-DR — backup and restore

| ID        | Proves                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| P2-DR-001 | A backup is produced, checksummed, verified via `pg_restore --list`; the scripts never touch a SaaS database |
| P2-DR-002 | The manifest records the encryption-key fingerprint without storing the key                                  |
| P2-DR-003 | The newest backup restores into a throwaway database, is verified, and is dropped                            |
| P2-DR-004 | The restored data is readable by the unprivileged application role                                           |
| P2-DR-005 | A restore with the wrong encryption key is refused before anything is written                                |
| P2-DR-006 | A corrupted archive is refused by the checksum guard                                                         |

## Not run, with reasons

| ID                                  | Reason                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-FLW-021 (webhook-triggered flow) | `WEBHOOK_URL_PREFIX` is `http://127.0.0.1:8080/api/v1/webhooks`; there is no public HTTPS origin, so a webhook trigger cannot be exercised from outside this machine. Deferred to the phase that adds ingress |
| P2-FLW-023 (scheduled trigger)      | Same class of gap plus a timing dependency; not exercised                                                                                                                                                     |
| P2-SEC-020 (TLS / certificate)      | The deployment is HTTP on loopback; no certificate exists to verify                                                                                                                                           |
| P2-DOC-* (documentation assertions) | Deliberately manual: documentation quality is reviewed in the completion report rather than asserted by a test that would only check for headings                                                             |
| CI execution of this suite          | The image is 2.5 GB and the suite restarts containers and writes ~400 MB artefacts; the repository has no CI runner for that. Recorded as a known issue                                                       |
