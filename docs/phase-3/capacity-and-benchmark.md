# Capacity and benchmark

Measured numbers, with sample sizes and dates. Nothing in this document is an
industry estimate or a vendor claim.

Pinned release: **0.95.0**. Companion: **ADR-010** (sizing decision),
`worker-topology.md` §5 (slot arithmetic).

---

## 1. Host and engine capacity (measured)

| Measurement                                    | Value                          | How                                             |
| ---------------------------------------------- | ------------------------------ | ----------------------------------------------- |
| Physical host                                  | 12 logical CPUs, 15.74 GiB RAM | `Win32_Processor`, `Win32_OperatingSystem`      |
| **Docker engine (VM) — the actual constraint** | **6 CPUs, 7.756 GiB**          | `docker info` → `NCPU=6`, `MemTotal=8328429568` |
| Free RAM on the host at time of measurement    | 2.19 GiB                       | before the stack was counted                    |
| Other stacks sharing the engine                | ~211 MiB (`saas-*`, `postiz*`) | `docker stats`                                  |

The distinction matters operationally: this machine has 12 CPUs and 15.7 GiB, but
containers can only use **6 CPUs and 7.756 GiB**. Capacity planning against the
physical host would be wrong by a factor of two. `docs/phase-3/pre-implementation-audit.md`
used the engine figure, and this document keeps that convention.

## 2. Idle resource use per container (measured)

`docker stats --no-stream`, after the stack settled with one worker:

| Container               | Memory         | Limit             | % of limit | PIDs |
| ----------------------- | -------------- | ----------------- | ---------- | ---- |
| `ap-app`                | 986.8 MiB      | 2 GiB             | 48.2 %     | 12   |
| `activepieces-worker-1` | 525.6 MiB      | 2 GiB             | 25.7 %     | 23   |
| `ap-postgres`           | 210.9 MiB      | 1 GiB             | 20.6 %     | 11   |
| `ap-redis`              | 9.5 MiB        | 384 MiB           | 2.5 %      | 6    |
| `ap-object-storage`     | 15.5 MiB       | 256 MiB           | 6.0 %      | 7    |
| **Total (this stack)**  | **≈ 1.75 GiB** | 5.64 GiB assigned | —          | —    |

Leaves roughly **5.8 GiB** of engine memory for additional workers after other
stacks (~211 MiB) are considered.

## 3. Why the worker cap is 3

```
engine memory                       7.756 GiB
this stack, one worker (measured)    1.75 GiB
other stacks (measured)              0.21 GiB
free for extra workers             ≈ 5.80 GiB

one additional worker at peak  ≈ 0.53 GiB process + 1.0 GiB sandbox headroom
                               ≈ 1.5 GiB

5.80 / 1.5 ≈ 3.8  →  3 replicas is defensible, 4 is not
```

The cap of **3** (enforced by `scripts/worker-scale.mjs`) and the recommendation of
**2** therefore come from measurement, with headroom kept because the app itself
grows under load and a sandbox at its ceiling is a worst case, not a typical one.

`AP_WORKER_CONCURRENCY` stays at **1**: concurrency 2 would put two sandboxes
inside one 2 GiB container, which the arithmetic above rules out.

## 4. Execution latency (measured)

Single Code step, `POST /sample-data/test-step` path, worker warm:

| Metric                                      | Value      | Sample                                                  |
| ------------------------------------------- | ---------- | ------------------------------------------------------- |
| Step duration (trivial Code step)           | 104–231 ms | 5 runs in the Phase 3 suites                            |
| Webhook request → HTTP `200` (enqueue only) | 105 ms     | 1 measured (P3-077)                                     |
| Webhook request → run settled               | 3.3 s      | P3-077/079, end-to-end including polling granularity    |
| Publish → first scheduled run settled       | **73 s**   | P3-089 (expected: 1-minute trigger + 5 s poll interval) |
| Run duration cap observed                   | < 1 s      | all Phase 3 runs                                        |

Over six repeated deliveries on one worker (P3-167, run E4), end-to-end settle took
a **median of 2.1 s** (min 2.1 s, max 2.2 s) — flat, which is what a queue that is
not accumulating work looks like. Run durations read from the runs themselves
(`finishTime - startTime`) were 0.2 s for a single-step flow and 0.9 s for the same
flow with two extra CPU-burning steps (P3-168). Reading durations from the records
rather than from wall-clock is deliberate: a five-second poll interval hides a
sub-second difference, and the first version of that test failed for exactly that
reason.

