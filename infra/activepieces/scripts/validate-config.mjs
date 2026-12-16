#!/usr/bin/env node
/**
 * Fail-closed validation of the Activepieces deployment configuration.
 *
 * Activepieces 0.95.0 refuses to start on an invalid variable, but it validates
 * against *its* defaults and it cannot know our policy. This script checks the
 * things that matter for this deployment before anything is started, so a bad
 * value is a clear error on the operator's terminal rather than a crash loop
 * inside a container:
 *
 *   * required values are present, non-empty, and not placeholders,
 *   * formats match the vendor's documented generators (hex lengths, ports),
 *   * booleans are exactly `true`/`false` and numbers are whole and in range,
 *   * enums are one of the documented values,
 *   * the security posture we decided on is actually the posture configured
 *     (no UNSANDBOXED, no permissive egress, no telemetry),
 *   * no SaaS-platform credential, port, or bucket has been reused.
 *
 * Usage:
 *   node infra/activepieces/scripts/validate-config.mjs
 *   node infra/activepieces/scripts/validate-config.mjs --file <path>
 *
 * Exit codes: 0 valid, 1 invalid configuration, 2 the file could not be read.
 * Never prints a secret value — only variable names and what was wrong.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWorkerToken } from './lib/worker-token.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = join(HERE, '..', '.env');

const argv = process.argv.slice(2);
const fileFlagIndex = argv.indexOf('--file');
const filePath =
  fileFlagIndex !== -1 && argv[fileFlagIndex + 1] ? argv[fileFlagIndex + 1] : DEFAULT_FILE;

if (!existsSync(filePath)) {
  console.error(`✖ configuration file not found: ${filePath}`);
  console.error('  run "pnpm ap:setup-env" to create it from .env.example');
  process.exit(2);
}

const entries = new Map();
for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line === '' || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  entries.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
}

const failures = [];
const warnings = [];
const get = (key) => entries.get(key);

function fail(key, message) {
  failures.push(`${key}: ${message}`);
}
function warn(key, message) {
  warnings.push(`${key}: ${message}`);
}

function required(key) {
  const value = get(key);
  if (value === undefined || value === '') {
    fail(key, 'is required but missing or empty');
    return undefined;
  }
  if (/CHANGE_ME/.test(value)) {
    fail(key, 'still holds a .env.example placeholder');
    return undefined;
  }
  return value;
}

/** A hex secret of an exactly expected length. */
function hexSecret(key, lengths, { required: isRequired = true } = {}) {
  const value = isRequired ? required(key) : get(key);
  if (value === undefined || value === '') return undefined;
  if (!/^[0-9a-f]+$/.test(value)) {
    fail(key, 'must be lowercase hexadecimal');
    return undefined;
  }
  if (!lengths.includes(value.length)) {
    fail(key, `must be ${lengths.join(' or ')} hex characters, found ${value.length}`);
    return undefined;
  }
  return value;
}

function oneOf(key, allowed, { required: isRequired = true } = {}) {
  const value = isRequired ? required(key) : get(key);
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) {
    fail(key, `must be one of ${allowed.join(' | ')} (found "${value}")`);
    return undefined;
  }
  return value;
}

function bool(key, expected) {
  const value = required(key);
  if (value === undefined) return undefined;
  if (value !== 'true' && value !== 'false') {
    fail(key, `must be exactly "true" or "false" (found "${value}")`);
    return undefined;
  }
  const parsed = value === 'true';
  if (expected !== undefined && parsed !== expected) {
    fail(key, `must be "${expected}" for this deployment (found "${value}")`);
  }
  return parsed;
}

function integer(key, { min, max, required: isRequired = true } = {}) {
  const value = isRequired ? required(key) : get(key);
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) {
    fail(key, `must be a whole number (found "${value}")`);
    return undefined;
  }
  const parsed = Number(value);
  if (min !== undefined && parsed < min) fail(key, `must be >= ${min} (found ${parsed})`);
  if (max !== undefined && parsed > max) fail(key, `must be <= ${max} (found ${parsed})`);
  return parsed;
}

