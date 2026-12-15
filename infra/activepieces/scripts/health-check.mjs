#!/usr/bin/env node
/**
 * Health check for the Activepieces deployment.
 *
 * Checks, in order:
 *   1. every container is running and, where a healthcheck exists, healthy,
 *   2. the documented liveness endpoint answers on the published port,
 *   3. the health payload does not leak internal topology or credentials.
 *
 * Deliberately does NOT report "all good" from the health endpoint alone: a
 * running container is not a working platform, so container state and the HTTP
 * probe are reported separately.
 *
 * Usage: node infra/activepieces/scripts/health-check.mjs [--json]
 * Exit: 0 healthy, 1 unhealthy, 2 could not read configuration.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ENV_FILE = join(ROOT, '.env');
const COMPOSE_FILE = join(ROOT, 'compose.yaml');
const jsonOutput = process.argv.includes('--json');

if (!existsSync(ENV_FILE)) {
  console.error('✖ infra/activepieces/.env not found - run "pnpm ap:setup-env"');
  process.exit(2);
}

const env = new Map();
for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line === '' || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  env.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
}

const hostPort = env.get('AP_HOST_PORT') || '8080';
const baseUrl = `http://127.0.0.1:${hostPort}`;
const report = { baseUrl, containers: [], http: null, problems: [] };

// ── 1. Container state ─────────────────────────────────────────────────────
try {
  const raw = execFileSync('docker', ['compose', '-f', COMPOSE_FILE, 'ps', '--format', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
  for (const line of lines) {
    const parsed = JSON.parse(line);
    report.containers.push({
      service: parsed.Service ?? '?',
      name: parsed.Name ?? '?',
      state: parsed.State ?? '?',
      health: parsed.Health ?? '',
    });
  }
} catch (error) {
  report.problems.push(`docker compose ps failed: ${error.message.split('\n')[0]}`);
}

const EXPECTED = ['app', 'worker', 'postgres', 'redis', 'object-storage'];
for (const service of EXPECTED) {
  const container = report.containers.find((c) => c.service === service);
  if (!container) {
    report.problems.push(`${service}: not running`);
    continue;
  }
  if (container.state !== 'running') {
    report.problems.push(`${service}: state is "${container.state}", expected "running"`);
  }
  // The worker has no HTTP endpoint and therefore no healthcheck; "running" is
  // all that can be asserted from outside the process.
  if (container.health !== '' && container.health !== 'healthy') {
    report.problems.push(`${service}: health is "${container.health}", expected "healthy"`);
  }
}

// ── 2. Liveness endpoint ───────────────────────────────────────────────────
const healthUrl = `${baseUrl}/api/v1/health`;
try {
  const response = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  report.http = { url: healthUrl, status: response.status, body: text.slice(0, 400) };
  if (!response.ok) {
    report.problems.push(`${healthUrl} answered HTTP ${response.status}`);
  }
  // ── 3. Leak check ────────────────────────────────────────────────────────
  const leakPatterns = [
    /AP_ENCRYPTION_KEY/i,
    /AP_JWT_SECRET/i,
    /AP_POSTGRES_PASSWORD/i,
    /password/i,
    /postgres:\/\//i,
    /redis:\/\//i,
    /ap_local_access/i,
    /127\.0\.0\.1:55833/,
    /127\.0\.0\.1:56380/,
  ];
  for (const pattern of leakPatterns) {
    if (pattern.test(text)) {
      report.problems.push(
        `health response matches a leak pattern (${pattern}) - inspect /api/v1/health`,
      );
    }
  }
} catch (error) {
  report.problems.push(`${healthUrl} is unreachable: ${error.message.split('\n')[0]}`);
}

// ── Report ─────────────────────────────────────────────────────────────────
if (jsonOutput) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`Activepieces health at ${baseUrl}`);
  for (const container of report.containers) {
    const suffix = container.health ? ` (${container.health})` : '';
    console.log(`  ${container.service.padEnd(16)} ${container.state}${suffix}`);
  }
  if (report.http) {
    console.log(`  /api/v1/health   HTTP ${report.http.status}`);
    console.log(`  body             ${report.http.body.replace(/\s+/g, ' ').trim()}`);
  }
  if (report.problems.length === 0) {
    console.log('✔ deployment is healthy');
  } else {
    console.error(`✖ ${report.problems.length} problem(s):`);
    for (const problem of report.problems) console.error(`  - ${problem}`);
  }
}

process.exit(report.problems.length === 0 ? 0 : 1);
