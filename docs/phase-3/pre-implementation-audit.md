# Phase 3 pre-implementation audit

Recorded before any Phase 3 change, on the checkout as found. Every claim below comes
from a command run against this repository or this running deployment, in this phase.

## 1. Repository state

| Item                     | Observed                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------- |
| Branch                   | `master`                                                                              |
| HEAD                     | `9095d08 feat(phase-2): self-host Activepieces 0.95.0 as a separate, verified system` |
| Commit `9095d08` present | **Yes** — it is HEAD; `git cat-file -t 9095d08` → `commit`                            |
| Working tree             | clean (`git status --short` empty)                                                    |
| Configured remotes       | **none** (`git remote -v` produced no output)                                         |
| Preceding commits        | `b9e15ca`, `b84366e` (Phase 1)                                                        |

Phase 2 files named in the brief all exist: `docs/phase-2/phase-2-completion-report.md`,
`docs/phase-2/test-results.md`, `docs/phase-2/architecture-decisions/ADR-001-release-pin-and-edition.md`,
`infra/activepieces/compose.yaml`, `infra/activepieces/scripts/validate-config.mjs`,
`infra/activepieces/scripts/health-check.mjs`, `tests/vitest.activepieces.config.ts`.

**No discrepancy against the owner's handover.** The 41-file commit, the 90-test claim,
and the four reported defects are all present as described.

## 2. Baseline gate evidence (P3-005…P3-007)

`npx vitest run --config tests/vitest.activepieces.config.ts`, run at the start of this
phase against the untouched stack:

```
 Test Files  4 passed (4)
      Tests  90 passed (90)
   Duration  290.63s        exit 0
```

The suite includes the destructive-but-isolated backup/restore cases, so this also
re-proves the Phase 2 recovery path on the present data.

The four suites and their counts match the Phase 2 report exactly: config 26,
deployment 41, platform 16, recovery 7.

## 3. Version audit (P3-004)

| Item                     | Observed                                                                  |
| ------------------------ | ------------------------------------------------------------------------- |
| Image                    | `ghcr.io/activepieces/activepieces:0.95.0`                                |
| Manifest digest          | `sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39` |
| Containers on that image | `ap-app`, `activepieces-worker-1` — same tag, same digest                 |
| Runtime version          | `GET /api/v1/flags` → `CURRENT_VERSION=0.95.0` (Phase 2 evidence)         |

Both Activepieces containers run the identical pinned image. No floating tag is in use.

## 4. Infrastructure inventory (as found)

| Container               | Role                       | Address         | Published               | Memory limit | CPU limit | Restart        | Healthcheck |
| ----------------------- | -------------------------- | --------------- | ----------------------- | ------------ | --------- | -------------- | ----------- |
| `ap-app`                | `AP_CONTAINER_TYPE=APP`    | `10.213.248.10` | `127.0.0.1:8080→80`     | **none**     | **none**  | unless-stopped | yes         |
| `activepieces-worker-1` | `AP_CONTAINER_TYPE=WORKER` | `10.213.248.14` | none                    | **none**     | **none**  | unless-stopped | yes         |
| `ap-postgres`           | PostgreSQL 14 + pgvector   | `10.213.248.12` | `127.0.0.1:55833→5432`  | none         | none      | unless-stopped | yes         |
| `ap-redis`              | queue                      | `10.213.248.13` | `127.0.0.1:56380→6379`  | none         | none      | unless-stopped | yes         |
| `ap-object-storage`     | VersityGW                  | `10.213.248.11` | `127.0.0.1:59001→10000` | none         | none      | unless-stopped | yes         |

Network: single user-defined bridge `activepieces-backend`, subnet `10.213.248.0/24`,
no container on `saas-platform-backend`. Every published port is bound to loopback.

**Gap identified here, before any change:** no container has a memory or CPU limit. Phase 3
must add and _prove_ these (P3-128/129/130, §11 of the brief), which Phase 2 only
documented as a capacity concern.

## 5. Exact-version worker internals (P3-013…P3-016, Workstream 1)