function url(key, { protocols = ['http:', 'https:'] } = {}) {
  const value = required(key);
  if (value === undefined) return undefined;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(key, 'must be an absolute URL');
    return undefined;
  }
  if (!protocols.includes(parsed.protocol)) {
    fail(key, `must use ${protocols.join(' or ')}`);
  }
  return parsed;
}

// ── Core ────────────────────────────────────────────────────────────────────
oneOf('AP_EDITION', ['ce', 'ee']);
oneOf('AP_ENVIRONMENT', ['dev', 'prod']);
url('AP_FRONTEND_URL');
// 16 bytes: the vendor generates it with `openssl rand -hex 16`.
hexSecret('AP_ENCRYPTION_KEY', [32]);
// 32 bytes: the vendor generates it with `openssl rand -hex 32`.
hexSecret('AP_JWT_SECRET', [64]);
bool('AP_TELEMETRY_ENABLED', false);

// ── Worker identity ─────────────────────────────────────────────────────────
// The worker authenticates with a pre-signed WORKER token rather than with the
// JWT signing secret, so the token is a required, independently validated
// credential. Verify it exactly as the app will (HS256 signature against
// AP_JWT_SECRET plus the claims it reads), so that a token left over from an
// earlier secret — or minted from the wrong one — fails here instead of showing
// up as a worker that starts, reports healthy, and never accepts a job.
{
  const workerToken = required('AP_WORKER_TOKEN');
  const jwtSecret = get('AP_JWT_SECRET');
  if (workerToken !== undefined && jwtSecret !== undefined) {
    for (const problem of verifyWorkerToken(workerToken, jwtSecret)) {
      fail('AP_WORKER_TOKEN', problem);
    }
  }
}

// ── Database ────────────────────────────────────────────────────────────────
oneOf('AP_DB_TYPE', ['POSTGRES']);
required('AP_POSTGRES_HOST');
integer('AP_POSTGRES_PORT', { min: 1, max: 65535 });
required('AP_POSTGRES_DATABASE');
required('AP_POSTGRES_USERNAME');
required('AP_POSTGRES_PASSWORD');
hexSecret('AP_POSTGRES_SUPERUSER_PASSWORD', [64]);
bool('AP_POSTGRES_USE_SSL');
integer('AP_POSTGRES_POOL_SIZE', { min: 1, max: 500 });

// ── Redis ───────────────────────────────────────────────────────────────────
oneOf('AP_REDIS_TYPE', ['STANDALONE', 'SENTINEL']);
required('AP_REDIS_HOST');
integer('AP_REDIS_PORT', { min: 1, max: 65535 });
required('AP_REDIS_USER');
required('AP_REDIS_PASSWORD');
bool('AP_REDIS_USE_SSL');
integer('AP_REDIS_FAILED_JOB_RETENTION_DAYS', { min: 0, max: 365 });

// ── Execution, sandbox, egress ──────────────────────────────────────────────
const executionMode = oneOf('AP_EXECUTION_MODE', [
  'UNSANDBOXED',
  'SANDBOX_PROCESS',
  'SANDBOX_CODE_ONLY',
  'SANDBOX_CODE_AND_PROCESS',
]);
if (executionMode === 'UNSANDBOXED') {
  fail(
    'AP_EXECUTION_MODE',
    'UNSANDBOXED is not acceptable for untrusted workflow code; this deployment must use SANDBOX_CODE_ONLY (ADR-005)',
  );
}
if (executionMode === 'SANDBOX_PROCESS' || executionMode === 'SANDBOX_CODE_AND_PROCESS') {
  fail(
    'AP_EXECUTION_MODE',
    'requires CAP_SYS_ADMIN / a privileged worker container, which this deployment does not grant (ADR-005)',
  );
}
integer('AP_WORKER_CONCURRENCY', { min: 1, max: 64 });
bool('AP_REUSE_SANDBOX');
integer('AP_SANDBOX_MEMORY_LIMIT', { min: 131072, max: 8388608 });
integer('AP_FLOW_TIMEOUT_SECONDS', { min: 1, max: 3600 });
integer('AP_TRIGGER_TIMEOUT_SECONDS', { min: 1, max: 600 });

