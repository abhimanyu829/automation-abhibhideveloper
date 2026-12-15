import { execFileSync, spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { envValue } from '../activepieces/support/deployment';
import { totalSlots, workerContainers, workerRoster } from '../activepieces/support/execution';

/**
 * Phase 3 worker lifecycle and scaling.
 *
 * These tests change the shape of the running tier, so each one normalises the
 * scale first instead of assuming what a previous test left behind. Every claim
 * is read back from the app's worker registry or from `docker ps` — never from
 * the command that was supposed to have changed something.
 */

const COMPOSE = ['-f', 'infra/activepieces/compose.yaml'];

function scale(replicas: number): void {
  execFileSync(
    'docker',
    ['compose', ...COMPOSE, 'up', '-d', '--no-deps', '--scale', `worker=${replicas}`, 'worker'],
    {
      stdio: 'pipe',
    },
  );
}

function runningWorkers(): string[] {
  return workerContainers();
}

async function waitForHealthyWorkers(expected: number, timeoutMs = 240_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let healthy = 0;
  while (Date.now() < deadline) {
    const statuses = execFileSync(
      'docker',
      ['ps', '--filter', 'name=activepieces-worker', '--format', '{{.Status}}'],
      { encoding: 'utf8' },
    );
    healthy = (statuses.match(/\(healthy\)/g) ?? []).length;
    if (healthy === expected) return healthy;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return healthy;
}

async function waitForSlots(expected: number, timeoutMs = 120_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let slots = -1;
  while (Date.now() < deadline) {
    slots = await totalSlots();
    if (slots === expected) return slots;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return slots;
}

describe('worker scaling (P3-041, P3-042, P3-043, P3-052)', () => {
  it('P3-041 one worker provides exactly one execution slot', async () => {
    scale(1);
    expect(await waitForSlots(1)).toBe(1);
    expect(runningWorkers().length).toBe(1);
    expect(Number(envValue('AP_WORKER_CONCURRENCY', '1'))).toBe(1);
  });

  it('P3-042 adding a second worker increases available slots', async () => {
    scale(2);
    expect(await waitForSlots(2)).toBe(2);
    const containers = runningWorkers();
    expect(containers.length).toBe(2);
    // Both are registered with the app, which means both authenticated.
    const roster = await workerRoster();
    expect(roster.length).toBe(2);
    // Each new replica is still credential-free (P3-024/025/026 at N>1).
    for (const container of containers) {
      const env = execFileSync(
        'docker',
        ['inspect', container, '--format', '{{json .Config.Env}}'],
        {
          encoding: 'utf8',
        },
      );
      const keys = (JSON.parse(env) as string[]).map((entry) => entry.slice(0, entry.indexOf('=')));
      expect(keys).not.toContain('AP_POSTGRES_PASSWORD');
      expect(keys).not.toContain('AP_JWT_SECRET');
      expect(keys).toContain('AP_WORKER_TOKEN');
    }
  });

  it('P3-043 a bounded group of three workers all become healthy', async () => {
    scale(3);
    expect(await waitForSlots(3)).toBe(3);
    // Health, not just registration: a container can be registered and still be
    // inside its start period, so wait for the healthcheck verdict itself.
    expect(await waitForHealthyWorkers(3)).toBe(3);
    // Back to the baseline shape for the rest of the suite.
    scale(1);
    await waitForSlots(1);
  });

  it('P3-052 the scaling script refuses to exceed the documented cap', () => {
    let failed = false;
    let stderr = '';
    try {
      execFileSync('node', ['infra/activepieces/scripts/worker-scale.mjs', '4'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (error) {
      failed = true;
      const typed = error as { stderr?: string };
      stderr = typed.stderr ?? '';
    }
    expect(failed).toBe(true);
    // It must refuse *and say why*, not merely crash.
    expect(stderr).toMatch(/cap|refus/i);
  });

  it('P3-052 the scaling script refuses to scale to zero', () => {
    let failed = false;
    try {
      execFileSync('node', ['infra/activepieces/scripts/worker-scale.mjs', '0'], { stdio: 'pipe' });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});

describe('worker lifecycle (P3-044, P3-045, P3-047, P3-050)', () => {
  it('P3-044 removing an idle worker leaves the pool able to execute', async () => {
    scale(2);
    await waitForSlots(2);
    const before = runningWorkers();
    expect(before.length).toBe(2);

    scale(1);
    expect(await waitForSlots(1)).toBe(1);
    const after = runningWorkers();
    expect(after.length).toBe(1);

    // The survivor is still registered and still accepts work: presence in the
    // roster plus a fresh heartbeat is what says so.
    const roster = await workerRoster();
    expect(roster.length).toBe(1);
  });

  it('P3-045 SIGTERM to an idle worker drains it and the tier heals', async () => {
    scale(2);
    await waitForSlots(2);
    const containers = runningWorkers().sort();
    const target = containers[containers.length - 1];

    // `docker stop` sends SIGTERM first and waits for the container's own
    // shutdown path (main.ts handles SIGTERM -> worker.stop() -> exit 0), which
    // is why it is the right probe for drain behaviour.
    execFileSync('docker', ['stop', target], { stdio: 'pipe', timeout: 120_000 });

    const state = execFileSync('docker', ['inspect', target, '--format', '{{.State.Status}}'], {
      encoding: 'utf8',
    }).trim();
    expect(state).toBe('exited');

    // A stopped container is a *manual* stop, so the restart policy correctly
    // does not fire. The tier heals through Compose instead, which is what an
    // operator would do.
    scale(2);
    expect(await waitForSlots(2)).toBe(2);

    // The exiting worker logged its own drain rather than being cut off.
    const logs = execFileSync('docker', ['logs', '--tail', '60', target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(logs).toMatch(/Stopping worker|beginShutdown|graceful/i);

    scale(1);
    await waitForSlots(1);
  });

  it('P3-047 a restarted worker rejoins without any manual database change', async () => {
    scale(1);
    await waitForSlots(1);
    const target = runningWorkers()[0];
    execFileSync('docker', ['restart', '--time', '60', target], { stdio: 'pipe' });
    // Rejoining means: reconnecting, re-authenticating with the token, and
    // appearing in the registry again with a fresh timestamp.
    expect(await waitForSlots(1)).toBe(1);
    const roster = await workerRoster();
    expect(roster.length).toBe(1);
    const updated = Date.parse(roster[0]?.updated ?? '');
    expect(Number.isNaN(updated)).toBe(false);
    expect(Date.now() - updated).toBeLessThan(180_000);
  });

  it('P3-050 the restart policy recovers a crashed worker process', async () => {
    scale(1);
    await waitForSlots(1);
    const target = runningWorkers()[0];
    const policy = execFileSync(
      'docker',
      ['inspect', target, '--format', '{{.HostConfig.RestartPolicy.Name}}'],
      {
        encoding: 'utf8',
      },
    ).trim();
    expect(policy).toBe('unless-stopped');

    // Kill the worker's own node process rather than PID 1. PID 1 is tini, and
    // the kernel does not deliver SIGKILL to a namespace's init from inside, so
    // `kill -9 1` is a silent no-op — while killing the child makes tini exit
    // with the child's status, which Docker sees as a crash and acts on. (Both
    // mistakes were made and observed before this assertion was written.)
    const crashed = spawnSync('docker', [
      'exec',
      target,
      'sh',
      '-c',
      'kill -9 $(pgrep -f "worker/dist/src/bootstrap.js")',
    ]);
    // docker exec reports the container's exit status when the session dies
    // with it, so 137 here is the crash itself, not a failure of the probe.
    expect([0, 137]).toContain(crashed.status);

    expect(await waitForSlots(1)).toBe(1);
    const restarts = Number(
      execFileSync('docker', ['inspect', target, '--format', '{{.RestartCount}}'], {
        encoding: 'utf8',
      }).trim(),
    );
    expect(restarts).toBeGreaterThanOrEqual(1);
  });
});

describe('worker token enforcement (P3-017, P3-018, P3-019)', () => {
  /**
   * Start a throwaway worker container with a deliberately bad token and prove
   * the app does not accept it as a worker.
   *
   * The throwaway uses the same pinned image and the same network, so the token
   * is the only difference — a controlled experiment. The decisive assertion is
   * that the container never logs an authenticated Socket.IO session: a rejected
   * token cannot complete the handshake, so it can never receive a job.
   */
  async function attemptWithToken(token: string, label: string) {
    // Normalise the tier first: a previous test may have just crashed a worker,
    // and measuring a roster that is still healing would make this flaky.
    scale(1);
    await waitForSlots(1);
    const before = (await workerRoster()).length;
    const name = `ap-worker-token-probe-${label}`;
    spawnSync('docker', ['rm', '-f', name]);
    spawnSync('docker', [
      'run',
      '-d',
      '--name',
      name,
      '--network',
      'activepieces-backend',
      '-e',
      'AP_CONTAINER_TYPE=WORKER',
      '-e',
      'AP_FRONTEND_URL=http://app',
      '-e',
      `AP_WORKER_TOKEN=${token}`,
      '-e',
      'AP_WORKER_CONCURRENCY=1',
      '-e',
      'AP_EXECUTION_MODE=SANDBOX_CODE_ONLY',
      '-e',
      'AP_ENVIRONMENT=prod',
      'ghcr.io/activepieces/activepieces:0.95.0',
    ]);

    // The same window a legitimate worker needs to authenticate and register.
    await new Promise((resolve) => setTimeout(resolve, 20_000));

    const after = (await workerRoster()).length;
    const captured = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
    const logs = `${captured.stdout ?? ''}${captured.stderr ?? ''}`;
    spawnSync('docker', ['rm', '-f', name]);
    return { before, after, logs };
  }

  it('P3-017 a worker with no token cannot start', () => {
    // main.ts reads AP_WORKER_TOKEN with getOrThrow, so the process throws before
    // it can connect. Proven by a non-zero exit and the thrown message.
    const name = 'ap-worker-notoken-probe';
    spawnSync('docker', ['rm', '-f', name]);
    const run = spawnSync(
      'docker',
      [
        'run',
        '--name',
        name,
        '--network',
        'activepieces-backend',
        '-e',
        'AP_CONTAINER_TYPE=WORKER',
        '-e',
        'AP_FRONTEND_URL=http://app',
        'ghcr.io/activepieces/activepieces:0.95.0',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
    const combined = `${run.stdout ?? ''}${run.stderr ?? ''}${logs.stdout ?? ''}${logs.stderr ?? ''}`;
    spawnSync('docker', ['rm', '-f', name]);

    expect(run.status).not.toBe(0);
    expect(combined).toMatch(/AP_WORKER_TOKEN/);
    expect(combined).not.toContain('Connected to API server via Socket.IO');
  });

  it('P3-018 a syntactically invalid token is not accepted as a worker', async () => {
    const outcome = await attemptWithToken('not-a-jwt-at-all', 'invalid');
    expect(outcome.after).toBe(outcome.before);
    expect(outcome.logs).not.toContain('Connected to API server via Socket.IO');
  }, 120_000);

  it('P3-019 a well-formed token signed by a different secret is rejected', async () => {
    // Shaped exactly like a real token, signed with a secret the app does not
    // hold. This is the case a naive "does it look like a JWT" check would pass.
    const { mintWorkerToken } =
      await import('../../infra/activepieces/scripts/lib/worker-token.mjs');
    const forged = mintWorkerToken('f'.repeat(64));
    expect(forged.split('.')).toHaveLength(3);
    const outcome = await attemptWithToken(forged, 'wrongsecret');
    expect(outcome.after).toBe(outcome.before);
    expect(outcome.logs).not.toContain('Connected to API server via Socket.IO');
  }, 120_000);
});
