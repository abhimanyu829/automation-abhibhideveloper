/**
 * Scale the Activepieces worker tier up or down.
 *
 *   pnpm ap:worker:scale 2      -> run exactly two worker containers
 *   pnpm ap:worker:scale        -> report the current scale and slot count
 *
 * Why a script instead of a raw compose command: the number that matters is not
 * containers, it is *execution slots* (replicas x AP_WORKER_CONCURRENCY), and a
 * scale-up that exceeds the host budget turns a capacity problem into an OOM
 * problem. This refuses to go past the documented cap and prints the arithmetic.
 *
 * Compose scales a service by suffix: activepieces-worker-1, -2, ... The worker
 * service deliberately has no container_name and no static IP so this works
 * (ADR-007 / ADR-010).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const COMPOSE_FILE = join(ROOT, 'compose.yaml');
const ENV_FILE = join(ROOT, '.env');

/**
 * Hard ceiling for the local/disposable environment.
 *
 * Sized from measurement, not preference: each worker holds a sandbox capped at
 * AP_SANDBOX_MEMORY_LIMIT (1 GiB in KB terms) plus ~300-400 MiB of worker
 * process, against a container limit of 2 GiB. This host reports ~7.8 GiB usable
 * and already runs the SaaS stack and other services, so three workers is the
 * most that can be started without inviting an OOM kill that would look like a
 * random worker failure. Recorded in ADR-010.
 */
const MAX_REPLICAS = 3;

function envValue(name, fallback = '') {
  if (!existsSync(ENV_FILE)) return fallback;
  for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1);
  }
  return fallback;
}

function workers() {
  const output = execFileSync(
    'docker',
    ['ps', '-a', '--filter', 'name=activepieces-worker', '--format', '{{.Names}}\t{{.State}}'],
    { encoding: 'utf8' },
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [name, state] = line.split('\t');
      return { name, state };
    });
}

const concurrency = Number(envValue('AP_WORKER_CONCURRENCY', '1'));

function report() {
  const current = workers();
  const running = current.filter((worker) => worker.state === 'running');
  console.log(`workers:   ${running.length} running / ${current.length} defined`);
  console.log(`concurrency per worker: ${concurrency}`);
  console.log(`execution slots:        ${running.length * concurrency}`);
  console.log(
    `documented cap:         ${MAX_REPLICAS} replicas (${MAX_REPLICAS * concurrency} slots)`,
  );
  return running.length;
}

const requested = process.argv[2];

if (requested === undefined) {
  report();
  process.exit(0);
}

const replicas = Number(requested);
if (!Number.isInteger(replicas) || replicas < 0) {
  console.error(`✖ "${requested}" is not a non-negative integer replica count`);
  process.exit(1);
}
if (replicas > MAX_REPLICAS) {
  console.error(
    `✖ ${replicas} replicas exceeds the documented cap of ${MAX_REPLICAS} for this host.\n` +
      '  Each worker reserves room for a 1 GiB sandbox plus its own process; going past the\n' +
      '  cap risks an OOM kill that would masquerade as a random worker crash (ADR-010).',
  );
  process.exit(1);
}
if (replicas === 0) {
  console.error('✖ refusing to scale to zero: stopping every worker is a drain operation,');
  console.error('  not a scaling operation. Use "pnpm ap:worker:drain" or stop the stack.');
  process.exit(1);
}

console.log(`scaling worker tier to ${replicas} replica(s) ...`);
try {
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      COMPOSE_FILE,
      'up',
      '-d',
      '--no-deps',
      '--scale',
      `worker=${replicas}`,
      'worker',
    ],
    { stdio: 'inherit' },
  );
} catch {
  console.error('✖ docker compose up failed');
  process.exit(1);
}

// Wait for the new workers to report healthy rather than assuming they did.
async function waitForHealthy(replicas) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const statuses = execFileSync(
      'docker',
      ['ps', '--filter', 'name=activepieces-worker', '--format', '{{.Status}}'],
      { encoding: 'utf8' },
    );
    const healthy = (statuses.match(/\(healthy\)/g) ?? []).length;
    if (healthy >= replicas) return true;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return false;
}

const ok = await waitForHealthy(replicas);
report();
if (!ok) {
  console.error(`✖ not all ${replicas} worker(s) reported healthy within 180s`);
  process.exit(1);
}