const networkMode = oneOf('AP_NETWORK_MODE', ['STRICT', 'UNRESTRICTED']);
if (networkMode === 'UNRESTRICTED') {
  fail(
    'AP_NETWORK_MODE',
    'must be STRICT; UNSANDBOXED code with unrestricted egress can reach internal services (ADR-005)',
  );
}

const allowList = get('AP_SSRF_ALLOW_LIST') ?? '';
const allowEntries = allowList
  .split(',')
  .map((part) => part.trim())
  .filter(Boolean);
for (const entry of allowEntries) {
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(entry);
  const cidr = /^\d{1,3}(\.\d{1,3}){3}\/(\d{1,2})$/.exec(entry);
  if (!isIpv4 && !cidr) {
    fail('AP_SSRF_ALLOW_LIST', `"${entry}" is not an IPv4 address or CIDR block`);
    continue;
  }
  if (cidr) {
    const prefix = Number(cidr[1]);
    // The app is one host. A range wider than /29 (8 addresses) stops being a
    // scoped exception and starts being a private-network bypass.
    if (prefix < 29) {
      fail(
        'AP_SSRF_ALLOW_LIST',
        `"${entry}" is wider than /29; exemptions must name a single host or a narrow range`,
      );
    }
  }
}
// STRICT egress blocks non-unicast destinations, and a container network is
// RFC1918 — so in this split app/worker topology an empty allow-list blocks the
// worker's own callbacks to the app and every run fails with INTERNAL_ERROR.
if (
  networkMode === 'STRICT' &&
  allowEntries.length === 0 &&
  executionMode === 'SANDBOX_CODE_ONLY'
) {
  fail(
    'AP_SSRF_ALLOW_LIST',
    'is empty while AP_NETWORK_MODE=STRICT in a split app/worker topology; the worker cannot reach the app and every flow run fails with INTERNAL_ERROR',
  );
}
if (allowEntries.length > 0) {
  warn(
    'AP_SSRF_ALLOW_LIST',
    `${allowEntries.length} exemption(s) in effect - each needs a documented business reason, owner and review date (see docs/phase-2/security-and-network-controls.md)`,
  );
}

// ── Limits & retention ──────────────────────────────────────────────────────
integer('AP_MAX_FILE_SIZE_MB', { min: 1, max: 1024 });
integer('AP_MAX_FLOW_RUN_LOG_SIZE_MB', { min: 1, max: 1024 });
integer('AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB', { min: 1, max: 1024 });
integer('AP_WEBHOOK_TIMEOUT_SECONDS', { min: 1, max: 900 });
const retentionDays = integer('AP_EXECUTION_DATA_RETENTION_DAYS', { min: 1, max: 3650 });
const pausedDays = integer('AP_PAUSED_FLOW_TIMEOUT_DAYS', { min: 1, max: 3650 });
if (retentionDays !== undefined && pausedDays !== undefined && pausedDays >= retentionDays) {
  fail(
    'AP_PAUSED_FLOW_TIMEOUT_DAYS',
    `must be smaller than AP_EXECUTION_DATA_RETENTION_DAYS (${pausedDays} >= ${retentionDays}); otherwise a resume can race file cleanup`,
  );
}

// ── File storage ────────────────────────────────────────────────────────────
const storageLocation = oneOf('AP_FILE_STORAGE_LOCATION', ['DB', 'S3']);
if (storageLocation === 'S3') {
  url('AP_S3_ENDPOINT');
  required('AP_S3_BUCKET');
  required('AP_S3_REGION');
  required('AP_S3_ACCESS_KEY_ID');
  required('AP_S3_SECRET_ACCESS_KEY');
}
bool('AP_S3_USE_SIGNED_URLS');

// ── Pieces ──────────────────────────────────────────────────────────────────
oneOf('AP_PIECES_SYNC_MODE', ['OFFICIAL_AUTO', 'NONE']);
integer('AP_TRIGGER_DEFAULT_POLL_INTERVAL', { min: 1, max: 1440 });

// ── Local port mapping ─────────────────────────────────────────────────────
integer('AP_HOST_PORT', { min: 1, max: 65535, required: false });
integer('AP_POSTGRES_HOST_PORT', { min: 1, max: 65535, required: false });
integer('AP_REDIS_HOST_PORT', { min: 1, max: 65535, required: false });
integer('AP_STORAGE_HOST_PORT', { min: 1, max: 65535, required: false });

