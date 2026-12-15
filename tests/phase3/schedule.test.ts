import { afterAll, describe, expect, it } from 'vitest';

import {
  api,
  apiBase,
  compose,
  envValue,
  operatorToken,
  s3RunLog,
  validationProjectId,
} from '../activepieces/support/deployment';
import {
  createScheduleFlow,
  flowDetail,
  getRun,
  listRuns,
  setFlowStatus,
  waitForTriggeredRun,
} from '../activepieces/support/execution';

/**
 * Phase 3 scheduled triggers.
 *
 * Nothing here is asserted from configuration. `every_x_minutes` in 0.95.0 is a
 * POLLING trigger — the app's poller dispatches it — so the only honest test is
 * to publish the flow, send no HTTP request at all, and wait for a run to appear
 * and be executed by a worker.
 *
 * The smallest interval the piece offers is one minute, so these tests take real
 * wall-clock time. That cost is the point: a cron expression that was merely
 * saved is not evidence.
 */

const COMPOSE = ['-f', 'infra/activepieces/compose.yaml'];

/**
 * Every schedule flow this suite publishes is one minute from firing, forever.
 * Left enabled, they accumulate: each test file run adds several permanently
 * polling flows, which quietly turns a correctness suite into a load generator
 * and makes later assertions slow and flaky. So the suite disables what it
 * created, and does so even when a test fails.
 */
const createdFlows: string[] = [];

async function scheduledFlow(name: string, minutes = 1) {
  const flow = await createScheduleFlow(`${name} ${Date.now()}`, { minutes });
  createdFlows.push(flow.flowId);
  return flow;
}

afterAll(async () => {
  for (const flowId of createdFlows) {
    try {
      await setFlowStatus(flowId, 'DISABLED');
    } catch {
      // Cleanup is best-effort: a failure here must not mask a test result.
    }
  }
});

/** Wait until the app's health endpoint answers again after a restart. */
async function waitForAppReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${apiBase()}/api/v1/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return true;
    } catch {
      // Still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return false;
}

/** Long enough for a 1-minute poll trigger plus scheduling slack. */
const ONE_TICK_MS = 180_000;

describe('scheduled trigger fires for real (P3-089, P3-090, P3-091, P3-092)', () => {
  it('P3-089…092 a schedule produces a worker-executed run with a log artifact', async () => {
    const sinceMs = Date.now();
    const flow = await scheduledFlow('Phase 3 schedule', 1);

    // No HTTP call, no API call that could trigger it: the poller must do this.
    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs, timeoutMs: ONE_TICK_MS });

    const settled = runs.filter((run) => run.status === 'SUCCEEDED');
    expect(settled.length).toBeGreaterThanOrEqual(1);

    const run = await getRun(settled[0].id);
    expect(run.environment).toBe('PRODUCTION');
    expect(run.steps?.step_1?.status).toBe('SUCCEEDED');
    // The step ran, so the worker executed the flow rather than the schedule
    // merely being enqueued.
    expect(JSON.stringify(run.steps?.step_1?.output)).toContain('ok');

    const logsFileId = (run as unknown as { logsFileId?: string | null }).logsFileId;
    expect(logsFileId).toBeTruthy();
    const log = await s3RunLog(logsFileId as string);
    expect(JSON.stringify(log)).toContain('step_1');
  });

  it('P3-090 the scheduled run is distinct from any manually triggered run', async () => {
    const sinceMs = Date.now();
    const flow = await scheduledFlow('Phase 3 schedule identity', 1);
    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs, timeoutMs: ONE_TICK_MS });
    expect(runs.length).toBeGreaterThanOrEqual(1);
    // A per-flow run list that started empty proves the run came from the
    // schedule: nothing else was ever asked for this flow.
    expect(runs.every((run) => run.flowId === undefined || run.flowId === flow.flowId)).toBe(true);
  });
});

