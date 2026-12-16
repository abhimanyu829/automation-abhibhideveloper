# ADR-010 — Size the tier from measurement, and cap it

- **Status:** Accepted
- **Date:** 2026-12-15
- **Phase:** 3
- **Evidence:** `docs/phase-3/capacity-and-benchmark.md`, `tests/workers/lifecycle.test.ts`
- **Related:** ADR-007 (topology), ADR-009 (ingress)

## Context

Phase 2 ran every container with no CPU, memory, process or file-descriptor
limit. That is not a performance problem, it is a blast-radius problem: one
runaway sandbox could consume the host and take down the app, the database and
whatever else is on the machine.

Three facts determine the sizing, and all three were measured rather than
assumed:

1. **Host capacity.** The constraint is the Docker engine, not the physical
   machine: `docker info` reports **6 CPUs and 7.756 GiB** for the engine, while the
   physical host has 12 logical CPUs and 15.74 GiB. Planning against the physical
   host would overstate capacity by a factor of two. The engine also runs this
   project's own SaaS stack and unrelated services (~211 MiB measured), so the
   container tier does not have the engine to itself.
2. **Sandbox ceiling.** `AP_SANDBOX_MEMORY_LIMIT` is denominated in **KB**, not
   bytes; the pinned release throws when given a non-integer-in-KB value. The
   configured `1048576` is 1 GiB, and it bounds one executing flow, not the whole
   worker.
3. **Measured idle use.** app 986.8 MiB, worker 525.6 MiB, postgres 210.9 MiB,
   redis 9.5 MiB, object storage 15.5 MiB — about 1.75 GiB for the whole stack
   (full table in `capacity-and-benchmark.md` §2).

A worker therefore needs roughly 350–400 MiB of process plus room for a 1 GiB
sandbox: about 1.4 GiB of real headroom per replica. A 2 GiB container limit is
the smallest round number that fits without putting the sandbox into its OOM path
during normal operation.

## Decision

1. Give every container an explicit CPU, memory, pids and open-file budget:

   | Service        | Memory | CPUs | pids | nofile |
   | -------------- | ------ | ---- | ---- | ------ |
   | app            | 2g     | 2.0  | 4096 | 65536  |
   | worker         | 2g     | 1.0  | 1024 | 65536  |
   | postgres       | 1g     | 1.0  | 512  | —      |
   | redis          | 384m   | 0.5  | 256  | —      |
   | object storage | 256m   | 0.5  | 256  | —      |

2. Keep `AP_WORKER_CONCURRENCY=1`. Slots are the product of replicas and
   concurrency, and concurrency above one means two sandboxes in one container,
   which the 2 GiB limit cannot hold. Scale replicas, not concurrency.
3. Cap the local tier at **3 worker replicas** (`scripts/worker-scale.mjs`
   refuses 4 and refuses 0), and treat 3 as a _test_ ceiling rather than a
   production recommendation.
4. Treat **2 replicas** as the safe tested maximum on this host, and document the
   overcommit rather than pretending it does not exist.

## The arithmetic, stated plainly

```
slots = replicas × AP_WORKER_CONCURRENCY
      = replicas × 1

host memory budget for containers  ≈ 5.5 GiB usable after OS, SaaS stack, postiz
one worker  (process + sandbox headroom) ≈ 1.4 GiB
safe replicas = floor(5.5 / 1.4) ≈ 3  (test ceiling)
recommended   = 2                     (leaves ~2.7 GiB for app + postgres + redis)
```

At 2 replicas the tier can execute **2 flows concurrently** and one more can be
queued per worker slot while waiting. At 3 replicas the host is oversubscribed:
it will work, and it will also be the first thing to be OOM-killed if anything
else on the machine grows.

## Rejected alternatives

| Option                                                   | Why rejected                                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Leave containers unbounded (Phase 2 state)               | One runaway sandbox can take the whole host down; this was a real Phase 2 gap                                |
| Raise `AP_WORKER_CONCURRENCY` instead of adding replicas | Two sandboxes share one 2 GiB limit; OOM kills the worker mid-run                                            |
| Set the sandbox limit to 512 MiB to fit more replicas    | Silently breaks legitimate memory-heavier flows; the sandbox limit is a product guarantee, not a tuning knob |
| Scale to 6 replicas because the host has 6 CPUs          | CPUs are not the constraint — memory is, by a factor of four                                                 |
| Rely on Docker to enforce parts of this                  | Explicit, per-service values are reviewable; ambient defaults are not                                        |

## Consequences

**Positive**

- No single run can exhaust the host; a memory-hungry flow is killed by its own
  sandbox limit instead of triggering a host-wide OOM.
- Slot count is now an arithmetic statement in the test suite
  (`P3-015`, `P3-041`, `P3-042`, `P3-043`) rather than an assumption.
- The rolling-scale test (1→2→3→1) proves the documented limits are real, not
  aspirational.

**Negative / accepted risks**

- Throughput on this host is small: two concurrent executions. Any benchmarking
  claim is bounded by that, and `capacity-and-benchmark.md` reports sample sizes
  rather than inventing a rate.
- The 3-replica ceiling is host-specific. Moving to a larger host means
  re-measuring, not re-reading this ADR.
- `pids_limit` on the worker (1024) is deliberately modest; a piece that spawns
  many processes would hit it. That failure mode is documented in
  `failure-recovery.md` so it is not mistaken for a piece bug.