Four simultaneous flows across two workers settled in 4.6 s (P3-169). Six deliveries
on a single slot drained in 4.9 s (P3-170). Peak worker CPU during the load window
was 31% — at this size the worker is waiting on I/O, not burning CPU.

These are small-sample numbers from a workstation, quoted as observations rather
than as SLA inputs. The scheduling figure is the important one: it confirms the
trigger is polling-based with a one-minute floor, so "exactly on the minute" is
not a behaviour this deployment has.

## 5. Throughput (measured, small sample)

| Scenario                               | Offered      | Accepted  | Executed       | Notes                                |
| -------------------------------------- | ------------ | --------- | -------------- | ------------------------------------ |
| Webhook burst, 1 worker, concurrency 1 | 6 concurrent | 6 × `200` | 6 settled runs | P3-084; no accepted request was lost |
| Webhook burst, 1 worker, concurrency 1 | 8 concurrent | 8 × `200` | 8 settled runs | P3-063; worker memory stayed bounded |
| 4 concurrent flows, 2 workers          | 4 concurrent | 4 × `200` | 4 settled runs | P3-169; ~2.9 s wall clock            |
| 5 sequential deliveries, 1 slot        | 5            | 5 × `200` | 5 settled runs | P3-057; drained with no intervention |
| Sustained load at production scale     | —            | —         | —              | **NOT RUN** — see §6                 |

With concurrency 1, a burst is serialized by the worker: requests are accepted
immediately (queued) and executed one at a time. That is the designed behaviour —
webhook ingress is asynchronous precisely so a client is not held for execution
time.

**Measured from the queue suite (P3-058).** Queue wait is the gap between a delivery
being accepted and its run starting. On a single slot with four deliveries, the last
delivery waited more than a second for the slot — and that wait is read from the
persisted run records, so it is reproducible rather than caught by luck.

**A note on which number to trust.** BullMQ's own `:active` list is not a count of
running flows: 0.95.0 marks a job active when the dispatcher hands it to a worker's
socket, so three jobs can be "active" with one slot. Concurrency assertions
therefore read run statuses, and an operator reading the queue should do the same
(`observability.md` §4).

## 6. Not benchmarked, and why

| Claim that would need a benchmark             | Why it is absent                                                                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Requests/second at saturation                 | Requires a load generator and a stable host for tens of minutes; this workstation also runs other stacks, so the number would describe contention, not capacity |
| p95/p99 execution latency                     | Sample sizes here (single digits) cannot support percentiles honestly                                                                                           |
| Memory growth over days                       | Would require a multi-day run                                                                                                                                   |
| Concurrent-flow scaling curve (1→2→3 workers) | Slot counts, health and single-flow execution were verified at 1, 2 and 3 replicas (P3-041…043, P3-173); throughput at each level was not measured              |
| Behaviour under sustained queue saturation    | Deliberately not forced: filling the queue on a shared workstation risks OOM-killing unrelated stacks                                                           |

Any of these would be valuable. Presenting an invented rate would not be.

## 7. Practical guidance

| Situation                | Guidance                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Default deployment       | 1 worker is enough for interactive use and validation                                                      |
| Small production use     | 2 workers (recommended maximum on this engine size)                                                        |
| Load testing             | 3 workers, then scale back — the host is oversubscribed at 3                                               |
| Long flows, many of them | Raise the _worker count_, never `AP_WORKER_CONCURRENCY`                                                    |
| Memory-hungry flows      | Raise `AP_SANDBOX_MEMORY_LIMIT` (in KB) and lower the worker count; do not raise the container limit alone |
| Bigger machine           | Re-measure §1 and §3, then update ADR-010 — the cap is host-specific                                       |

## 8. How to reproduce

```bash
docker info --format 'CPUs={{.NCPU}} MemTotal={{.MemTotal}}'
docker stats --no-stream --format '{{.Name}}\t{{.MemUsage}}\t{{.PIDs}}'
pnpm ap:worker:scale 2 && pnpm ap:queue --watch
```

`pnpm ap:queue --watch` is the closest thing this deployment has to a load
dashboard: it shows waiting/active/delayed plus the age of the oldest waiting job,
which is the number that actually indicates saturation.