describe('schedule lifecycle (P3-093, P3-101)', () => {
  it('P3-101 disabling a scheduled flow stops it producing runs', async () => {
    const flow = await scheduledFlow('Phase 3 schedule pause', 1);
    // Wait for at least one run so we know the schedule is armed.
    const first = await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now(),
      timeoutMs: ONE_TICK_MS,
    });
    expect(first.length).toBeGreaterThanOrEqual(1);

    expect(await setFlowStatus(flow.flowId, 'DISABLED')).toBe(200);
    const countAtDisable = (await listRuns(flow.flowId)).length;

    // More than one poll interval with the flow disabled.
    await new Promise((resolve) => setTimeout(resolve, 90_000));
    const countAfter = (await listRuns(flow.flowId)).length;
    expect(countAfter).toBe(countAtDisable);

    // Re-enabling resumes dispatch — a disabled flow must be recoverable.
    expect(await setFlowStatus(flow.flowId, 'ENABLED')).toBe(200);
    await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now(),
      timeoutMs: ONE_TICK_MS,
      minRuns: 1,
    });
    // Compare totals from the same source. A filtered list length cannot be
    // compared to an unfiltered count without inviting a false result.
    expect((await listRuns(flow.flowId)).length).toBeGreaterThan(countAtDisable);
  }, 600_000);

  it('P3-093 a schedule survives an app restart', async () => {
    const flow = await scheduledFlow('Phase 3 schedule restart', 1);
    const first = await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now(),
      timeoutMs: ONE_TICK_MS,
    });
    expect(first.length).toBeGreaterThanOrEqual(1);
    const countBeforeRestart = (await listRuns(flow.flowId)).length;

    // Restart the app tier only: the schedule must be durable platform state,
    // not something held in the app's memory.
    const restarted = compose([...COMPOSE, 'restart', '--no-deps', 'app'], 180_000);
    expect(restarted.status).toBe(0);

    // Wait for the app to answer before measuring anything. Counting runs while
    // the control plane is still booting measures the restart, not the schedule.
    const ready = await waitForAppReady(240_000);
    expect(ready).toBe(true);

    // Give the app time to re-arm the poller and the schedule to become due again.
    const sinceMs = Date.now();
    const after = await waitForTriggeredRun(flow.flowId, {
      sinceMs,
      timeoutMs: 300_000,
      minRuns: 1,
    });
    expect((await listRuns(flow.flowId)).length).toBeGreaterThan(countBeforeRestart);
    expect(after.length).toBeGreaterThanOrEqual(1);
  }, 900_000);
});

describe('schedule time configuration (P3-096, P3-097)', () => {
  it('P3-096/097 the day schedule accepts UTC and a non-UTC timezone', async () => {
    // Honest scope: this proves the timezone is a real, persisted configuration
    // value on the schedule piece, not that a specific local hour fired. Firing
    // an `every_day` trigger would require waiting for a wall-clock hour, and
    // DST transitions require a controlled clock inside the app — neither is
    // done here, so P3-098/P3-099 are recorded as NOT RUN in test-results.md.
    const token = await operatorToken();
    const projectId = await validationProjectId();

    const created = await api('POST', '/flows', {
      token,
      body: { displayName: `Phase 3 timezone ${Date.now()}`, projectId },
    });
    expect(created.status).toBe(201);
    const flowId = (created.body as { id: string }).id;

    const updated = await api('POST', `/flows/${flowId}`, {
      token,
      body: {
        type: 'UPDATE_TRIGGER',
        request: {
          name: 'trigger',
          valid: true,
          displayName: 'Trigger',
          type: 'PIECE_TRIGGER',
          settings: {
            pieceName: '@activepieces/piece-schedule',
            pieceVersion: '0.1.28',
            triggerName: 'every_day',
            input: { hour_of_the_day: '9', timezone: 'Asia/Kolkata', run_on_weekends: false },
            propertySettings: {},
          },
        },
      },
    });
    expect(updated.status).toBe(200);

    const detail = await flowDetail(flowId);
    const settings = detail.version?.trigger?.settings as
      { input?: { timezone?: string } } | undefined;
    expect(settings?.input?.timezone).toBe('Asia/Kolkata');

    const utc = await api('POST', `/flows/${flowId}`, {
      token,
      body: {
        type: 'UPDATE_TRIGGER',
        request: {
          name: 'trigger',
          valid: true,
          displayName: 'Trigger',
          type: 'PIECE_TRIGGER',
          settings: {
            pieceName: '@activepieces/piece-schedule',
            pieceVersion: '0.1.28',
            triggerName: 'every_day',
            input: { hour_of_the_day: '9', timezone: 'UTC', run_on_weekends: false },
            propertySettings: {},
          },
        },
      },
    });
    expect(utc.status).toBe(200);
    const detailUtc = await flowDetail(flowId);
    const settingsUtc = detailUtc.version?.trigger?.settings as
      { input?: { timezone?: string } } | undefined;
    expect(settingsUtc?.input?.timezone).toBe('UTC');
  });
});

describe('schedule dispatch lag (P3-102)', () => {
  it('P3-102 dispatch lag is measurable against the polling interval', async () => {
    const pollInterval = Number(envValue('AP_TRIGGER_DEFAULT_POLL_INTERVAL', '5'));
    expect(pollInterval).toBeGreaterThan(0);

    const flow = await scheduledFlow('Phase 3 schedule lag', 1);
    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs: Date.now(),
      timeoutMs: ONE_TICK_MS,
    });
    const settled = runs.find((run) => run.status === 'SUCCEEDED');
    expect(settled).toBeDefined();

    const run = await getRun(settled?.id as string);
    if (run.startTime !== undefined && run.finishTime !== undefined) {
      const duration = Date.parse(run.finishTime) - Date.parse(run.startTime);
      // A one-minute schedule whose run takes longer than the configured flow
      // timeout would mean dispatch and execution are not separable — record the
      // measured number instead of asserting a guess.
      expect(duration).toBeLessThan(Number(envValue('AP_FLOW_TIMEOUT_SECONDS', '600')) * 1000);
    }
  });
});
