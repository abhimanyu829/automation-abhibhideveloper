# Worker topology

Pinned release: Activepieces **0.95.0**
(`ghcr.io/activepieces/activepieces:0.95.0`, digest
`sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`).

This document describes the execution tier as it is actually configured in
`infra/activepieces/compose.yaml`, and states for each claim how it was verified.
Nothing here is copied from a newer release's documentation.

Related decisions: **ADR-007** (role separation, least privilege), **ADR-008**
(callback boundary), **ADR-010** (capacity).

---

## 1. Role separation

One image, two roles, selected by `AP_CONTAINER_TYPE`:

| Role            | Service  | `AP_CONTAINER_TYPE` | Entrypoint path  | Responsibility                                                                       |
| --------------- | -------- | ------------------- | ---------------- | ------------------------------------------------------------------------------------ |
| Control plane   | `app`    | `APP`               | API bootstrap    | HTTP API, auth, flow storage, queue ownership, webhook ingress, scheduling decisions |
| Execution plane | `worker` | `WORKER`            | worker bootstrap | Accepts jobs over socket.io, runs steps in sandboxes, reports progress               |

The vendor entrypoint defaults `AP_CONTAINER_TYPE` to `WORKER_AND_APP`. That
default is never used here: a single container holding both roles would put the
credentials from ADR-007 into the code-execution tier and prevent independent
scaling.

The worker starts only when `AP_CONTAINER_TYPE=WORKER`, because that is the
condition under which the release runs its own health server
(`withHealthServer`). This was measured, not assumed — see §4.

## 2. What the worker is, precisely

Verified by reading `packages/server/worker` inside the pinned image:

- **Stateless.** No reference to `pg`, `ioredis`, `redis`, `@aws-sdk`, file
  storage or `jsonwebtoken`. The worker holds no durable state, writes no
  database row, and reads no queue key.
- **Push-based.** The app owns the BullMQ queue and pushes a job to a connected
  worker over socket.io (`transports: ['websocket']`). The worker does not poll
  for work.
- **Two outbound channels only:** the socket to `AP_FRONTEND_URL`, and HTTP
  `${AP_FRONTEND_URL}/api/` for progress reporting and job completion.
- **Authenticated by a pre-signed principal.** `main.ts` reads
  `AP_WORKER_TOKEN`; the app verifies it during the handshake with
  `accessTokenManager.verifyPrincipal(socket.handshake.auth.token)`.

Because the worker is stateless, adding or losing one is not a data event — it is
a capacity event. That property is what makes the rolling operations in §6 safe.

## 3. Worker configuration (the entire credential surface)

The worker's Activepieces-owned variables, asserted exactly by
`tests/workers/worker.test.ts` (P3-024):

```
AP_CONTAINER_TYPE=WORKER     AP_ENVIRONMENT            AP_WORKER_CONCURRENCY
AP_FRONTEND_URL=http://app   AP_EDITION                AP_EXECUTION_MODE
AP_WORKER_TOKEN=…            AP_ENGINE_EXECUTABLE_PATH AP_REUSE_SANDBOX
AP_TELEMETRY_ENABLED         AP_SANDBOX_MEMORY_LIMIT   AP_NETWORK_MODE
AP_SSRF_ALLOW_LIST
```

(`AP_DENO_PATH` is also present; it ships in the base image and is not injected by
this deployment.)

Explicitly **absent**, and asserted absent: `AP_POSTGRES_USERNAME`,
`AP_POSTGRES_PASSWORD`, `AP_POSTGRES_SUPERUSER_PASSWORD`, `AP_REDIS_USER`,
`AP_REDIS_PASSWORD`, `AP_S3_ACCESS_KEY_ID`, `AP_S3_SECRET_ACCESS_KEY`,
`AP_ENCRYPTION_KEY`, `AP_JWT_SECRET`.

The reasoning for each omission is in ADR-007 §"Context". The short version: the
worker receives already-decrypted step input, so it needs no encryption key; it
presents a signed identity, so it needs no signing key; it is handed jobs over the
socket, so it needs no queue or database access; the app writes run logs on its
behalf, so it needs no object-storage credentials.

### Token properties (measured)

