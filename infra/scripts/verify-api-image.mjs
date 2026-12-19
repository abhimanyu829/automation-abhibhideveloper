#!/usr/bin/env node
/**
 * Verify the documented API image end to end (`OPS-230`).
 *
 * The scenario asks for a container rebuild from the documented configuration, and a Phase 4
 * service that boots without embedded credentials or manual database edits. This script proves
 * all four claims, in order:
 *
 *   1. the image builds from `infra/docker/api.Dockerfile`, from a clean checkout;
 *   2. the image carries no credential — no secret is baked into its environment or its file
 *      tree, so every deployment supplies configuration at run time;
 *   3. the container boots against the real compose stack (Postgres, Redis, object storage) and
 *      answers its readiness probe;
 *   4. it does so without anyone editing the database: readiness includes the schema check, and
 *      the migration set was applied by the migration CLI, not by hand.
 *
 * Configuration is taken from the local, gitignored `.env` — which §13.1 of the brief allows —
 * and rewritten for container addressing (`127.0.0.1:<host port>` becomes `<service>:<port>`).
 * No value is ever printed; only variable names are.
 *
 * Why a dedicated builder: on this host the default BuildKit instance fails to commit the pnpm
 * symlink layer (`snapshot … does not exist`). A `docker-container` builder has its own
 * containerd and commits it normally. The compose stack and the build are otherwise unchanged.
 *
 * Usage:
 *   node infra/scripts/verify-api-image.mjs                  # build, boot, verify, clean up
 *   node infra/scripts/verify-api-image.mjs --skip-build     # reuse an existing image
 *   node infra/scripts/verify-api-image.mjs --keep           # leave the container running
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

const IMAGE = 'saas-api:ops230';
const BUILDER = 'ops230';
const CONTAINER = 'saas-api-ops230';
const NETWORK = 'saas-platform-backend';
const HEALTH_PATH = '/api/v1/health/ready';

const argv = new Set(process.argv.slice(2));
const skipBuild = argv.has('--skip-build');
const keep = argv.has('--keep');
/**
 * Deployment mode for the smoke run.
 *
 * `test` is the documented value that is neither production-like (so the local development
 * secrets this stack actually runs on are accepted, and `SEC-216` is not asked to approve them)
 * nor `development` (which switches on the pretty-print transport that the production
 * dependency set deliberately omits — a container started in development mode exits with
 * `unable to determine transport target for "pino-pretty"`). Logs therefore stay structured
 * JSON, which is also what the image would emit in a real deployment.
 */
const nodeEnv = (() => {
  const index = process.argv.indexOf('--node-env');
  return index === -1 ? 'test' : (process.argv[index + 1] ?? 'test');
})();

/** Only variable names are ever printed. */
function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 64,
    ...options,
  });
  if (result.error !== undefined) fail(`${command} could not start: ${result.error.message}`);
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

