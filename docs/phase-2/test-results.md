# Phase 2 test results

Executed on a deployment rebuilt **from zero** for this run:

```
docker compose -f infra/activepieces/compose.yaml down -v      # volumes destroyed
node infra/activepieces/scripts/setup-env.mjs --force          # 8 secrets regenerated
pnpm ap:up                                                    # validate -> infra -> bucket -> app -> worker -> operator
npx vitest run --config tests/vitest.activepieces.config.ts   # this suite
```

## Summary

```
 Test Files  4 passed (4)
      Tests  90 passed (90)
   Duration  116.96s
```

| Suite                                   | Cases | Result                       |
| --------------------------------------- | ----- | ---------------------------- |
| `tests/activepieces/config.test.ts`     | 26    | 90/90 across the four suites |
| `tests/activepieces/deployment.test.ts` | 41    |                              |
| `tests/activepieces/platform.test.ts`   | 16    |                              |
| `tests/activepieces/recovery.test.ts`   | 7     |                              |

**90 of 90 executed tests passed.** IDs that were not executed are listed at the end
of this document with a reason and are _not_ counted as passed.

## The evidence that matters most

### Execution is real, not rendered (P2-FLW-011)

A Code step was created through the API, executed by the worker, and the run record
was read back:

```
status:       SUCCEEDED
step_1:       SUCCEEDED
step output:  {"ok":true,"sum":5}
```

The output proves the engine evaluated `2 + 3` — a rendered page cannot produce that.
This path is app → Redis queue → worker → sandbox → app → PostgreSQL.

### Failures are honest (P2-FLW-013)

```
status:     FAILED
step error: {"__apErrorVersion":1,"message":"deliberate phase-2 failure", ...}
```

A tenant-visible failure carries the thrown message, not a generic 500.

### History and storage (P2-FLW-015, P2-FLW-024)

A completed run is retrievable by id with `status`, `environment`, `finishTime`, and
a `logsFileId`. That log object was fetched from the S3-compatible bucket, was
zstd-compressed, and parsed as the run's `executionState` — including the step
output. Storage is exercised, not configured.

### The sandbox denies four escapes (P2-SEC-002/004/006/007)

| Attempt from a Code step                            | Result                                                                                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `require('fs')` → `fs.existsSync('/etc/passwd')`    | FAILED — _"Requires read access to /etc/passwd … Only the step's own directory is readable by a code step in this execution mode."_ |
| `Object.keys(process.env)`                          | FAILED — _"Requires env access"_                                                                                                    |
| `fetch('http://169.254.169.254/latest/meta-data/')` | FAILED — _"Requires net access to 169.254.169.254:80"_                                                                              |
| `fetch('http://postgres:5432/')`                    | FAILED — _"Requires net access to postgres:5432"_                                                                                   |

### Recovery is proven, not claimed (P2-DR-001…006)

```
backup:  36,322,883 bytes · sha256 verified · 631 TOC entries · 95 tables · key fingerprint recorded
restore: checksum verified · key fingerprint matches · pgvector present ·
         read as "ap_app" · ~37 s · throwaway database dropped
```

Plus the two refusals: a wrong encryption key is rejected _before_ anything is
written ("Restoring would leave every stored connection undecryptable"), and a
corrupted archive is rejected by the checksum guard.

### Separation is mechanical (P2-ARC-*)

Five containers on `activepieces-backend` and none on `saas-platform-backend`; no
Activepieces container holds a SaaS credential; the PostgreSQL superuser password is
absent from both app and worker environments; bucket namespace and storage
credentials differ; the database is `activepieces` and neither SaaS role exists in
that cluster.

## Defects found and fixed during this phase

These were found by executing, not by reviewing. Each is detailed in
[implementation-plan.md](implementation-plan.md).

| #   | Defect                                                                                                                                                       | How it surfaced                                                                             | Fix                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1   | `\getenv` is unavailable in the vendor's psql 14, so the init script died and PostgreSQL never became healthy                                                | `up -d --wait` → `ap-postgres is unhealthy`; log: `invalid command \getenv`                 | psql backtick substitution inside a quoted heredoc                                                                            |
| 2   | Activepieces validates the S3 bucket at boot and does not create it, so the app would not start                                                              | `up -d --wait` → `ap-app is unhealthy`; log: `NoSuchBucket`                                 | `ensure-bucket.mjs` + bucket provisioning before app start                                                                    |
| 3   | **`AP_NETWORK_MODE=STRICT` blocked the worker's own callbacks to the app, so every run failed with `INTERNAL_ERROR` while every health signal stayed green** | Runs settled `INTERNAL_ERROR`; worker log showed `SSRFBlockedError` on progress flushes     | Dedicated `/24` with static addresses + a single-host `AP_SSRF_ALLOW_LIST`; validator now refuses `STRICT` with an empty list |
| 4   | A ~395 MB dump could not be piped into `docker compose exec -T` (`spawnSync docker EOF`), so backup verification failed                                      | `pnpm ap:backup` → verification error                                                       | Stream the dump to disk, `docker cp` into the container, verify `pg_restore --list` against the file, hash by streaming       |
| 5   | The bootstrap operator was a hardcoded credential in the test suite                                                                                          | Review of the first bootstrap                                                               | Generated `AP_OPERATOR_PASSWORD` in the git-ignored `.env` + `pnpm ap:bootstrap`; stack rebuilt from zero to prove it         |
| 6   | The bootstrap script treated sign-in 401 ("no such credential") as "wrong password" and refused to create the first account                                  | First clean rebuild: `a platform user already exists … does not match` on an empty platform | Attempt sign-up when sign-in does not return a token; a 401 is the expected answer before the first account exists            |

Defects 3 and 4 are the ones that would have shipped a system that looked healthy and
could not execute anything.

## Test-side corrections (not platform defects)

Recorded for honesty — these were wrong assertions, fixed after observing reality:

| Assertion                                                         | Reality                                                                                                                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `docker inspect <container> .RepoDigests`                         | Digests live on the image, not the container (`docker image inspect`)                                                              |
| `docker compose port` returns `127.0.0.1:5432`                    | It returns `<containerPort>/tcp -> 127.0.0.1:<hostPort>`                                                                           |
| A wrong PostgreSQL password from inside the container is rejected | The vendor image trusts loopback _inside_ the container; the meaningful test connects over the bridge address, where scram applies |
| The worker machine response carries `concurrency`                 | It carries `workerId` + live `cpuUsagePercentage`; concurrency is asserted from the worker log instead                             |
| Run logs are gzip                                                 | They are zstd                                                                                                                      |

## Not run in this phase

| ID                                  | Reason                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| P2-FLW-021 (webhook-triggered flow) | No public HTTPS origin: `WEBHOOK_URL_PREFIX` is `http://127.0.0.1:8080/api/v1/webhooks` |
| P2-FLW-023 (scheduled trigger)      | Same ingress gap plus a timing dependency                                               |
| P2-SEC-020 (TLS)                    | HTTP on loopback; no certificate exists                                                 |
| P2-DOC-*                            | Reviewed manually in the completion report instead                                      |
| CI execution                        | No runner capable of the 2.5 GB image and container-restarting suite; see known issues  |

## Reproducing this record

```bash
pnpm ap:up
pnpm ap:test
node infra/activepieces/scripts/health-check.mjs
```