| Property                 | Value                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- |
| Algorithm                | `HS256`                                                                                 |
| Key id                   | `1`                                                                                     |
| Issuer                   | `activepieces`                                                                          |
| Principal type           | `WORKER`                                                                                |
| Expiry                   | 100 years                                                                               |
| Length as generated      | 250 characters                                                                          |
| Minted by                | `scripts/lib/worker-token.mjs` (same claims as the vendor entrypoint)                   |
| Validated at deploy time | `scripts/validate-config.mjs` (signature **and** claims)                                |
| Rotatable                | `pnpm ap:worker:token --rotate` → rewrites `.env` (mode `0600`), never prints the value |

**Rotation is not revocation.** The app verifies signature and claims and looks up
nothing, so a leaked token remains valid until `AP_JWT_SECRET` changes — which
also invalidates every user session. This limitation is inherited from the pinned
release, is documented in `security-review.md` §Risk register, and is the reason
the worker's credential surface was reduced rather than merely re-scoped.

## 4. Readiness — what "up" means here

Three separate signals, all measured, because Phase 2 proved that "a healthy
container" and "the platform can execute" are different claims:

| Signal                                                                 | What it proves                                                           | How verified                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------- |
| `GET /api/v1/health` → `{"status":"ok"}` on the worker, `AP_PORT` (80) | The worker _process_ is alive and serving its own health endpoint        | `P3-014`                     |
| Container healthcheck status `healthy`                                 | The above, sampled by Docker                                             | compose healthcheck          |
| Presence in `GET /worker-machines` with a fresh `updated` timestamp    | The socket handshake **authenticated**, which a rejected token cannot do | `P3-013`, `P3-015`, `P3-016` |

The third signal is the only one that means the app will actually give this worker
work. Registration with a fresh heartbeat is the readiness condition; the
healthcheck is the liveness condition.

The app's own health endpoint returns `{"status":"Healthy"}` on
`/api/v1/health`; the two differ in shape, which is why the compose healthchecks
are not interchangeable.

## 5. Execution slots

```
slots = Σ over connected workers of their AP_WORKER_CONCURRENCY
```

Measured live by `totalSlots()` (reads `/worker-machines`) and asserted against
replicas × concurrency in `P3-015`, `P3-041`, `P3-042`, `P3-043`.

`AP_WORKER_CONCURRENCY=1` is deliberate. Raising it puts a second sandbox inside a
container whose memory limit is set for one (ADR-010). **Scale replicas, not
concurrency.**

## 6. Lifecycle operations (all exercised by `tests/workers/lifecycle.test.ts`)

| Operation             | Command                        | Verified behaviour                                                              |
| --------------------- | ------------------------------ | ------------------------------------------------------------------------------- |
| Scale up              | `pnpm ap:worker:scale 2`       | New replica registers, health becomes `healthy`, slots double (`P3-042`)        |
| Scale to test ceiling | `pnpm ap:worker:scale 3`       | Three replicas healthy (`P3-043`)                                               |
| Scale down            | `pnpm ap:worker:scale 1`       | Survivor stays registered; slots back to 1 (`P3-044`)                           |
| Refuse overcommit     | `pnpm ap:worker:scale 4`       | Exits non-zero with the reason, no containers created (`P3-052`)                |
| Refuse zero           | `pnpm ap:worker:scale 0`       | Exits non-zero; stopping all workers is a drain, not a scale (`P3-052`)         |
| Drain                 | `docker stop <worker>`         | SIGTERM path runs, container exits `exited`, no partial work claimed (`P3-045`) |
| Restart               | `docker restart <worker>`      | Rejoins the registry with no manual data change (`P3-047`)                      |
| Crash recovery        | kill the worker's node process | `unless-stopped` restarts it; `RestartCount` increments (`P3-050`)              |

### Two distinctions that cost real debugging time

1. **`docker kill` is not a crash.** Docker treats it as manual intervention and
   correctly does _not_ restart the container. To test the restart policy you must
   make the process die on its own — this suite kills the node child inside the
   container.
2. **`kill -9 1` inside a container is a no-op.** PID 1 is `tini`, and the kernel
   does not deliver SIGKILL to a namespace's init from within. Killing the child
   makes `tini` exit with the child's status, which is what Docker acts on.

Both are recorded because an operator writing a future test or runbook will
otherwise re-learn them the hard way.

## 7. Scaling procedure (operator view)

```
pnpm ap:worker:scale          # report current replicas and slots
pnpm ap:worker:scale 2        # add one replica; waits for health, then reports
```

The script never assumes success: it waits for the requested number of containers
to report `(healthy)` and exits non-zero if they do not.

Hard ceiling **3 replicas** on this host; recommended **2**. The arithmetic and
the measurement behind it are in `capacity-and-benchmark.md` and ADR-010.