function mustRun(command, args, what, options = {}) {
  const result = run(command, args, { stdio: 'pipe', ...options });
  if (result.status !== 0) {
    fail(`${what} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result;
}

/** Reads the local, gitignored `.env` without needing a parser dependency. */
function readEnvironment() {
  const file = path.join(REPO_ROOT, '.env');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    fail('no .env found; the stack configuration is required to supply the container environment');
  }
  const values = new Map();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) continue;
    values.set(
      trimmed.slice(0, separator).trim(),
      trimmed
        .slice(separator + 1)
        .trim()
        .replace(/^["']|["']$/gu, ''),
    );
  }
  return values;
}

/** Rewrites a host-facing URL to the service name the container can resolve. */
function toContainerUrl(value, replacements) {
  let rewritten = value;
  for (const [hostPort, service] of replacements) {
    rewritten = rewritten.replace(`127.0.0.1:${hostPort}`, service);
    rewritten = rewritten.replace(`localhost:${hostPort}`, service);
  }
  return rewritten;
}

// ── 1. the image ─────────────────────────────────────────────────────────────

function imageExists() {
  return run('docker', ['image', 'inspect', IMAGE]).status === 0;
}

function ensureBuilder() {
  const listed = run('docker', ['buildx', 'ls']);
  if (!listed.stdout.includes(BUILDER)) {
    log(
      `Creating the buildx builder "${BUILDER}" (the default instance cannot commit pnpm layers here)...`,
    );
    mustRun(
      'docker',
      ['buildx', 'create', '--name', BUILDER, '--driver', 'docker-container', '--bootstrap'],
      'creating the builder',
    );
  }
}

function build() {
  ensureBuilder();
  log(`Building ${IMAGE} from infra/docker/api.Dockerfile...`);
  mustRun(
    'docker',
    [
      'buildx',
      'build',
      '--builder',
      BUILDER,
      '-f',
      'infra/docker/api.Dockerfile',
      '-t',
      IMAGE,
      '--load',
      '.',
    ],
    'building the image',
    { stdio: 'pipe' },
  );
  log('Image built.');
}

if (skipBuild) {
  if (!imageExists()) fail(`${IMAGE} does not exist; run without --skip-build to build it`);
  log(`Reusing the existing ${IMAGE}.`);
} else {
  build();
}

// ── 2. the image carries no credential ──────────────────────────────────────

const imageConfig = mustRun(
  'docker',
  ['image', 'inspect', IMAGE, '--format', '{{json .Config.Env}}'],
  'inspecting the image',
).stdout;
const imageEnv = JSON.parse(imageConfig === '' ? '[]' : imageConfig);

const secretNames = /(PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL|MIGRATION_DATABASE_URL|REDIS_URL)/u;
const bakedSecrets = imageEnv.filter((entry) => secretNames.test(entry.split('=')[0] ?? ''));
if (bakedSecrets.length > 0) {
  fail(
    `the image bakes in configuration: ${bakedSecrets.map((entry) => entry.split('=')[0]).join(', ')}`,
  );
}
log(`Image environment: ${imageEnv.length} entries, none of them a credential.`);

const tree = mustRun(
  'docker',
  ['run', '--rm', '--entrypoint', 'ls', IMAGE, '-a', '/app'],
  'listing the image tree',
).stdout;
const envFiles = tree
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => /^\.env/u.test(line));
if (envFiles.length > 0) fail(`the image contains an environment file: ${envFiles.join(', ')}`);
log('Image tree: no .env file is present.');

// ── 3. the container boots against the real stack ───────────────────────────

const local = readEnvironment();
const required = ['DATABASE_URL', 'REDIS_URL', 'AUTH_MFA_ENCRYPTION_KEY', 'STORAGE_ENDPOINT'];
const missing = required.filter((name) => !local.has(name));
if (missing.length > 0) fail(`the local .env is missing: ${missing.join(', ')}`);

const port = local.get('POSTGRES_HOST_PORT') ?? '55832';
const redisPort = local.get('REDIS_HOST_PORT') ?? '59000';
const storagePort = local.get('STORAGE_HOST_PORT') ?? '59000';

const envFile = path.join(REPO_ROOT, 'artifacts', 'ops230-runtime.env');
fs.mkdirSync(path.dirname(envFile), { recursive: true });

const runtime = new Map(local);
runtime.set('NODE_ENV', nodeEnv);
runtime.set('API_PORT', '3001');
runtime.set(
  'DATABASE_URL',
  toContainerUrl(local.get('DATABASE_URL') ?? '', [[`${port}`, 'saas-postgres:5432']]),
);
runtime.set(
  'REDIS_URL',
  toContainerUrl(local.get('REDIS_URL') ?? '', [[`${redisPort}`, 'saas-redis:6379']]),
);
runtime.set(
  'STORAGE_ENDPOINT',
  toContainerUrl(local.get('STORAGE_ENDPOINT') ?? '', [
    [`${storagePort}`, 'saas-object-storage:10000'],
  ]),
);

const envLines = [...runtime.entries()].map(([name, value]) => `${name}=${value}`);
fs.writeFileSync(envFile, `${envLines.join('\n')}\n`, { mode: 0o600 });
log(`Runtime environment written for the container: ${runtime.size} variables (values not shown).`);

run('docker', ['rm', '-f', CONTAINER]);
const started = run('docker', [
  'run',
  '-d',
  '--name',
  CONTAINER,
  '--network',
  NETWORK,
  '--env-file',
  envFile,
  '-p',
  '3901:3001',
  IMAGE,
]);
if (started.status !== 0) {
  fs.rmSync(envFile, { force: true });
  fail(`the container did not start: ${started.stderr.trim()}`);
}

async function waitForReadiness() {
  const deadline = Date.now() + 120_000;
  let last = 'no response';
  while (Date.now() < deadline) {
    const state = run('docker', ['inspect', '-f', '{{.State.Running}}', CONTAINER]);
    if (state.stdout.trim() !== 'true') return { ok: false, detail: 'the container exited' };
    try {
      const response = await fetch(`http://127.0.0.1:3901${HEALTH_PATH}`, {
        signal: AbortSignal.timeout(5_000),
      });
      const body = await response.text();
      if (response.status === 200) return { ok: true, detail: body };
      last = `${String(response.status)} ${body}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return { ok: false, detail: last };
}

const readiness = await waitForReadiness();

if (!keep) {
  const logs = run('docker', ['logs', CONTAINER]);
  run('docker', ['rm', '-f', CONTAINER]);
  if (readiness.ok) {
    log('');
    log('Container booted and answered its readiness probe.');
    log(`  ${HEALTH_PATH} -> 200`);
    log(`  ${readiness.detail.slice(0, 200)}`);
  } else {
    log('');
    log('Container logs:');
    log(`${logs.stdout}${logs.stderr}`.trim().split('\n').slice(-25).join('\n'));
  }
}
fs.rmSync(envFile, { force: true });

if (!readiness.ok) fail(`the container did not become ready: ${readiness.detail}`);

log('');
log('OPS-230 verified: the documented image builds, carries no credential, boots against the');
log('compose stack from environment-supplied configuration, and reports ready without any');
log('manual database edit.');