// ── Separation from the SaaS platform ──────────────────────────────────────
// A copied value here is the most likely way this deployment stops being a
// separate system, so it is checked rather than trusted.
//
// The test is a *shape*, not a list of the SaaS stack's literal local-development
// values. Writing those values here would copy credentials into a file that is
// supposed to contain none (P1-INF-009 fails on exactly that), and a list can
// only ever catch the values someone remembered to add. The Phase 1 local
// conventionally shapes development credentials as `*_local_dev*` / `*_dev_only`,
// so any value following that shape — including one invented later — is rejected,
// while the hex secrets `ap:setup-env` generates never match it.
const SAAS_LOCAL_DEV_SHAPED = /local[_]?dev|dev[_]only/i;
for (const key of [
  'AP_POSTGRES_PASSWORD',
  'AP_POSTGRES_SUPERUSER_PASSWORD',
  'AP_REDIS_PASSWORD',
  'AP_S3_SECRET_ACCESS_KEY',
  'AP_JWT_SECRET',
  'AP_ENCRYPTION_KEY',
]) {
  const value = get(key);
  if (value && SAAS_LOCAL_DEV_SHAPED.test(value)) {
    fail(
      key,
      'looks like a SaaS platform local-development credential; Activepieces must not share credentials with the SaaS stack',
    );
  }
}

if (get('AP_POSTGRES_DATABASE') === 'saas') {
  fail('AP_POSTGRES_DATABASE', 'points at the SaaS database; Activepieces needs its own database');
}
if (get('AP_REDIS_USER') === 'saas_app') {
  fail('AP_REDIS_USER', 'points at the SaaS Redis user');
}
if ((get('AP_S3_BUCKET') ?? '').startsWith('saas-')) {
  fail('AP_S3_BUCKET', 'points at the SaaS bucket; use a dedicated bucket');
}

// The SaaS stack owns host ports 55832/56379/59000 (and 3000/3001 for the apps).
const RESERVED_PORTS = {
  3000: 'SaaS web',
  3001: 'SaaS API',
  55832: 'SaaS PostgreSQL',
  56379: 'SaaS Redis',
  59000: 'SaaS object storage',
};
for (const key of [
  'AP_HOST_PORT',
  'AP_POSTGRES_HOST_PORT',
  'AP_REDIS_HOST_PORT',
  'AP_STORAGE_HOST_PORT',
]) {
  const value = get(key);
  const port = value === undefined || value === '' ? undefined : Number(value);
  if (port !== undefined && RESERVED_PORTS[port]) {
    fail(
      key,
      `port ${port} belongs to the ${RESERVED_PORTS[port]}; the two stacks must not share a port`,
    );
  }
}
for (const key of ['AP_POSTGRES_HOST_PORT', 'AP_REDIS_HOST_PORT', 'AP_STORAGE_HOST_PORT']) {
  const value = get(key);
  if (
    value !== undefined &&
    value !== '' &&
    !Number.isNaN(Number(value)) &&
    Number(value) === Number(get('AP_HOST_PORT'))
  ) {
    fail(key, 'collides with AP_HOST_PORT');
  }
}

const frontend = get('AP_FRONTEND_URL') ?? '';
if (/:3000\b|:3001\b/.test(frontend)) {
  fail('AP_FRONTEND_URL', 'points at a SaaS application port');
}

// ── Report ─────────────────────────────────────────────────────────────────
if (warnings.length > 0) {
  console.log(`⚠ ${warnings.length} warning(s)`);
  for (const warning of warnings) console.log(`  - ${warning}`);
}

if (failures.length > 0) {
  console.error(`✖ configuration invalid: ${failures.length} problem(s) in ${filePath}`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`✔ configuration valid (${entries.size} variables, ${filePath})`);
console.log(
  `  edition=${get('AP_EDITION')} sandbox=${get('AP_EXECUTION_MODE')} egress=${get('AP_NETWORK_MODE')} storage=${get('AP_FILE_STORAGE_LOCATION')}`,
);
process.exit(0);
