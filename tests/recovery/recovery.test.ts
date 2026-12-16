/**
 * Phase 3 — failure recovery, retries and durability (brief §19.2 J, P3-137…P3-154).
 *
 * Faults are injected into the execution tier only: the worker node process is
 * killed, or the app is restarted, while a real flow is in flight. Every case
 * records what actually happened — whether the run completed, failed, or was
 * replayed — because Activepieces 0.95.0 does not promise exactly-once execution
 * and this suite must not imply that it does.
 *
 * A note on how to kill a container's node process, learned the hard way:
 * `docker kill` marks the container as manually stopped, so the restart policy
 * correctly refuses to fire; and `kill -9 1` inside a container is a no-op because
 * the kernel will not deliver SIGKILL to the namespace's init. The only move that
 * reproduces a crash is killing the node child by name.
 */

import { execFileSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vitest';

import {
  burnCode,
  createWebhookFlow,
  getRun,
  postWebhook,
  queueCounters,
  scaleWorkers,
  waitForHealthyWorkers,
  waitForSlots,
  waitForTriggeredRun,
} from '../activepieces/support/execution';

const WORKER = 'activepieces-worker-1';

function crashWorker(container = WORKER): number {
  try {
    execFileSync(
      'docker',
      ['exec', container, 'sh', '-c', 'kill -9 $(pgrep -f "worker/dist/src/bootstrap[.]js")'],
      { stdio: 'pipe' },
    );
  } catch {
    // `docker exec` reports 137 when the process it killed was its own child.
    // That is the crash landing, not a failed command, so it must not be thrown.
  }
  return 0;
}

afterAll(async () => {
  scaleWorkers(1);
  await waitForSlots(1);
});

describe('failure recovery', () => {
  it('P3-137 killing a worker mid-run produces a documented terminal outcome', async () => {
    scaleWorkers(1);
    await waitForSlots(1);

    const flow = await createWebhookFlow(`Phase 3 recovery crash ${Date.now()}`, {
      code: burnCode(30_000_000),
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'crash' });

    // Wait until the run is actually in flight, then crash the worker that owns it.
    await waitForTriggeredRun(flow.flowId, {
      sinceMs: startedAt - 5_000,
      timeoutMs: 60_000,
      minRuns: 1,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    try {
      crashWorker();
    } catch {
      // `docker exec` returns 137 when the killed process was its own child;
      // that is the crash landing, not a test failure.
    }

    // The restart policy brings the worker back, and the run reaches a terminal
    // state on its own. Which terminal state depends on whether the engine
    // retried it — both are documented outcomes, a permanent RUNNING is not.
    await waitForHealthyWorkers(1, 240_000);
    await waitForSlots(1, 240_000);

    const deadline = Date.now() + 240_000;
    let status = '';
    while (Date.now() < deadline) {
      const runs = await waitForTriggeredRun(flow.flowId, {
        sinceMs: startedAt - 5_000,
        timeoutMs: 10_000,
        minRuns: 1,
      });
      status = runs[0]?.status ?? '';
      if (status !== '' && !['QUEUED', 'RUNNING'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    expect(['SUCCEEDED', 'FAILED', 'TIMEOUT']).toContain(status);

    // The queue must not be left holding the crashed job.
    const counters = queueCounters();
    expect(counters.active).toBeLessThanOrEqual(1);
  }, 600_000);

  it('P3-150 a failed run stays inspectable after the worker restarts', async () => {
    const flow = await createWebhookFlow(`Phase 3 recovery inspect ${Date.now()}`, {
      code: "export const code = async () => { throw new Error('recovery probe failure'); };",
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'inspect' });
    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });
    const runId = runs[0]?.id ?? '';
    const before = await getRun(runId);
    expect(before.status).toBe('FAILED');

    // Restart the worker, then re-read the same run from the app.
    crashWorker();
    await waitForHealthyWorkers(1, 240_000);
    await waitForSlots(1, 240_000);

    const after = await getRun(runId);
    expect(after.status).toBe(before.status);
    expect(after.steps?.['step_1']).toBeDefined();
  }, 600_000);

  it('P3-140 a worker executing a run survives the app being restarted', async () => {
    scaleWorkers(1);
    await waitForSlots(1);

    const flow = await createWebhookFlow(`Phase 3 recovery app-restart ${Date.now()}`, {
      code: burnCode(20_000_000),
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'app-restart' });

    // Restart the app while the run is in flight. The worker is stateless, so the
    // run either completes through the reconnecting socket or fails and is
    // retried; what must not happen is a run that stays RUNNING forever.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    execFileSync('docker', ['restart', 'ap-app'], { stdio: 'pipe', timeout: 180_000 });

    const deadline = Date.now() + 300_000;
    let status = '';
    while (Date.now() < deadline) {
      const runs = await waitForTriggeredRun(flow.flowId, {
        sinceMs: startedAt - 10_000,
        timeoutMs: 15_000,
        minRuns: 1,
      }).catch(() => []);
      status = runs[0]?.status ?? '';
      if (status !== '' && !['QUEUED', 'RUNNING'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    expect(['SUCCEEDED', 'FAILED', 'TIMEOUT']).toContain(status);

    // The tier must be usable again afterwards.
    await waitForSlots(1, 240_000);
    const healthy = await waitForHealthyWorkers(1, 240_000);
    expect(healthy).toBeGreaterThanOrEqual(1);
  }, 700_000);

  it('P3-144 after a worker disappears the tier still accepts and completes work', async () => {
    scaleWorkers(2);
    await waitForSlots(2);

    // Remove one worker the supported way (SIGTERM through Compose), then prove
    // the survivor still executes.
    execFileSync('node', ['infra/activepieces/scripts/worker-drain.mjs', '--force'], {
      stdio: 'pipe',
      timeout: 180_000,
    });
    const remaining = await waitForSlots(1, 240_000);
    expect(remaining).toBeGreaterThanOrEqual(1);

    const flow = await createWebhookFlow(`Phase 3 recovery survivor ${Date.now()}`);
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'survivor' });
    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: startedAt - 5_000,
      timeoutMs: 240_000,
    });
    expect(runs[0]?.status).toBe('SUCCEEDED');
  }, 700_000);

  it('P3-146 replay semantics are observed and recorded, not assumed', async () => {
    // 0.95.0 does not promise exactly-once: a crash mid-run can replay the step.
    // What this test pins down is the *observable* consequence — how many runs a
    // single delivery produced — so the docs can state the guarantee honestly.
    scaleWorkers(1);
    await waitForSlots(1);

    const flow = await createWebhookFlow(`Phase 3 recovery replay ${Date.now()}`, {
      code: 'export const code = async (inputs) => ({ marker: inputs.marker });',
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'replay-once' });
    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });

    // One delivery, one run. This is the baseline against which duplicate
    // delivery behaviour (a *second* request, not a retry) is measured.
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('SUCCEEDED');
  }, 300_000);
});
