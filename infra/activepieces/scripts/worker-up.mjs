/**
 * Start the worker tier at its configured scale and wait until it is genuinely
 * ready.
 *
 *   pnpm ap:worker:up
 *
 * Distinct from `pnpm ap:worker:scale N`: this respects the scale defined by
 * Compose (`scale` in the file or whatever `--scale` was last used with) and only
 * starts what is missing. Use it after `pnpm ap:down`, or to recover a tier that
 * was drained.
 *
 * Readiness is decided by `worker-health.mjs`, not by this script: that check
 * requires registry registration, which is the only signal that proves the worker
 * authenticated and can receive jobs.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INFRA_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const COMPOSE_FILE = join(INFRA_DIR, 'compose.yaml');

function run(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', ...options });
}

const defined = run([
  'compose',
  '-f',
  COMPOSE_FILE,
  'ps',
  '--all',
  '--format',
  '{{.Names}}\t{{.State}}',
])
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.includes('activepieces-worker'));

console.log(
  `worker containers defined: ${defined.length === 0 ? 'none (scale will create 1)' : defined.join(', ')}`,
);

console.log('starting worker tier ...');
try {
  // `--no-deps` matters: the app, database and object storage must already be up,
  // and starting them implicitly here would hide an ordering problem.
  execFileSync('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d', '--no-deps', 'worker'], {
    stdio: 'inherit',
  });
} catch {
  console.error('✖ docker compose up failed');
  process.exit(1);
}

console.log('\nwaiting for readiness (containers healthy AND registered with the app) ...');
const healthScript = join(INFRA_DIR, 'scripts/worker-health.mjs');
const deadline = Date.now() + 240_000;
let lastOutput = '';

while (Date.now() < deadline) {
  try {
    lastOutput = execFileSync('node', [healthScript], { encoding: 'utf8', stdio: 'pipe' });
    if (lastOutput.includes('execution tier ready')) {
      console.log(lastOutput.trimEnd());
      process.exit(0);
    }
  } catch (error) {
    lastOutput = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}

console.error('✖ worker tier did not become ready within 240s');
if (lastOutput !== '') console.error(lastOutput.trim());
console.error(`  diagnose with: docker compose -f ${COMPOSE_FILE} logs --tail 100 worker`);
process.exit(1);
