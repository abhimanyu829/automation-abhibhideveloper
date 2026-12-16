/**
 * Phase 3 — load, performance and capacity (brief §19.2 L, P3-167…P3-174).
 *
 * Sample sizes here are small and are reported as small. A p99 from eight runs is
 * a number, not a percentile, so the assertions below use medians and ranges and
 * the recorded values go into `capacity-and-benchmark.md` with their counts. The
 * one thing this suite does assert hard is the part that does not need statistics:
 * every accepted request produces a run, and nothing exceeds the configured caps.
 */

import { execFileSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vitest';

import {
  burnCode,
  containerUsage,
  createWebhookFlow,
  postWebhook,
  queueCounters,
  scaleWorkers,
  waitForSlots,
  waitForTriggeredRun,
  workerContainers,
} from '../activepieces/support/execution';

interface Sample {
  readonly durationMs: number;
  readonly runId: string;
}

const measurements: Record<string, number[]> = {};

function record(name: string, samples: Sample[]): void {
  measurements[name] = samples.map((sample) => sample.durationMs).sort((a, b) => a - b);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 0
    ? Math.round((values[middle - 1] + values[middle]) / 2)
    : values[middle];
}

/**
 * How long a run actually took, from its own record. Returns 0 when the release
 * stamped no finish time, so a missing timestamp degrades the comparison instead
 * of throwing inside a benchmark.
 */
function runDurationMs(run: { startTime?: string; finishTime?: string } | undefined): number {
  if (run?.startTime === undefined || run?.finishTime === undefined) return 0;
  const started = Date.parse(run.startTime);
  const finished = Date.parse(run.finishTime);
  if (Number.isNaN(started) || Number.isNaN(finished)) return 0;
  return finished - started;
}

afterAll(async () => {
  scaleWorkers(1);
  await waitForSlots(1);
  // Reported so the numbers in the docs are traceable to this run.
  // eslint-disable-next-line no-console -- benchmark output is the point of this file
  console.log(
    `P3-167..174 measurements: ${JSON.stringify(
      Object.fromEntries(
        Object.entries(measurements).map(([name, values]) => [
          name,
          { n: values.length, medianMs: median(values), minMs: values[0], maxMs: values.at(-1) },
        ]),
      ),
      null,
      2,
    )}`,
  );
});

describe('load and capacity', () => {
  it('P3-167 a short flow executes repeatedly with a measured duration', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await createWebhookFlow(`Phase 3 bench short ${Date.now()}`);
    const samples: Sample[] = [];
    // One fixed window for the whole loop: a rolling `sinceMs` drops the earlier
    // iterations and makes the cumulative count unreachable.
    const sinceMs = Date.now() - 5_000;

    for (let index = 0; index < 6; index += 1) {
      const accepted = await postWebhook(flow.webhookPath ?? '', { iteration: index });
      expect(accepted.status).toBe(200);
      const startedAt = Date.now();

      const runs = await waitForTriggeredRun(flow.flowId, {
        sinceMs,
        timeoutMs: 120_000,
        minRuns: index + 1,
      });
      const settled = runs.filter((run) => run.status === 'SUCCEEDED');
      expect(settled.length).toBeGreaterThanOrEqual(index + 1);
      samples.push({ durationMs: Date.now() - startedAt, runId: settled[0]?.id ?? '' });
    }

    record('short-flow-1-worker', samples);
    expect(samples).toHaveLength(6);
    // A single-step flow on an idle tier settles well inside a minute; anything
    // slower means the tier is not idle and the number is not a baseline.
    expect(median(measurements['short-flow-1-worker'] ?? [])).toBeLessThan(60_000);
  }, 900_000);

  it('P3-168 a multi-step flow is slower than a single-step flow', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    // The comparison is of execution durations, read from the run records
    // (`finishTime - startTime`). Wall-clock around the trigger measures the test's
    // poll interval as much as the platform's work, and the first version of this
    // test failed because a five-second poll can hide a one-second difference.
    const single = await createWebhookFlow(`Phase 3 bench single ${Date.now()}`);
    const singleStart = Date.now();
    await postWebhook(single.webhookPath ?? '', { marker: 'single' });
    const singleRuns = await waitForTriggeredRun(single.flowId, {
      sinceMs: singleStart - 5_000,
      timeoutMs: 120_000,
    });
    const singleMs = runDurationMs(singleRuns[0]);

    const multi = await createWebhookFlow(`Phase 3 bench multi ${Date.now()}`, {
      extraSteps: [
        { code: burnCode(4_000_000), input: { marker: 'step-2' } },
        { code: burnCode(4_000_000), input: { marker: 'step-3' } },
      ],
    });
    const multiStart = Date.now();
    await postWebhook(multi.webhookPath ?? '', { marker: 'multi' });
    const multiRuns = await waitForTriggeredRun(multi.flowId, {
      sinceMs: multiStart - 5_000,
      timeoutMs: 180_000,
    });
    const multiMs = runDurationMs(multiRuns[0]);

    record('single-vs-multi', [
      { durationMs: singleMs, runId: '' },
      { durationMs: multiMs, runId: '' },
    ]);
    expect(multiMs).toBeGreaterThan(singleMs);
  }, 600_000);

  it('P3-169 simultaneous flows across two workers all complete', async () => {
    scaleWorkers(2);
    expect(await waitForSlots(2)).toBe(2);

    const flow = await createWebhookFlow(`Phase 3 bench parallel ${Date.now()}`, {
      code: burnCode(3_000_000),
    });
    const startedAt = Date.now();

    const deliveries = await Promise.all(
      Array.from({ length: 4 }, (_unused, index) =>
        postWebhook(flow.webhookPath ?? '', { marker: `parallel-${index}` }),
      ),
    );
    for (const delivery of deliveries) expect(delivery.status).toBe(200);

    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: startedAt - 5_000,
      timeoutMs: 240_000,
      minRuns: 4,
    });
    const succeeded = runs.filter((run) => run.status === 'SUCCEEDED');
    expect(succeeded.length).toBe(4);

    record('parallel-4-on-2-workers', [
      { durationMs: Date.now() - startedAt, runId: succeeded[0]?.id ?? '' },
    ]);
  }, 400_000);

  it('P3-170 a burst above capacity queues and drains without manual intervention', async () => {
    await scaleWorkers(1);
    await waitForSlots(1);

    const flow = await createWebhookFlow(`Phase 3 bench burst ${Date.now()}`, {
      code: burnCode(5_000_000),
    });
    const startedAt = Date.now();

    const deliveries = await Promise.all(
      Array.from({ length: 6 }, (_unused, index) =>
        postWebhook(flow.webhookPath ?? '', { marker: `burst-${index}` }),
      ),
    );
    for (const delivery of deliveries) {
      expect(delivery.status).toBe(200);
      // The acceptance budget is the trigger's, not the execution's: a slow flow
      // must not make the webhook slow to accept.
      expect(delivery.durationMs).toBeLessThan(10_000);
    }

    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: startedAt - 5_000,
      timeoutMs: 300_000,
      minRuns: 6,
    });
    expect(runs.filter((run) => run.status === 'SUCCEEDED').length).toBe(6);

    record('burst-6-on-1-slot', [{ durationMs: Date.now() - startedAt, runId: runs[0]?.id ?? '' }]);
  }, 500_000);

  it('P3-171 the queue drains after the burst without manual mutation', async () => {
    const counters = queueCounters();
    expect(counters.waiting).toBe(0);
    expect(counters.active).toBeLessThanOrEqual(1);
  }, 120_000);

  it('P3-172 worker memory stays bounded and CPU is used during load', async () => {
    scaleWorkers(1);
    await waitForSlots(1);

    const idle = containerUsage('activepieces-worker-1');
    const flow = await createWebhookFlow(`Phase 3 bench usage ${Date.now()}`, {
      code: burnCode(20_000_000),
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'usage' });

    // Sample while the run is in flight; a CPU-bound step should show up.
    let peakCpu = 0;
    let peakMemory = idle.memoryMiB;
    for (let index = 0; index < 10; index += 1) {
      const usage = containerUsage('activepieces-worker-1');
      peakCpu = Math.max(peakCpu, usage.cpuPercent);
      peakMemory = Math.max(peakMemory, usage.memoryMiB);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000, timeoutMs: 240_000 });

    record('worker-under-load', [{ durationMs: Math.round(peakCpu), runId: '' }]);
    expect(peakCpu).toBeGreaterThan(0);
    // 2 GiB limit is the bound; the sandbox ceiling is 1 GiB inside it.
    expect(peakMemory).toBeLessThan(2_048);
  }, 400_000);

  it('P3-173 the app and dependencies survive the worker tier growing', async () => {
    scaleWorkers(3);
    expect(await waitForSlots(3)).toBe(3);

    // The app must stay answerable with three workers registered — this is where
    // a shared connection pool or a chatty registry would show up.
    const startedAt = Date.now();
    const accepted = await postWebhook(
      (await createWebhookFlow(`Phase 3 bench scale ${Date.now()}`)).webhookPath ?? '',
      { marker: 'scale-3' },
    );
    expect(accepted.status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(30_000);

    scaleWorkers(1);
    expect(await waitForSlots(1)).toBe(1);
  }, 400_000);

  it('P3-174 the deployment stays inside its documented caps', async () => {
    // Replica cap is enforced by the scale script (MAX_REPLICAS = 3) and the
    // container count is the observable check that it held.
    expect(workerContainers().length).toBeLessThanOrEqual(3);

    for (const container of ['ap-app', 'activepieces-worker-1']) {
      const limit = execFileSync('docker', [
        'inspect',
        container,
        '--format',
        '{{.HostConfig.Memory}}',
      ]);
      // Every measured container must carry a non-zero memory limit.
      expect(Number(limit)).toBeGreaterThan(0);
    }
  }, 120_000);
});
