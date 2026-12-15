#!/usr/bin/env node
/**
 * Generate infra/activepieces/.env from .env.example with real local secrets.
 *
 * Why this exists instead of the vendor's tools/deploy.sh: that script needs
 * `openssl`, and its own documentation warns it "will still report success while
 * leaving the values blank" when openssl is missing. A silent blank secret is
 * exactly the failure this repository cannot ship, so generation happens in the
 * Node runtime that the project already pins, and every generated value is
 * verified before the file is written.
 *
 * Never prints a secret value: only the names that were generated and the length
 * of each, which is enough to spot an empty or truncated value.
 *
 * Usage:
 *   node infra/activepieces/scripts/setup-env.mjs            # create .env if absent
 *   node infra/activepieces/scripts/setup-env.mjs --force    # regenerate from scratch
 *   node infra/activepieces/scripts/setup-env.mjs --check    # verify an existing .env
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mintWorkerToken } from './lib/worker-token.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const EXAMPLE = join(ROOT, '.env.example');
const TARGET = join(ROOT, '.env');

const args = new Set(process.argv.slice(2));
const force = args.has('--force');
const check = args.has('--check');

/**
 * Placeholder -> value. Produced exactly once per run, in this order, because
 * CHANGE_ME_WORKER_TOKEN must be signed by the very AP_JWT_SECRET that is
 * written to the file in the same run (see lib/worker-token.mjs).
 *
 * Lengths follow the vendor's own documented commands:
 *   AP_ENCRYPTION_KEY  = openssl rand -hex 16  -> 32 hex chars (16 bytes)
 *   AP_JWT_SECRET      = openssl rand -hex 32  -> 64 hex chars (32 bytes)
 *   AP_POSTGRES_PASSWORD, AP_REDIS_PASSWORD    -> openssl rand -hex 32
 */
const GENERATED_VALUES = (() => {
  const values = {
    CHANGE_ME_ENCRYPTION_KEY: randomBytes(16).toString('hex'),
    CHANGE_ME_JWT_SECRET: randomBytes(32).toString('hex'),
    CHANGE_ME_POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
    CHANGE_ME_POSTGRES_SUPERUSER_PASSWORD: randomBytes(32).toString('hex'),
    CHANGE_ME_REDIS_PASSWORD: randomBytes(32).toString('hex'),
    CHANGE_ME_S3_SECRET_ACCESS_KEY: randomBytes(32).toString('hex'),
    // Access key IDs are identifiers, not secrets; a stable readable value makes
    // local debugging of 403s far easier. The paired secret above is generated.
    CHANGE_ME_S3_ACCESS_KEY_ID: 'ap_local_access',
    // The bootstrap platform operator for the local stack. Generated here so that
    // no working credential is ever written into the repository or the docs.
    CHANGE_ME_OPERATOR_PASSWORD: randomBytes(24).toString('hex'),
  };
  // A pre-signed WORKER principal token, so the worker never needs the JWT
  // signing secret itself. Re-mint with "pnpm ap:worker-token".
  values.CHANGE_ME_WORKER_TOKEN = mintWorkerToken(values.CHANGE_ME_JWT_SECRET);
  return values;
})();

function parseEnvFile(text) {
  const entries = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    entries.set(line.slice(0, eq).trim(), line.slice(eq + 1));
  }
  return entries;
}

function reportMissing(entries) {
  const problems = [];
  for (const key of [
    'AP_ENCRYPTION_KEY',
    'AP_JWT_SECRET',
    'AP_POSTGRES_PASSWORD',
    'AP_POSTGRES_SUPERUSER_PASSWORD',
    'AP_REDIS_PASSWORD',
    'AP_S3_ACCESS_KEY_ID',
    'AP_S3_SECRET_ACCESS_KEY',
    'AP_OPERATOR_PASSWORD',
    'AP_WORKER_TOKEN',
  ]) {
    const value = entries.get(key);
    if (value === undefined) problems.push(`${key} is missing`);
    else if (value === '') problems.push(`${key} is empty`);
    else if (/CHANGE_ME/.test(value)) problems.push(`${key} still holds a placeholder`);
  }
  return problems;
}

/** Placeholder -> the environment variable it ends up in. */
const PLACEHOLDER_TO_VARIABLE = {
  CHANGE_ME_ENCRYPTION_KEY: 'AP_ENCRYPTION_KEY',
  CHANGE_ME_JWT_SECRET: 'AP_JWT_SECRET',
  CHANGE_ME_POSTGRES_PASSWORD: 'AP_POSTGRES_PASSWORD',
  CHANGE_ME_POSTGRES_SUPERUSER_PASSWORD: 'AP_POSTGRES_SUPERUSER_PASSWORD',
  CHANGE_ME_REDIS_PASSWORD: 'AP_REDIS_PASSWORD',
  CHANGE_ME_S3_SECRET_ACCESS_KEY: 'AP_S3_SECRET_ACCESS_KEY',
  CHANGE_ME_S3_ACCESS_KEY_ID: 'AP_S3_ACCESS_KEY_ID',
  CHANGE_ME_OPERATOR_PASSWORD: 'AP_OPERATOR_PASSWORD',
  CHANGE_ME_WORKER_TOKEN: 'AP_WORKER_TOKEN',
};

/** Lengths only — never the values — so an empty or truncated secret is visible. */
function describe(entries) {
  return Object.values(PLACEHOLDER_TO_VARIABLE)
    .map((variable) => `  ${variable.padEnd(34)} ${(entries.get(variable) ?? '').length} chars`)
    .join('\n');
}

if (check) {
  if (!existsSync(TARGET)) {
    console.error('✖ infra/activepieces/.env does not exist - run: pnpm ap:setup-env');
    process.exit(1);
  }
  const entries = parseEnvFile(readFileSync(TARGET, 'utf8'));
  const problems = reportMissing(entries);
  if (problems.length > 0) {
    console.error('✖ infra/activepieces/.env is incomplete:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log('✔ infra/activepieces/.env is present and holds no placeholders');
  console.log(describe(entries));
  process.exit(0);
}

if (existsSync(TARGET) && !force) {
  console.log('• infra/activepieces/.env already exists - leaving it untouched');
  console.log('  (regenerate with: pnpm ap:setup-env -- --force)');
  const problems = reportMissing(parseEnvFile(readFileSync(TARGET, 'utf8')));
  if (problems.length > 0) {
    console.error('✖ but it is incomplete:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  process.exit(0);
}

let text = readFileSync(EXAMPLE, 'utf8');
const generated = new Map();
for (const [placeholder, value] of Object.entries(GENERATED_VALUES)) {
  if (!text.includes(placeholder)) continue;
  text = text.split(placeholder).join(value);
  generated.set(placeholder, value);
}

// Guard against a generator silently producing nothing, and against any
// placeholder this script does not know how to fill.
if (text.includes('CHANGE_ME')) {
  const remaining = [...new Set(text.match(/CHANGE_ME[A-Z0-9_]*/g) ?? [])];
  console.error('✖ unhandled placeholder(s) in .env.example:', remaining.join(', '));
  process.exit(1);
}

writeFileSync(TARGET, text, { encoding: 'utf8', mode: 0o600 });

const entries = parseEnvFile(text);
const problems = reportMissing(entries);
if (problems.length > 0) {
  console.error('✖ generated .env failed its own validation:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`✔ wrote infra/activepieces/.env (${generated.size} secrets generated)`);
console.log(describe(entries));
console.log('  Secrets are local-only. Back this file up before trusting it with data:');
console.log('  without AP_ENCRYPTION_KEY, stored connections cannot be decrypted.');
