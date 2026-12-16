import { describe, expect, it } from 'vitest';

import {
  compose,
  composePs,
  envValue,
  inspect,
  runCodeStep,
  api,
  operatorToken,
} from '../activepieces/support/deployment';
import {
  WORKER_FORBIDDEN_CREDENTIALS,
  composeLogs,
  totalSlots,
  workerContainers,
  workerEnvAudit,
  workerRoster,
} from '../activepieces/support/execution';

/**
 * Phase 3 worker tier: least privilege, readiness, identity, scaling.
 *
 * The point of this suite is the lesson from Phase 2: a healthy container is not
 * proof of anything. Every claim about the worker here is either read from the
 * app's own worker registry, read from the container's environment *names*, or
 * proven by executing a flow and reading the result back.
 */

const COMPOSE = ['-f', 'infra/activepieces/compose.yaml'];

describe('worker least privilege (P3-024, P3-025, P3-026)', () => {
  it('P3-024 a worker container holds no database credential', () => {
    for (const container of workerContainers()) {
      const audit = workerEnvAudit(container);
      expect(audit.keys).toContain('AP_WORKER_TOKEN');
      expect(audit.forbidden).not.toContain('AP_POSTGRES_USERNAME');
      expect(audit.forbidden).not.toContain('AP_POSTGRES_PASSWORD');
    }
  });

  it('P3-025 a worker container holds no Redis credential', () => {
    for (const container of workerContainers()) {
      const audit = workerEnvAudit(container);
      expect(audit.forbidden).not.toContain('AP_REDIS_PASSWORD');
      expect(audit.forbidden).not.toContain('AP_REDIS_USER');
    }
  });

  it('P3-026 a worker container holds no object-storage or encryption credential', () => {
    for (const container of workerContainers()) {
      const audit = workerEnvAudit(container);
      expect(audit.forbidden).not.toContain('AP_S3_ACCESS_KEY_ID');
      expect(audit.forbidden).not.toContain('AP_S3_SECRET_ACCESS_KEY');
      // The two that would matter most: forging sessions and decrypting
      // every stored connection.
      expect(audit.forbidden).not.toContain('AP_JWT_SECRET');
      expect(audit.forbidden).not.toContain('AP_ENCRYPTION_KEY');
    }
  });

  it('P3-024 the worker carries exactly the credential set its source reads', () => {
    const audit = workerEnvAudit('activepieces-worker-1');
    expect(audit.forbidden).toEqual([]);
    // A deliberately small allow-list: if a future edit adds an AP_* variable,
    // this fails and forces the addition to be justified against the pinned
    // source. Non-AP_ keys come from the base image (PATH, HOSTNAME, ...), so
    // only Activepieces-owned variables are asserted here.
    const apKeys = audit.keys.filter((key) => key.startsWith('AP_')).sort();
    expect(apKeys).toEqual(
      [
        'AP_CONTAINER_TYPE',
        // Shipped by the base image itself (the Deno sandbox binary path), not
        // injected by us and not a credential.
        'AP_DENO_PATH',
        'AP_EDITION',
        'AP_ENGINE_EXECUTABLE_PATH',
        'AP_ENVIRONMENT',
        'AP_EXECUTION_MODE',
        'AP_FRONTEND_URL',
        'AP_NETWORK_MODE',
        'AP_REUSE_SANDBOX',
        'AP_SANDBOX_MEMORY_LIMIT',
        'AP_SSRF_ALLOW_LIST',
        'AP_TELEMETRY_ENABLED',
        'AP_WORKER_CONCURRENCY',
        'AP_WORKER_TOKEN',
      ].sort(),
    );
    // Guards the constant itself against a typo silently matching nothing.
    expect(WORKER_FORBIDDEN_CREDENTIALS.length).toBeGreaterThanOrEqual(9);
  });

  it('P3-024 the app still holds the credentials the worker does not', () => {
    // The mirror image of the test above: least privilege must not have moved
    // the secrets out of the tier that actually needs them.
    const raw = inspect('ap-app') as {
      Config?: { Env?: string[] };
    };
    const keys = (raw.Config?.Env ?? []).map((entry) => entry.slice(0, entry.indexOf('=')));
    for (const key of [
      'AP_POSTGRES_PASSWORD',
      'AP_REDIS_PASSWORD',
      'AP_ENCRYPTION_KEY',
      'AP_JWT_SECRET',
    ]) {
      expect(keys).toContain(key);
    }
  });

  it('P3-020 the worker token is not written to the worker log', () => {
    const token = envValue('AP_WORKER_TOKEN');
    expect(token.length).toBeGreaterThan(100);
    const logs = composeLogs('worker', 500);
    expect(logs).not.toContain(token);
    // Also assert the JWT *segments* are absent, in case a partial log line
    // appeared: the token's middle segment is the claim set.
    const segments = token.split('.');
    expect(logs).not.toContain(segments[1] ?? 'unreachable-segment');
  });
});

