/**
 * Mint / rotate AP_WORKER_TOKEN in infra/activepieces/.env.
 *
 *   pnpm ap:worker-token            show whether the current token is valid
 *   pnpm ap:worker-token --rotate   replace it with a freshly minted token
 *
 * Why a separate command: the token is signed by AP_JWT_SECRET, so it has to be
 * re-minted whenever that secret changes — and `pnpm ap:setup-env --force`
 * regenerates everything, which invalidates any token a running worker holds.
 * validate-config.mjs performs the same check before every deploy, so a stale
 * token fails fast instead of appearing as a worker that never authenticates.
 *
 * The token value is NEVER printed. Rotation is not a revocation mechanism in
 * 0.95.0: the app validates the token by signature only, so a previously issued
 * token stays valid until its own expiry (see ADR-007).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintWorkerToken, verifyWorkerToken } from './lib/worker-token.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TARGET = join(ROOT, '.env');
const rotate = process.argv.includes('--rotate');

if (!existsSync(TARGET)) {
  console.error('✖ infra/activepieces/.env does not exist - run: pnpm ap:setup-env');
  process.exit(1);
}

const text = readFileSync(TARGET, 'utf8');

function envValue(name) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1);
  }
  return undefined;
}

const jwtSecret = envValue('AP_JWT_SECRET');
if (!jwtSecret) {
  console.error('✖ AP_JWT_SECRET is missing from .env - run: pnpm ap:setup-env');
  process.exit(1);
}

if (!rotate) {
  const token = envValue('AP_WORKER_TOKEN');
  if (!token) {
    console.error('✖ AP_WORKER_TOKEN is missing - run: pnpm ap:worker-token --rotate');
    process.exit(1);
  }
  const problems = verifyWorkerToken(token, jwtSecret);
  if (problems.length > 0) {
    console.error('✖ the current AP_WORKER_TOKEN is not usable:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`✔ AP_WORKER_TOKEN is valid for the current AP_JWT_SECRET (${token.length} chars)`);
  process.exit(0);
}

const replacement = mintWorkerToken(jwtSecret);
const updated = /^AP_WORKER_TOKEN=.*$/m.test(text)
  ? text.replace(/^AP_WORKER_TOKEN=.*$/m, `AP_WORKER_TOKEN=${replacement}`)
  : `${text.replace(/\s*$/, '')}\nAP_WORKER_TOKEN=${replacement}\n`;

writeFileSync(TARGET, updated, { encoding: 'utf8', mode: 0o600 });

const problems = verifyWorkerToken(replacement, jwtSecret);
if (problems.length > 0) {
  console.error('✖ the freshly minted token failed its own verification:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`✔ rotated AP_WORKER_TOKEN (${replacement.length} chars, value not printed)`);
console.log('  Restart the workers to pick it up:');
console.log(
  '    docker compose -f infra/activepieces/compose.yaml up -d --no-deps --no-recreate worker',
);
console.log('  Note: 0.95.0 validates worker tokens by signature only, so the previous token');
console.log('  stays valid until its own expiry. Rotation is not revocation (ADR-007).');