Read from the pinned image itself, not from current online documentation.

### 5.1 The app/worker split already exists

`docker-entrypoint.sh` line 7 defaults `AP_CONTAINER_TYPE` to `WORKER_AND_APP` (app and
worker in one container) and line 33 dispatches:

```
APP)            exec node packages/server/api/dist/src/bootstrap.js
WORKER)         exec node packages/server/worker/dist/src/bootstrap.js
WORKER_AND_APP) AP_CONTAINER_TYPE=APP node .../bootstrap.js &  node .../worker/bootstrap.js &
```

Our deployment already overrides the vendor default: the app container runs **only** the
API, and a separate container runs **only** the worker. So Phase 3 does not have to
introduce the split — it has to prove the split has no hidden embedded worker, then
harden and scale it.

### 5.2 Worker authentication: socket.io handshake with a JWT

`packages/server/worker/src/lib/worker.ts:75-80`:

```ts
socket = io(socketUrl.url, {
  auth: { token: workerToken, workerId, workerGroupId, projectWorker, workerGroupScope },
  path: socketUrl.path,
  transports: ['websocket'],
  reconnection: true,
});
```

`main.ts:11` reads the token with `getOrThrow`, so **the worker process will not start
without `AP_WORKER_TOKEN`**. Job intake and result reporting both ride this authenticated
websocket (`createRpcClient<WorkerToApiContract>`), not Redis.

### 5.3 The token is auto-minted from `AP_JWT_SECRET`

`docker-entrypoint.sh:13-27` — if `AP_WORKER_TOKEN` is empty and `AP_JWT_SECRET` is set,
the entrypoint signs one with the vendor's own code:

```js
jwt.sign({ id: crypto.randomUUID(), type: 'WORKER' }, process.env.AP_JWT_SECRET, {
  expiresIn: '100y',
  keyid: '1',
  algorithm: 'HS256',
  issuer: 'activepieces',
});
```

This is why Phase 2 worked without a token variable in `compose.yaml`.

### 5.4 The worker is stateless — this is the decisive finding

`packages/server/worker/src` contains **no** reference to `redis`, `ioredis`, `pg`,
`S3`, file storage, or `jsonwebtoken` (four targeted greps, all empty). `configs.ts:8-19`
derives its whole control-plane URL from `AP_FRONTEND_URL` when the container is not
`WORKER_AND_APP`.

`AP_ENCRYPTION_KEY` is read **only** under `packages/server/api/src`
(`helper/encryption.ts:73`, `helper/system-validator.ts:266`, one historical migration).
`AP_JWT_SECRET` likewise: only the API validator reads it.

Consequence: a 0.95.0 worker needs `AP_CONTAINER_TYPE`, `AP_FRONTEND_URL`,
`AP_WORKER_TOKEN`, and its execution/sandbox settings — and **nothing else**.

### 5.5 What the worker actually holds today (measured, values never printed)

| Variable                                        | On the worker today                 | Needed per 5.4               |
| ----------------------------------------------- | ----------------------------------- | ---------------------------- |
| `AP_WORKER_TOKEN`                               | unset (auto-minted from JWT secret) | yes — must be explicit       |
| `AP_JWT_SECRET`                                 | set, 64 hex                         | no, if the token is explicit |
| `AP_ENCRYPTION_KEY`                             | set, 32 hex                         | **no**                       |
| `AP_POSTGRES_USERNAME` / `AP_POSTGRES_PASSWORD` | `ap_app` / set, 64                  | **no**                       |
| `AP_REDIS_PASSWORD`                             | set, 64                             | **no**                       |
| `AP_S3_SECRET_ACCESS_KEY`                       | set, 64                             | **no**                       |
| `AP_CONTAINER_TYPE`                             | `WORKER`                            | yes                          |
| `AP_FRONTEND_URL`                               | `http://app`                        | yes                          |
| `AP_WORKER_CONCURRENCY`                         | `1`                                 | yes                          |
| `AP_EXECUTION_MODE`                             | `SANDBOX_CODE_ONLY`                 | yes                          |
| `AP_NETWORK_MODE`                               | `STRICT`                            | yes                          |
| `AP_SSRF_ALLOW_LIST`                            | `10.213.248.10`                     | yes (see §6)                 |

