/**
 * Report whether the execution tier can actually run work.
 *
 *   pnpm ap:worker:health
 *
 * Exits non-zero unless all of the following hold, in this order of distrust:
 *
 *   1. every worker container is running and reports `healthy`
 *   2. each worker's own health endpoint answers on AP_PORT with {"status":"ok"}
 *   3. the app's worker registry lists the expected number of workers, each with a
 *      fresh heartbeat — which is the only signal that proves the socket
 *      handshake authenticated
 *
 * Step 3 is the one that matters. A container can be `healthy` and still be
 * useless (Phase 2: healthy containers, green endpoints, every run failing), so a
 * green result here requires registration, not just liveness.
 */

import { execFileSync } from 'node:child_process';

import { envValue, operatorToken, request } from './lib/api-client.mjs';

const HEALTHY_STALE_MS = 120_000;

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', ...options });
}

const problems = [];
const notes = [];

// ── 1. containers ───────────────────────────────────────────────────────────

const containers = docker([
  'ps',
  '--filter',
  'name=activepieces-worker',
  '--format',
  '{{.Names}}\t{{.Status}}',
])
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line !== '')
  .map((line) => {
    const [name, status] = line.split('\t');
    return { name, status };
  });

if (containers.length === 0) {
  problems.push('no worker container is running');
} else {
  for (const container of containers) {
    if (!/\(healthy\)/.test(container.status)) {
      problems.push(`${container.name} is not healthy: ${container.status}`);
    }
  }
  notes.push(`containers: ${containers.map((c) => `${c.name}=${c.status}`).join(', ')}`);
}

// ── 2. each worker's own health endpoint ────────────────────────────────────
//
// Addressed by container name, not by service name: `docker compose exec worker`
// would reach only the first replica and report its health for the whole tier.

const HEALTH_PROBE =
  "fetch('http://127.0.0.1:80/api/v1/health').then(r=>r.text().then(t=>{console.log(r.status,t);process.exit(r.ok?0:1)})).catch(e=>{console.log('ERR',e.message);process.exit(1)})";

for (const container of containers) {
  try {
    const output = docker(['exec', container.name, 'node', '-e', HEALTH_PROBE]);
    if (!output.includes('200')) {
      problems.push(`${container.name} health endpoint did not return 200`);
    }
    notes.push(`${container.name} health: ${output.trim()}`);
  } catch (error) {
    if (error.stdout?.includes('200')) {
      notes.push(`${container.name} health: ${error.stdout.trim()}`);
      continue;
    }
    problems.push(
      `${container.name} health endpoint unreachable: ${String(error.message).split('\n')[0]}`,
    );
  }
}

// ── 3. registry (the signal that proves authentication) ─────────────────────

const expectedReplicas = containers.length;
const concurrency = Number(envValue('AP_WORKER_CONCURRENCY', '1'));

try {
  const token = await operatorToken();
  const response = await request('GET', '/api/v1/worker-machines?limit=100', { token });
  if (response.status !== 200) {
    problems.push(`GET /worker-machines -> HTTP ${response.status}`);
  } else {
    const body = response.body;
    const roster = Array.isArray(body) ? body : (body.data ?? []);
    if (roster.length !== expectedReplicas) {
      problems.push(
        `app registry lists ${roster.length} worker(s) but ${expectedReplicas} container(s) are running`,
      );
    }
    for (const worker of roster) {
      const stamp = Date.parse(worker.updated ?? worker.created ?? '');
      if (Number.isNaN(stamp)) {
        problems.push(`worker ${worker.workerId ?? worker.id} has no usable heartbeat timestamp`);
      } else if (Date.now() - stamp > HEALTHY_STALE_MS) {
        problems.push(
          `worker ${worker.workerId ?? worker.id} heartbeat is ${Math.round((Date.now() - stamp) / 1000)}s old`,
        );
      }
    }
    notes.push(`registry: ${roster.length} worker(s), slots=${roster.length * concurrency}`);
  }
} catch (error) {
  problems.push(`registry check failed: ${error.message.split('\n')[0]}`);
}

// ── verdict ─────────────────────────────────────────────────────────────────

for (const note of notes) console.log(`  ${note}`);

if (problems.length > 0) {
  console.error('\n✖ execution tier is not ready:');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(
    '\n  A healthy container is not a ready worker. See docs/phase-3/failure-recovery.md §3\n' +
      '  if runs are failing while everything here looks green.',
  );
  process.exit(1);
}

console.log(
  `\n✔ execution tier ready: ${expectedReplicas} worker(s), ${expectedReplicas * concurrency} slot(s)`,
);