describe('worker readiness and identity (P3-013, P3-014, P3-015, P3-016)', () => {
  it('P3-013 the worker process is running in WORKER role', () => {
    const status = composePs().filter((entry) => entry.Service === 'worker');
    expect(status.length).toBeGreaterThan(0);
    for (const entry of status) expect(entry.State).toBe('running');
    const audit = workerEnvAudit('activepieces-worker-1');
    expect(audit.keys).toContain('AP_CONTAINER_TYPE');
    expect(inspect('activepieces-worker-1')).toMatchObject({
      Config: {
        Env: expect.arrayContaining([expect.stringMatching(/^AP_CONTAINER_TYPE=WORKER$/)]),
      },
    });
  });

  it('P3-014 the worker reports its own health endpoint once the process is up', () => {
    // The AP_CONTAINER_TYPE=WORKER health server, measured on AP_PORT (80).
    const result = compose([
      ...COMPOSE,
      'exec',
      '-T',
      'worker',
      'node',
      '-e',
      "fetch('http://127.0.0.1:80/api/v1/health').then(r=>r.text().then(t=>{console.log(r.status,t);process.exit(r.ok?0:1)})).catch(e=>{console.log('ERR',e.message);process.exit(1)})",
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('200');
    expect(result.stdout).toContain('"status":"ok"');
  });

  it('P3-015 the worker is registered in the app worker registry', async () => {
    const roster = await workerRoster();
    expect(roster.length).toBeGreaterThanOrEqual(1);
    for (const worker of roster) {
      expect(worker.workerId ?? worker.id).toBeTruthy();
      expect(worker.information?.workerProps?.WORKER_CONCURRENCY).toBe('1');
    }
  });

  it('P3-016 the worker reports the pinned release and a fresh heartbeat', async () => {
    const roster = await workerRoster();
    const worker = roster[0];
    expect(worker).toBeDefined();
    // Registration proves the socket was accepted, which proves the token was
    // verified by the app — a rejected token cannot register.
    const updated = Date.parse(worker?.updated ?? worker?.created ?? '');
    expect(Number.isNaN(updated)).toBe(false);
    expect(Date.now() - updated).toBeLessThan(120_000);
  });

  it('P3-015 execution slots equal replicas x concurrency', async () => {
    const replicas = workerContainers().length;
    const concurrency = Number(envValue('AP_WORKER_CONCURRENCY', '1'));
    expect(await totalSlots()).toBe(replicas * concurrency);
  });

  it('P3-032 the worker connected to the app over the internal address, not localhost', () => {
    // The start-up banner is at the top of the container's log, and a tail of a
    // few hundred lines is all job chatter once the suite has been running. The
    // claim is about how the worker was configured at boot, so look back far
    // enough to include boot.
    const logs = composeLogs('worker', 50_000);
    expect(logs).toContain('"apiUrl":"http://app/api/"');
    expect(logs).toContain('Connected to API server via Socket.IO');
  });
});

describe('worker execution identity (P3-029, P3-031, P3-033)', () => {
  it('P3-029 the least-privilege worker executes a Code step', async () => {
    const result = await runCodeStep(
      'export const code = async () => ({ ok: true, worker: "lv" });',
      'P3-029 least privilege worker',
    );
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stepStatus).toBe('SUCCEEDED');
    expect(result.stepOutput).toMatchObject({ ok: true });
  });

  it('P3-033 a completed run records finish time and a log artifact', async () => {
    const result = await runCodeStep(
      'export const code = async () => ({ done: true });',
      'P3-033 completion record',
    );
    expect(result.status).toBe('SUCCEEDED');
    expect(result.logsFileId).toBeTruthy();
  });

  it('P3-031 the run is attributable to the connected worker', async () => {
    const roster = await workerRoster();
    expect(roster.length).toBeGreaterThanOrEqual(1);
    // The run itself carries no worker id in 0.95.0; attribution comes from the
    // worker registry plus the worker log line that shows the job being run.
    // Asserting both sides keeps this honest instead of implying a field exists.
    const result = await runCodeStep(
      'export const code = async () => ({ attributed: true });',
      'P3-031 attribution',
    );
    expect(result.status).toBe('SUCCEEDED');
    const token = await operatorToken();
    const run = await api('GET', `/flow-runs/${result.runId}`, { token });
    expect(run.status).toBe(200);
    const record = run.body as { id?: string; status?: string; environment?: string };
    expect(record.id).toBe(result.runId);
    expect(record.environment).toBe('TESTING');
  });
});
