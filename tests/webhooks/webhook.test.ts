import { describe, expect, it } from 'vitest';

import { apiBase, envValue, s3RunLog } from '../activepieces/support/deployment';
import {
  createWebhookFlow,
  getRun,
  listRuns,
  waitForTriggeredRun,
} from '../activepieces/support/execution';

/**
 * Phase 3 webhook ingress: a real HTTP request -> a real run -> a real worker
 * execution -> a log artifact in object storage.
 *
 * HONEST SCOPE: these tests drive the published loopback origin
 * (`http://127.0.0.1:8080`), which is the same route a reverse proxy would
 * forward to. They do NOT prove public DNS, trusted TLS or an external client —
 * no domain, DNS zone or certificate authority is available to this project, so
 * P3-071…P3-076 and the external-client half of P3-077 are BLOCKED and recorded
 * as such in docs/phase-3/test-results.md. What is proven here is the part that
 * Phase 2 could not prove at all: that a webhook request actually produces a
 * worker-executed run.
 */

/** A payload that is small, synthetic, and contains nothing personal. */
const PAYLOAD = { hello: 'phase-3', n: 42, nested: { ok: true } };

async function postWebhook(path: string, body: unknown, method = 'POST') {
  const started = Date.now();
  const response = await fetch(`${apiBase()}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    headers: response.headers,
    elapsedMs: Date.now() - started,
  };
}

describe('webhook trigger executes for real (P3-077, P3-078, P3-079, P3-080)', () => {
  it('P3-077/078/079 a webhook request produces a worker-executed run with the payload', async () => {
    const sinceMs = Date.now();
    const flow = await createWebhookFlow(`Phase 3 webhook ${Date.now()}`);

    const response = await postWebhook(flow.webhookPath as string, PAYLOAD);
    expect(response.status).toBe(200);
    // The URL is accepted quickly; the run happens asynchronously.
    expect(response.elapsedMs).toBeLessThan(10_000);

    const runs = await waitForTriggeredRun(flow.flowId, { sinceMs, timeoutMs: 120_000 });
    const settled = runs.filter((run) => run.status === 'SUCCEEDED');
    expect(settled.length).toBeGreaterThanOrEqual(1);

    const run = await getRun(settled[0].id);
    expect(run.environment).toBe('PRODUCTION');
    const step = run.steps?.step_1;
    expect(step?.status).toBe('SUCCEEDED');
    // The payload travelled: webhook body -> trigger output -> step input -> output.
    expect(step?.output).toMatchObject({ ok: true, method: 'POST' });
    expect(JSON.stringify(step?.output)).toContain('phase-3');
    expect(JSON.stringify(step?.output)).toContain('42');

    // P3-080: the run's log artifact is in object storage and parses.
    const runWithLog = run as unknown as { logsFileId?: string | null };
    expect(runWithLog.logsFileId).toBeTruthy();
    const log = await s3RunLog(runWithLog.logsFileId as string);
    expect(JSON.stringify(log)).toContain('step_1');
  });

  it('P3-078 the trigger-created run is visible in run history', async () => {
    const sinceMs = Date.now();
    const flow = await createWebhookFlow(`Phase 3 webhook history ${Date.now()}`);
    await postWebhook(flow.webhookPath as string, PAYLOAD);
    await waitForTriggeredRun(flow.flowId, { sinceMs, timeoutMs: 120_000 });
    const runs = await listRuns(flow.flowId);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    // Unlike a TESTING run, a trigger-created run IS in project history — which
    // is what makes it auditable, and which Phase 3 depends on for observability.
    expect(runs.some((run) => run.environment === 'PRODUCTION')).toBe(true);
  });
});

describe('webhook request handling (P3-081, P3-085, P3-086)', () => {
  it('P3-081 malformed JSON is rejected instead of silently dropped', async () => {
    const flow = await createWebhookFlow(`Phase 3 webhook malformed ${Date.now()}`);
    const response = await fetch(`${apiBase()}${flow.webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ this is not json',
      signal: AbortSignal.timeout(20_000),
    });
    await response.text();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it('P3-085 an unknown flow id is not routed to a run', async () => {
    const response = await postWebhook('/api/v1/webhooks/does-not-exist-flow-id', PAYLOAD);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it('P3-086 webhook POST responses are not cacheable', async () => {
    const flow = await createWebhookFlow(`Phase 3 webhook cache ${Date.now()}`);
    const response = await postWebhook(flow.webhookPath as string, PAYLOAD);
    expect(response.status).toBe(200);
    const cacheControl = response.headers.get('cache-control') ?? '';
    // Either no cache header at all, or an explicit no-store: what must not
    // happen is a positive max-age that lets a proxy replay a POST response.
    expect(cacheControl === '' || /no-store|no-cache/i.test(cacheControl)).toBe(true);
  });

  it('P3-082 a body above AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB is refused', async () => {
    const limitMb = Number(envValue('AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB', '25'));
    expect(limitMb).toBeGreaterThan(0);
    const flow = await createWebhookFlow(`Phase 3 webhook oversized ${Date.now()}`);
    // Just over the configured limit. Synthetic filler only.
    const oversized = JSON.stringify({
      filler: 'x'.repeat(Math.ceil(limitMb * 1024 * 1024) + 65_536),
    });
    const response = await fetch(`${apiBase()}${flow.webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
      signal: AbortSignal.timeout(60_000),
    });
    await response.text();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});

describe('webhook backpressure (P3-084)', () => {
  it('P3-084 a small burst queues rather than losing requests', async () => {
    const flow = await createWebhookFlow(`Phase 3 webhook burst ${Date.now()}`);
    const sinceMs = Date.now();
    const burst = 6;
    const responses = await Promise.all(
      Array.from({ length: burst }, (_, index) =>
        postWebhook(flow.webhookPath as string, { index }),
      ),
    );
    for (const response of responses) expect(response.status).toBe(200);

    const runs = await waitForTriggeredRun(flow.flowId, {
      sinceMs,
      timeoutMs: 240_000,
      minRuns: burst,
    });
    const settled = runs.filter((run) => run.status === 'SUCCEEDED');
    // Every accepted request must be accounted for: either it produced a run or
    // it did not, and "did not" would be silent loss of accepted work.
    expect(settled.length).toBeGreaterThanOrEqual(burst);
  });
});