**This is Phase 3's central defect.** The worker inherits `x-activepieces-env` wholesale,
so it holds the JWT signing secret, the connection-encryption key, the database
password, the Redis password, and the object-storage secret — none of which its own code
reads. A compromised worker container would hand an attacker the ability to forge user
sessions (JWT secret) and decrypt every stored connection (encryption key). The brief's
P3-024/025/026 and Gate G require this be fixed at the correct boundary rather than
tolerated.

### 5.6 Graceful shutdown path exists

`main.ts` handles `SIGTERM`: `worker.stop()` → RPC `beginShutdown()` → bounded
`forceExitAfterMs` → `process.exit(0)`, with a forced exit if the grace period lapses.
`worker.ts:150-162` sends `beginShutdown` and warns (not dies) if the app cannot be told.
This is the version's supported drain mechanism and the basis for P3-045/046.

### 5.7 Worker health server

`main.ts:30` starts an HTTP health server **only** when `AP_CONTAINER_TYPE=WORKER`
(`withHealthServer: containerType === 'WORKER'`). That is an in-container readiness
signal distinct from the socket connection — usable for P3-014/028 instead of guessing
from process liveness.

## 6. The Phase 2 network/SSRF regression, re-analysed (brief §4.5)

The brief asks eight specific questions. Answered from the code and logs:

| Question                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which process makes the callback?     | The **worker process** (`packages/server/worker`), not the API and not user code: it (a) opens a socket.io websocket to the app and (b) calls `${apiUrl}v1/health` as a liveness probe (`worker.ts:550`).                                                                                                                                                                                                  |
| Which URL?                            | `AP_FRONTEND_URL=http://app` → `http://app/api/` and `http://app/api/socket.io`. `app` resolves to `10.213.248.10`.                                                                                                                                                                                                                                                                                        |
| Which boundary blocked it?            | The **in-process egress guard running inside the worker process**, because flow execution and progress flushing share that process. It is _not_ the app's server-side filter and _not_ Docker policy. Evidence: `[TypeError: fetch failed] { [cause]: Fs [SSRFBlockedError] }` and `[Progress] Snapshot flush failed` in the worker log while the app stayed healthy.                                      |
| Which change fixed it?                | A pinned subnet `10.213.248.0/24` with static addresses and `AP_SSRF_ALLOW_LIST=10.213.248.10` — the app only.                                                                                                                                                                                                                                                                                             |
| Is the fix too broad?                 | No broad CIDR was added: the entry is a single host, `/32` equivalent, and `validate-config.mjs` rejects anything wider than `/29` and rejects `STRICT` with an empty list.                                                                                                                                                                                                                                |
| Does it widen user-code reach?        | **Only for piece HTTP traffic, not for Code steps.** Phase 2 measured that a Code step doing `fetch()` is denied by the Deno sandbox outright ("Requires net access to …") before the SSRF guard is consulted. The exposure is therefore: a step using an HTTP-capable _piece_ can reach `10.213.248.10` on any port. Phase 3 must measure and document this precisely (P3-119/120) rather than assert it. |
| Does it expose the admin UI publicly? | No. The exemption is a private Docker address reachable only from inside `activepieces-backend`; the app's public exposure is still only `127.0.0.1:8080`.                                                                                                                                                                                                                                                 |
| Residual risk                         | The exemption is address-based: change the subnet and every run fails again; and the control plane and untrusted flow egress share the worker's network namespace, so they cannot be fully separated in this version without an approved architecture decision. Recorded as a Phase 3 ADR (ADR-008) with the measured exposure.                                                                            |

## 7. External prerequisites: what is missing (P3-012)

