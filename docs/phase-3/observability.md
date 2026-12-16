# Observability

What this deployment can actually tell you when something is wrong, how to read
it, and — just as importantly — what it cannot tell you.

Pinned release: **0.95.0**. Companion: `failure-recovery.md`, ADR-008.

---

## 1. The three signals that matter, in order

| Signal                                              | Where                                                        | Proves                                                             |
| --------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| A settled **run** with a step output                | `GET /api/v1/flow-runs/{id}`, log artifact in object storage | The platform executed work                                         |
| **Worker registry** (`GET /api/v1/worker-machines`) | app API                                                      | A worker completed an authenticated handshake and can receive jobs |
| **Queue counters**                                  | Redis, read-only                                             | Work is waiting, running, or stuck                                 |

Everything else — container health, HTTP health endpoints, a loaded UI, a
non-empty queue — is a liveness signal. Phase 2 established, at cost, that all of
them can be green while every run fails (ADR-008).

## 2. Log sources

| Source   | Command                 | Notable content                                                      |
| -------- | ----------------------- | -------------------------------------------------------------------- |
| App      | `pnpm ap:logs app`      | Requests, queue dispatch, worker connect/disconnect, trigger polling |
| Worker   | `pnpm ap:logs worker`   | Socket connection, settings load, poll loops, per-job execution      |
| Postgres | `pnpm ap:logs postgres` | Connection and slow-query evidence                                   |
| Redis    | `pnpm ap:logs redis`    | Persistence and memory warnings                                      |

Worker log lines that are worth knowing (measured):

```
Connected to API server via Socket.IO     ← handshake authenticated
Worker settings loaded                    ← concurrency/sandbox settings applied
Starting poll loops  {"concurrency":1}    ← ready to receive jobs
```

The app's view of the same event is a worker appearing in `/worker-machines`.

## 3. Limit and failure signatures

| Signature in a run log                       | Meaning                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `Requires net access to <host>`              | Sandbox denied network from a Code step (expected; Code steps have no network) |
| `Requires read access to <path>`             | Sandbox denied filesystem access (expected)                                    |
| `Requires env access`                        | Sandbox denied environment access (expected)                                   |
| `INTERNAL_ERROR` with a blocked callback URL | SSRF allow-list missing the app host — ADR-008 §"trap"                         |
| Step duration near the flow timeout          | Timeout limit, not a piece bug                                                 |
| Exit 137 / worker restart during a run       | Memory limit or OOM kill — `failure-recovery.md` row 12                        |

## 4. Redaction rules

These are enforced by how the tooling is written, not by trust:

1. **Never read a secret value.** Worker audits read environment _names_ only
   (`workerEnvAudit` slices each entry at its first `=`), so a failing audit cannot
   print a credential.
2. **Never print a token.** `scripts/worker-token.mjs` reports character length
   and claim summary only; `--rotate` writes to `.env` without echoing it.
3. **Assert absence, don't assume it.** `P3-020` greps the worker log for the token
   and for its claim segment and fails if either appears.
4. **Queue inspection is read-only and structural.** `queueCounters()` uses
   `SCAN`, `TYPE`, `LLEN`, `ZCARD`, `ZRANGE` — never a mutating command — and
   reports counts and ages, not job payloads or ids.
5. **Log excerpts in reports are synthetic.** Every payload in the test suite is
   generated filler; no tenant data exists in this environment.

## 4a. Readiness is not health

`/api/v1/health` answering `{"status":"Healthy"}` means the app process is serving.
It does not mean the app can create a flow: on a fresh volume the piece registry
syncs asynchronously afterwards (measured at ~2000 metadata rows and still
advancing tens of minutes into a rebuild). Until a piece has landed, anything that
references it returns HTTP 404 `piece_metadata_not_found`.

So readiness for trigger-based work has two parts:

| Signal                                                | Proves                                     |
| ----------------------------------------------------- | ------------------------------------------ |
| `/api/v1/health`                                      | the app is up and its dependencies answer  |
| `GET /api/v1/pieces/<name>?projectId=…` returning 200 | the triggers a tenant needs can be created |

The second one is what a readiness probe should gate traffic on. Tests use
`waitForPiece()` for the same reason; a probe that only checks the first is how a
deployment ends up serving 404s while reporting healthy.

## 5. Queue observability

`queueCounters()` (see `tests/activepieces/support/execution.ts`) reports, per
queue key prefix:

| Counter              | Meaning                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `waiting`            | Accepted work sitting in `:wait`/`:paused`                                                           |
| `active`             | Jobs the queue has handed over — **not** a count of running flows (see below)                        |
| `delayed`            | Work parked for later, either scheduled or awaiting a slot                                           |
| `failed`             | Permanently failed jobs                                                                              |
| `completed`          | Finished jobs                                                                                        |
| `oldestWaitingAgeMs` | How far past due the oldest parked job is — the honest backlog-latency number                        |
| `keysScanned`        | Guard that the scan actually saw keys (a zero here is an instrumentation failure, not an idle queue) |

**Why age and not depth:** depth alone cannot distinguish "busy" from "stuck". A
queue with 4 waiting jobs that are 2 ms old is healthy; a queue with 1 waiting job
that is 40 minutes old is broken. Alert on age.

**`active` is a trap, measured:** with one worker at `AP_WORKER_CONCURRENCY=1` and
three deliveries in flight, `bull:*:active` held three entries. 0.95.0 marks a job
active when the dispatcher hands it to a worker's socket, before any engine runs it.
Do not compute concurrency, saturation or cost from `active`.

Two readings, two questions:

| Question                                     | Read                                                                                   |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| "How many flows are actually executing?"     | run statuses (`RUNNING`) via the API — `runQueueSnapshot()` in the test support module |
| "How much work is parked, and for how long?" | `queue-status.mjs` (Redis, read-only)                                                  |

**Backlog lives in `:delayed`, measured.** Activepieces parks a run that is waiting
for a free slot in the delayed set, so `waiting` alone reads zero on a backed-up
system. The age computation therefore treats a delayed entry that is already due as
backlog and ignores entries dated in the future (a poller's next tick), which is why
an idle deployment does not report a five-minute backlog.

## 6. Correlating a request to its execution

There is no single trace id that spans client → app → queue → worker in this
release. Correlation is done by (flow id, run id, time window):

1. Client request → note the flow id and the wall-clock time.
2. `GET /flow-runs?flowId=…&projectId=…` → the run created after that time; take
   its `id`.
3. `GET /flow-runs/{id}` → step statuses and outputs; `logsFileId` → the full log.
4. Worker log around that window → the execution line.

This is honest but manual. A request id propagated into the job payload would make
step 4 a lookup instead of a time-window search; that is recorded as a limitation
below rather than glossed over.

## 7. What this deployment does not have

Recorded so that nobody mistakes absence for coverage:

| Missing                            | Impact                                   | Path to obtain                                       |
| ---------------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| Metrics endpoint (Prometheus/OTel) | No time-series, no dashboards, no trend  | Requires an observability backend the owner supplies |
| Alert routing                      | Nothing pages anyone                     | Needs a destination (ADR: owner-supplied)            |
| Distributed tracing                | Correlation is manual                    | Would need instrumentation in the pinned release     |
| Log aggregation                    | Logs live on the host, rotated by Docker | Needs a log shipper                                  |
| Long-retention run history         | Bounded by application settings          | See `capacity-and-benchmark.md`                      |

The local scripts (`worker-health`, `queue-status`) are the substitute: they make
the three signals in §1 cheap to check manually or from a scheduled job, and they
are the same code the test suite asserts against, so a green script and a green
test cannot disagree.
