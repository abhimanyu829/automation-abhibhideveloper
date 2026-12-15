/**
 * Start / stop / inspect the local ingress tier.
 *
 *   pnpm ap:ingress:up        start the proxy and wait until it validates
 *   pnpm ap:ingress:status    report the proxy state and its root CA location
 *   pnpm ap:ingress:down      stop the proxy (the platform keeps running)
 *   pnpm ap:ingress:ca        print (do not write) the local CA certificate path
 *
 * The certificate authority is Caddy's own internal CA, generated on first start.
 * It is trusted by the test client and by nothing else. This is a local ingress
 * chain, not a public endpoint — see ADR-009.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INGRESS_DIR = dirname(fileURLToPath(import.meta.url));
const COMPOSE_FILE = join(INGRESS_DIR, 'compose.yaml');
const ROOT_CA_PATH = '/data/caddy/pki/authorities/local/root.crt';

const command = process.argv[2] ?? 'status';

function compose(args, options = {}) {
  return execFileSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    cwd: dirname(INGRESS_DIR),
    ...options,
  });
}

function containerName() {
  const names = execFileSync(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      'label=com.docker.compose.project=activepieces-ingress',
      '--format',
      '{{.Names}}',
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return names[0];
}

function status() {
  const name = containerName();
  if (name === undefined) {
    console.log('ingress: not running');
    console.log(
      '  the platform is unaffected; webhook ingress is only reachable directly on the app port',
    );
    return 0;
  }
  const detail = execFileSync(
    'docker',
    ['ps', '--filter', `name=${name}`, '--format', '{{.Status}}'],
    {
      encoding: 'utf8',
      stdio: 'pipe',
    },
  ).trim();
  console.log(`ingress container: ${name}`);
  console.log(`  status: ${detail === '' ? 'not running' : detail}`);
  console.log('  listening: https://127.0.0.1:8443 (loopback only — not a public endpoint)');
  console.log(`  local CA: ${name}:${ROOT_CA_PATH}`);
  console.log('\n  This certificate is NOT publicly trusted. Public HTTPS is BLOCKED');
  console.log('  until a domain and a real certificate are supplied (ADR-009).');
  return 0;
}

if (command === 'up') {
  // Ensure the platform network exists before attaching to it.
  try {
    execFileSync('docker', ['network', 'inspect', 'activepieces-backend'], { stdio: 'pipe' });
  } catch {
    console.error('✖ the platform network "activepieces-backend" does not exist.');
    console.error('  Bring the platform up first: pnpm ap:up');
    process.exit(1);
  }

  console.log('starting ingress tier ...');
  compose(['up', '-d', '--wait'], { stdio: 'inherit' });

  const name = containerName();
  if (name === undefined) {
    console.error('✖ the ingress container did not start');
    process.exit(1);
  }
  console.log(`\n✔ ingress up as ${name}`);
  status();
} else if (command === 'down') {
  console.log('stopping ingress tier (the platform keeps running) ...');
  compose(['down'], { stdio: 'inherit' });
  console.log('✔ ingress stopped');
} else if (command === 'ca') {
  const name = containerName();
  if (name === undefined) {
    console.error('✖ ingress is not running; there is no local CA to read');
    process.exit(1);
  }
  const certificate = execFileSync('docker', ['exec', name, 'cat', ROOT_CA_PATH], {
    encoding: 'utf8',
  });
  // The certificate is public material; printing it is safe and makes the chain
  // auditable. The private key is never exported.
  console.log(certificate.trim());
} else {
  process.exit(status());
}
