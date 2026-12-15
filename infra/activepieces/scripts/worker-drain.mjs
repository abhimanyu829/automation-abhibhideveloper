/**
 * Gracefully drain a worker replica.
 *
 *   pnpm ap:worker:drain                 # drain the highest-numbered replica
 *   pnpm ap:worker:drain worker-2        # drain a specific one
 *   pnpm ap:worker:drain --force         # allow draining the last replica
 *
 * Sends SIGTERM (via `docker stop`), which the worker handles on its own shutdown
 * path, then verifies two things: the container actually exited, and the remaining
 * tier is still registered with the app.
 *
 * Refusing to drain the last replica by default is deliberate. Stopping the only
 * worker looks like a successful command and leaves a platform that accepts
 * webhooks and schedules work it cannot execute — the exact failure mode this
 * project keeps guarding against.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { operatorToken, request } from './lib/api-client.mjs';

const INFRA_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const COMPOSE_FILE = join(INFRA_DIR, 'compose.yaml');

const args = process.argv.slice(2);
const force = args.includes('--force');
const explicit = args.find((arg) => !arg.startsWith('--'));

function workers() {
  return execFileSync(
    'docker',
    ['ps', '--filter', 'name=activepieces-worker', '--format', '{{.Names}}\t{{.Status}}'],
    { encoding: 'utf8', stdio: 'pipe' },
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [name, status] = line.split('\t');
      return { name, status };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

async function registryCount() {
  const token = await operatorToken();
  const response = await request('GET', '/api/v1/worker-machines?limit=100', { token });
  const body = response.body;
  const roster = Array.isArray(body) ? body : (body.data ?? []);
  return roster.length;
}

const running = workers();
if (running.length === 0) {
  console.error('✖ no worker is running; nothing to drain');
  process.exit(1);
}

if (running.length === 1 && !force) {
  console.error(
    '✖ refusing to drain the only running worker.\n' +
      '  That would leave the platform accepting webhooks and schedules it cannot\n' +
      '  execute, while every health check still looks green.\n' +
      '  Add a replica first (pnpm ap:worker:scale 2), or pass --force if you are\n' +
      '  intentionally taking the execution tier offline.',
  );
  process.exit(1);
}

const target = explicit === undefined ? running[running.length - 1].name : explicit;
const match = running.find(
  (worker) => worker.name === target || worker.name.endsWith(`-${target}`),
);
if (match === undefined) {
  console.error(
    `✖ "${target}" is not a running worker. Running: ${running.map((w) => w.name).join(', ')}`,
  );
  process.exit(1);
}

console.log(`draining ${match.name} (SIGTERM, graceful shutdown path) ...`);
try {
  execFileSync('docker', ['stop', match.name], { stdio: 'pipe', timeout: 120_000 });
} catch {
  console.error(`✖ could not stop ${match.name}`);
  process.exit(1);
}

const state = execFileSync('docker', ['inspect', match.name, '--format', '{{.State.Status}}'], {
  encoding: 'utf8',
  stdio: 'pipe',
}).trim();
if (state !== 'exited') {
  console.error(`✖ ${match.name} is "${state}" after stop, expected "exited"`);
  process.exit(1);
}

// A manually stopped container is intentionally NOT restarted by the restart
// policy; the tier heals through Compose instead.
const remaining = workers().length;
const remainingRegistered = await registryCount();

console.log(`  ${match.name}: exited`);
console.log(`  replicas running: ${remaining}`);
console.log(`  workers registered with the app: ${remainingRegistered}`);

if (remainingRegistered !== remaining) {
  console.error(
    `\n✖ registry (${remainingRegistered}) disagrees with running containers (${remaining}).\n` +
      '  The tier has not settled. Check app logs and pnpm ap:worker:health.',
  );
  process.exit(1);
}

if (remaining === 0) {
  console.log('\n! execution tier is now empty — the platform can accept work it cannot run');
} else {
  console.log(`\n✔ drained ${match.name}; ${remaining} replica(s) still serving`);
}
console.log(
  `  restore capacity with: docker compose -f ${COMPOSE_FILE} up -d --scale worker=N worker`,
);
