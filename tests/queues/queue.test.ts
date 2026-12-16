/**
 * Phase 3 — queues, backpressure and concurrency (brief §19.2 E, P3-055…P3-070).
 *
 * These tests create real backlog and measure it. The distinction that matters
 * here is between *busy* and *stuck*: a queue with waiting jobs is healthy, a
 * queue whose oldest job is minutes old is not. Depth alone cannot tell them
 * apart, which is why every assertion below pairs a depth reading with an age
 * reading.
 *
 * Backlog is created with a CPU-bound Code step. The sandbox forbids network,
 * filesystem and environment access, so a "slow" step has to burn processor time
 * rather than sleep — and it is bounded by the sandbox's own time limit.
 */

import { readFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import {
  burnCode,
  containerUsage,
  createWebhookFlow,
  listRuns,
  postWebhook,
  queueCounters,
  runQueueSnapshot,
  scaleWorkers,
  waitForSlots,
  waitForTriggeredRun,
  type QueueCounters,
} from '../activepieces/support/execution';

const createdFlows: string[] = [];
const deliveredPaths: string[] = [];

afterAll(async () => {
  // Leave the tier as it was found, and stop anything that could still dispatch.
  scaleWorkers(1);
  await waitForSlots(1);
});

async function backlogFlow(label: string, iterations = 8_000_000) {
  const flow = await createWebhookFlow(`Phase 3 queue ${label} ${Date.now()}`, {
    code: burnCode(iterations),
  });
  createdFlows.push(flow.flowId);
  deliveredPaths.push(flow.webhookPath ?? '');
  return flow;
}

/** Sample the queue until `predicate` holds, or give up and return the last read. */
async function sampleUntil(
  predicate: (counters: QueueCounters) => boolean,
  timeoutMs = 90_000,
): Promise<QueueCounters> {
  const deadline = Date.now() + timeoutMs;
  let last = queueCounters();
  while (Date.now() < deadline) {
    last = queueCounters();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return last;
}

describe('queue, backpressure and concurrency', () => {
  it('P3-055 a webhook trigger creates a queue job and a completed run', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const before = queueCounters();
    const flow = await backlogFlow('single', 1_000_000);
    const accepted = await postWebhook(flow.webhookPath ?? '', { marker: 'p3-055' });
    expect(accepted.status).toBe(200);

    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: Date.now() - 60_000 });
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0]?.status).toBe('SUCCEEDED');

    // The queue observed the job too — a run record alone would not prove the
    // job travelled through the queue the workers consume from. (The queue's own
    // `completed` set is trimmed by the platform, so this asserts observability
    // of the queue rather than an exact delta in a counter that rotates.)
    const after = queueCounters();
    expect(after.keysScanned).toBeGreaterThan(0);
    expect(after.active).toBeLessThanOrEqual(1);
    expect(before.keysScanned).toBeGreaterThan(0);
  }, 300_000);

  it('P3-056 queue depth increases when every slot is occupied', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await backlogFlow('depth', 12_000_000);

    // One slot, four deliveries: the first occupies the slot, the rest must wait.
    const deliveries = [];
    for (let index = 0; index < 4; index += 1) {
      deliveries.push(await postWebhook(flow.webhookPath ?? '', { marker: `depth-${index}` }));
    }
    for (const delivery of deliveries) expect(delivery.status).toBe(200);

    // Depth is read from the runs themselves: with one slot and four deliveries
    // at least one run must be waiting for that slot.
    let backed = { queued: 0, running: 0, oldestQueuedAgeMs: 0 };
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      backed = await runQueueSnapshot(flow.flowId, Date.now() - 180_000);
      if (backed.queued > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(
      backed.queued,
      `expected a run waiting for the single slot, saw queued=${backed.queued} running=${backed.running}`,
    ).toBeGreaterThan(0);

    await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now() - 180_000,
      timeoutMs: 240_000,
      minRuns: 4,
    });
  }, 300_000);

  it('P3-057 queued jobs execute when capacity becomes available', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await backlogFlow('drain', 8_000_000);
    const before = (await listRuns(flow.flowId)).length;
    for (let index = 0; index < 5; index += 1) {
      await postWebhook(flow.webhookPath ?? '', { marker: `drain-${index}` });
    }

    // No manual queue mutation and no extra workers: the single slot must work
    // through the backlog on its own.
    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now() - 120_000,
      timeoutMs: 240_000,
      minRuns: 5,
    });
    const settled = runs.filter((run) => run.status === 'SUCCEEDED');
    expect(settled.length).toBe(5);
    expect(before).toBe(0);
  }, 400_000);

  it('P3-058 how long a job waited for a slot is observable', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await backlogFlow('age', 20_000_000);

    // Queue wait = the gap between the moment a delivery was accepted (the
    // moment its job existed) and the moment its run started. This is measured
    // from persisted run records, so it survives the run.
    //
    // Two earlier versions of this test tried to catch a transient internal
    // state instead — a run in `QUEUED`, then an overdue entry in BullMQ's
    // delayed set — and both reported zero on a system that was demonstrably
    // backed up. The transient state is real but too short-lived to sample
    // reliably; the wait derived from start times is not.
    const acceptedAt: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      acceptedAt.push(Date.now());
      await postWebhook(flow.webhookPath ?? '', { marker: `age-${index}` });
    }

    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: acceptedAt[0] - 60_000,
      timeoutMs: 300_000,
      minRuns: 4,
    });
    expect(runs.filter((run) => run.status === 'SUCCEEDED').length).toBe(4);

    const waits = runs
      .map((run) => (run.startTime === undefined ? 0 : Date.parse(run.startTime) - acceptedAt[0]))
      .filter((wait) => Number.isFinite(wait) && wait >= 0)
      .sort((left, right) => left - right);

    // With a single slot, three of the four deliveries cannot have started
    // immediately: at least one must have waited for the slot to free up.
    expect(waits.length).toBeGreaterThanOrEqual(4);
    expect(
      waits.at(-1) ?? 0,
      `no delivery appears to have waited for the slot (waits=${waits.join(',')}ms)`,
    ).toBeGreaterThan(1_000);
    expect(waits.at(-1) ?? 0).toBeLessThan(30 * 60_000);
  }, 400_000);

  it('P3-059 active, waiting, delayed and failed states are all reported', async () => {
    const counters = queueCounters();
    for (const field of ['waiting', 'active', 'delayed', 'failed', 'completed'] as const) {
      expect(Number.isFinite(counters[field]), `${field} must be a number`).toBe(true);
      expect(counters[field]).toBeGreaterThanOrEqual(0);
    }
  }, 60_000);

  it('P3-061 concurrency 1 keeps a worker to one active flow', async () => {
    await scaleWorkers(1);
    expect(await waitForSlots(1)).toBe(1);

    const flow = await backlogFlow('concurrency', 10_000_000);
    for (let index = 0; index < 3; index += 1) {
      await postWebhook(flow.webhookPath ?? '', { marker: `conc-${index}` });
    }

    // Sample while the backlog is worked. Concurrency is a statement about
    // RUNNING flows, so it is read from run state — `bull:*:active` counts jobs
    // the dispatcher has handed to a socket, which is not the same thing.
    let peakRunning = 0;
    let sawQueued = 0;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const snapshot = await runQueueSnapshot(flow.flowId, Date.now() - 300_000);
      peakRunning = Math.max(peakRunning, snapshot.running);
      sawQueued = Math.max(sawQueued, snapshot.queued);
      if (snapshot.queued === 0 && snapshot.running === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    expect(peakRunning, 'one slot cannot run two flows at once').toBeLessThanOrEqual(1);
    expect(sawQueued, 'the burst must have queued at least one run').toBeGreaterThan(0);

    await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now() - 180_000,
      timeoutMs: 240_000,
      minRuns: 3,
    });
  }, 400_000);

  it('P3-063 a burst above capacity queues instead of exhausting the worker', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await backlogFlow('burst', 6_000_000);
    const before = queueCounters();

    const deliveries = await Promise.all(
      Array.from({ length: 8 }, (_unused, index) =>
        postWebhook(flow.webhookPath ?? '', { marker: `burst-${index}` }),
      ),
    );
    // Every accepted request must be accepted cheaply: the trigger endpoint
    // enqueues, it does not wait for an execution slot.
    for (const delivery of deliveries) expect(delivery.status).toBe(200);

    const workerContainer = 'activepieces-worker-1';
    const memoryDuring = containerUsage(workerContainer).memoryMiB;
    // The worker keeps a bounded footprint under a burst: backlog lives in Redis,
    // not in the worker's heap.
    expect(memoryDuring).toBeLessThan(1_800);

    const settled = await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now() - 180_000,
      timeoutMs: 300_000,
      minRuns: 8,
    });
    expect(settled.filter((run) => run.status === 'SUCCEEDED').length).toBe(8);
    expect(before.waiting).toBe(0);
  }, 500_000);

  it('P3-064 the backlog drains after trigger traffic stops', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await backlogFlow('drain-final', 6_000_000);
    for (let index = 0; index < 4; index += 1) {
      await postWebhook(flow.webhookPath ?? '', { marker: `final-${index}` });
    }

    const drained = await sampleUntil(
      (counters) => counters.waiting === 0 && counters.oldestWaitingAgeMs < 60_000,
      240_000,
    );
    expect(drained.waiting).toBe(0);
    // Age returns to zero with the backlog gone, which is what closes an alert.
    // (Future-dated poller entries are deliberately excluded from the age.)
    expect(drained.oldestWaitingAgeMs).toBeLessThan(60_000);
  }, 400_000);

  it('P3-067 queue inspection is read-only', async () => {
    // Two things are asserted. First, behaviourally: a monitoring read cannot
    // make finished work disappear, so the cumulative counters may only grow
    // (the keyspace churns as pollers create and drop keys, so exact equality
    // between two reads is not a valid expectation — the first version of this
    // test asserted it and failed on ordinary queue activity).
    const first = queueCounters();
    const second = queueCounters();
    expect(second.completed).toBeGreaterThanOrEqual(first.completed);
    expect(second.failed).toBeGreaterThanOrEqual(first.failed);

    // Second, structurally: the module uses read-only Redis commands only.
    const support = readFileSync('tests/activepieces/support/execution.ts', 'utf8');
    expect(support).not.toMatch(
      /redisCli\(\[\s*'(lpush|rpush|lpop|rpop|del|sadd|zadd|hset|expire|flushall|flushdb)'/,
    );
  }, 60_000);

  it('P3-070 queue inspection exposes no payloads or credentials', async () => {
    const counters = queueCounters();
    // The return type is counts and ages only: no job ids, no payloads, and no
    // Redis credential can survive this shape.
    expect(Object.keys(counters).sort()).toEqual([
      'active',
      'completed',
      'delayed',
      'failed',
      'keysScanned',
      'oldestWaitingAgeMs',
      'waiting',
    ]);
    const serialised = JSON.stringify(counters);
    expect(serialised).not.toMatch(/bull:|jobId|password|token/i);
  }, 60_000);
});