| Prerequisite                                        | Status                                                        | Consequence                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Staging hostname / DNS edit permission              | **Not supplied**                                              | Gate E cannot pass                                                             |
| Cloud account / deployment credentials              | **Not supplied**                                              | No staging deployment                                                          |
| TLS certificate / ACME permission for a real domain | **Not supplied**                                              | No trusted public certificate                                                  |
| Git remote + CI provider                            | **Not supplied** (no remotes configured)                      | P3-178 BLOCKED                                                                 |
| Alert notification destination (email/Slack)        | **Not supplied**                                              | Alerts are implemented as machine-readable checks, not delivered notifications |
| Commercial Activepieces entitlement                 | **Not supplied** (free plan, measured `402 FEATURE_DISABLED`) | No second project, no worker groups                                            |

Per the brief this is a **BLOCKED** outcome for the affected gates, not a failure to
improvise around. Local work that does not need these is still fully delivered: the
webhook→run→worker path can be proven end-to-end over loopback through a real reverse
proxy, and only the "external client + trusted public certificate" part is blocked.

Schedule triggers (Gate F) do **not** require public ingress, so that gate remains
genuinely testable.

## 8. Stop-condition assessment (brief §22)

| Condition                                                 | Status                                                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------ |
| Version not 0.95.0 / digest unknown                       | Clear — pinned and verified                                              |
| Phase 2 baseline regressed, cause unknown                 | Clear — 90/90 green before changes                                       |
| Callbacks only work after broad private allow-listing     | Clear — single-host entry, validated to reject wide ranges               |
| Only way to execute code is disabling the sandbox         | Clear — `SANDBOX_CODE_ONLY` verified in Phase 2 and re-tested in Phase 3 |
| Worker requires unnecessary DB/Redis/S3 admin credentials | **PRESENT — this is the defect Phase 3 fixes**                           |
| Needs privileged containers without approved isolation    | Clear — no such need yet identified                                      |
| Public ingress would expose data/control ports            | Clear so far — design restricts to the app only                          |
| DNS/cert/cloud credentials missing                        | **PRESENT — Gate E will be BLOCKED**                                     |
| License blocks required capability                        | Not blocking Phase 3 (worker groups are optional)                        |
| Tests could cause real external side effects              | Controlled — synthetic payloads only                                     |
| No safe rollback for a version/data change                | Clear — no version or schema change planned                              |

Two stop conditions are live: the unnecessary worker credentials (fixable now, so I
proceed) and the missing ingress prerequisites (not fixable without the owner, so Gate E
will be reported BLOCKED with the exact owner action).

## 9. Phase 3 plan derived from this audit

| #   | Work item                                                                                                                      | Driven by            |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| 1   | Give the worker an explicit `AP_WORKER_TOKEN` and strip every credential its source does not read; prove a flow still executes | §5.4, P3-024/025/026 |
| 2   | Add CPU/memory/PID limits and verify enforcement                                                                               | §4 gap, P3-128…131   |
| 3   | Worker health/readiness from the in-container health server plus the app's worker registry                                     | §5.7, P3-014/015/028 |
| 4   | Scale workers 1→2→N, prove slot increase and queue drain; script scale/drain                                                   | P3-041…044, Gate C   |
| 5   | Queue depth/age observability from Redis (read-only) and alert thresholds from measurement                                     | P3-055…070, Gate D   |
| 6   | Reverse proxy + TLS locally; prove webhook→run→worker end-to-end; external/TLS part BLOCKED                                    | P3-071…088, Gate E   |
| 7   | Schedule trigger with real runs, restart, timezone, DST via controlled time                                                    | P3-089…102, Gate F   |
| 8   | Sandbox/egress regression + adversarial HTTP-piece test against the allow-listed control plane                                 | P3-103…122, Gate G   |
| 9   | Fault injection: worker kill, app stop, Redis restart, timeout; document exact replay semantics                                | P3-137…154           |
| 10  | Metrics, alerts, log redaction with canary secrets, correlation                                                                | P3-155…166, Gate H   |
| 11  | Benchmarks with honest sample sizes; manual scale procedure documented instead of autoscaling                                  | P3-167…174           |
| 12  | Docs, 180-ID test matrix, ADR-007…010, completion report                                                                       | §20, §21             |

Phase 4 is not started at any point in this plan.
