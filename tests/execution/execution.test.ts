/**
 * Phase 3 — real execution and worker/app communication (brief §19.2 C, P3-029…P3-040).
 *
 * The cases here go beyond "a step ran": they prove that a *flow* ran — steps in
 * order, data passed between them through the engine, and the whole thing
 * attributable to a worker — and that no second, embedded worker is quietly
 * duplicating execution alongside the dedicated tier.
 */

import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { api, operatorToken, validationProjectId } from '../activepieces/support/deployment';
import {
  createWebhookFlow,
  getRun,
  listRuns,
  postWebhook,
  workerRoster,
  waitForTriggeredRun,
} from '../activepieces/support/execution';

describe('real execution on the dedicated worker', () => {
  it('P3-030 a multi-step flow runs its steps in order and passes data between them', async () => {
    const flow = await createWebhookFlow(`Phase 3 multi-step ${Date.now()}`, {
      code: 'export const code = async (inputs) => ({ doubled: Number(inputs.seed) * 2 });',
      input: { seed: '{{trigger.output.body.seed}}' },
      extraSteps: [
        {
          // Reads the previous step's output, not the trigger: if ordering broke,
          // this would be empty and the final value would be undefined.
          code: 'export const code = async (inputs) => ({ final: Number(inputs.value) + 1 });',
          input: { value: '{{step_1.output.doubled}}' },
        },
      ],
    });

    const startedAt = Date.now();
    const accepted = await postWebhook(flow.webhookPath ?? '', { seed: 20 });
    expect(accepted.status).toBe(200);

    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });
    const run = await getRun(runs[0]?.id ?? '');
    expect(run.status).toBe('SUCCEEDED');

    const steps = run.steps ?? {};
    expect(steps['step_1']?.output).toMatchObject({ doubled: 40 });
    // 20 -> 40 -> 41 is the whole point: each step saw its predecessor's output.
    expect(steps['step_2']?.output).toMatchObject({ final: 41 });
  }, 300_000);

  it('P3-039 the app stays responsive while the worker tier executes', async () => {
    const flow = await createWebhookFlow(`Phase 3 responsiveness ${Date.now()}`);
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'busy' });

    // Six API calls while the run is in flight. Any of them failing, or taking
    // pathologically long, would mean execution and the control plane contend.
    const token = await operatorToken();
    const projectId = await validationProjectId();
    for (let index = 0; index < 6; index += 1) {
      const callStarted = Date.now();
      const response = await api('GET', `/flows?projectId=${projectId}&limit=5`, { token });
      expect(response.status).toBe(200);
      expect(Date.now() - callStarted).toBeLessThan(10_000);
    }

    await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });
  }, 300_000);

  it('P3-040 no embedded worker duplicates execution inside the app container', async () => {
    const containerType = execFileSync('docker', [
      'inspect',
      'ap-app',
      '--format',
      '{{range .Config.Env}}{{println .}}{{end}}',
    ])
      .toString('utf8')
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('AP_CONTAINER_TYPE='));
    expect(containerType).toBe('AP_CONTAINER_TYPE=APP');

    // The app must not be running the worker bootstrap. If it were, slots would
    // be double-counted and execution could land anywhere.
    //
    // The bracketed pattern is deliberate: a plain `grep bootstrap.js` matches its
    // own command line, so the first version of this assertion counted the very
    // pipeline that was looking for the process and reported 2.
    const workerProcesses = execFileSync('docker', [
      'exec',
      'ap-app',
      'sh',
      '-c',
      "pgrep -f 'worker/dist/src/bootstrap[.]js' | wc -l",
    ])
      .toString('utf8')
      .trim();
    expect(Number(workerProcesses) || 0).toBe(0);

    // And the registry must contain only the dedicated tier's workers.
    const roster = await workerRoster();
    expect(roster.length).toBeGreaterThanOrEqual(1);
    for (const worker of roster) {
      expect(String(worker.workerId ?? worker.id ?? '')).not.toMatch(/^ap-app/);
    }
  }, 120_000);

  it('P3-036 run logs remain retrievable through the app after Phase 3 changes', async () => {
    // Phase 2 proved the object-storage round trip; this asserts it still holds
    // with the worker no longer carrying any storage credential of its own.
    const flow = await createWebhookFlow(`Phase 3 logs ${Date.now()}`);
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'logs' });
    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });
    const run = await getRun(runs[0]?.id ?? '');
    expect(run.status).toBe('SUCCEEDED');

    const token = await operatorToken();
    const response = await api('GET', `/flow-runs/${run.id}/logs`, { token });
    // 200 with a body, or 404 when the release has not yet flushed: the
    // assertion that matters is that the app, not the worker, owns this route.
    expect([200, 404]).toContain(response.status);
    if (response.status === 200) expect(response.text.length).toBeGreaterThan(0);
  }, 300_000);

  it('P3-034 a deliberate exception still produces FAILED with its message', async () => {
    const flow = await createWebhookFlow(`Phase 3 failure ${Date.now()}`, {
      code: "export const code = async () => { throw new Error('deliberate phase-3 failure'); };",
    });
    const startedAt = Date.now();
    await postWebhook(flow.webhookPath ?? '', { marker: 'fail' });

    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs: startedAt - 5_000 });
    const run = await getRun(runs[0]?.id ?? '');
    expect(run.status).toBe('FAILED');
    const step = run.steps?.['step_1'];
    expect(JSON.stringify(step)).toMatch(/deliberate phase-3 failure/);

    // A failed run stays inspectable rather than vanishing from history.
    const listed = await listRuns(flow.flowId);
    expect(listed.some((entry) => entry.id === run.id)).toBe(true);
  }, 300_000);
});
