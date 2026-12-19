#!/usr/bin/env node
/**
 * Creates a verified logical backup of a REMOTE PostgreSQL database by connecting
 * over a connection URL with `pg_dump`.
 *
 * Why this exists next to `backup-db.mjs`:
 *   * `backup-db.mjs` dumps the local docker compose database by running pg_dump
 *     *inside the container*, which is exactly right for development and can
 *     never reach a managed staging or production database.
 *   * A release pipeline runs on a CI runner with no compose project, so it needs
 *     a client-side dump against the managed database URL.
 *
 * Safety properties (each one is deliberate):
 *   * the password never appears in argv, in a log line, or in the manifest: it is
 *     passed to pg_dump through PGPASSWORD and the target is printed masked,
 *   * a non-local target must use TLS (`?sslmode=require|verify-ca|verify-full`),
 *   * a production backup requires `--allow-production` and `NODE_ENV=production`,
 *   * an empty archive is a failure, and the archive is verified with
 *     `pg_restore --list` before the manifest is written,
 *   * the dump is written to a `.partial` file and renamed only after it verifies,
 *     so an interrupted run cannot leave something that looks like a backup.
 *
 * Usage:
 *   node infra/scripts/backup-db-url.mjs --url "postgres://user:***@host:5432/db?sslmode=require"
 *   BACKUP_DATABASE_URL=... node infra/scripts/backup-db-url.mjs --label production --allow-production
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fail, log, repoRoot, setting } from './lib/common.mjs';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: 'string' },
    output: { type: 'string' },
    label: { type: 'string' },
    'allow-production': { type: 'boolean', default: false },
  },
  allowPositionals: false,
});

const isProduction = process.env['NODE_ENV'] === 'production';
const rawUrl = values.url ?? process.env['BACKUP_DATABASE_URL'];

if (rawUrl === undefined || rawUrl.trim() === '') {
  fail(
    'No database URL. Pass --url <postgres://…> or set BACKUP_DATABASE_URL. ' +
      'Never pass a production URL on the command line in a shared shell history.',
  );
}

if (isProduction && values['allow-production'] !== true) {
  fail(
    'Refusing to back up while NODE_ENV=production without --allow-production. ' +
      'A production backup is a deliberate, reviewed action.',
  );
}

let target;
try {
  target = new URL(rawUrl);
} catch {
  fail('The database URL is not a valid URL. Expected postgres://user:password@host:port/database');
}

if (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') {
  fail(`Unsupported URL scheme "${target.protocol}". Expected postgres:// or postgresql://`);
}

const host = target.hostname;
const port = target.port === '' ? '5432' : target.port;
const database = decodeURIComponent(target.pathname.replace(/^\//, ''));
const username = decodeURIComponent(target.username);
const password = decodeURIComponent(target.password);

if (database === '') {
  fail('The database URL does not name a database.');
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const sslMode = target.searchParams.get('sslmode') ?? process.env['PGSSLMODE'] ?? null;
const isLocal = LOCAL_HOSTS.has(host);

if (!isLocal && (sslMode === null || sslMode === 'disable' || sslMode === 'prefer' || !sslMode)) {
  fail(
    `Refusing to send credentials to "${host}" over an unencrypted connection. ` +
      'Append ?sslmode=require (or verify-full) to the database URL.',
  );
}

const maskedTarget = `postgres://${username === '' ? '(no user)' : username}@${host}:${port}/${database}`;
const label = values.label ?? setting('BACKUP_LABEL', isProduction ? 'production' : 'remote');
const backupDir = path.resolve(repoRoot, setting('BACKUP_DIR', './artifacts/backups'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const finalPath =
  values.output === undefined
    ? path.join(backupDir, `${label}-${database}-${stamp}.dump`)
    : path.resolve(values.output);
const partialPath = `${finalPath}.partial`;
const manifestPath = `${finalPath}.manifest.json`;

/** Runs a client binary and returns its captured result. */
function runClient(binary, args) {
  return spawnSync(binary, args, {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 256,
    env: {
      ...process.env,
      PGPASSWORD: password,
      PGCONNECT_TIMEOUT: setting('PGCONNECT_TIMEOUT', '30'),
      ...(sslMode === null ? {} : { PGSSLMODE: sslMode }),
    },
  });
}

function clientVersion(binary) {
  const probe = runClient(binary, ['--version']);
  if (probe.error !== undefined || probe.status !== 0) {
    return null;
  }
  return String(probe.stdout).trim();
}

const directVersion = clientVersion('pg_dump');
/**
 * Fallback when no PostgreSQL client is on PATH: run the same pg_dump inside the
 * local compose postgres container. Only for a local target, because the URL's
 * host:port is rewritten to the container's own loopback for the exec call.
 */
const dockerContainer = setting('BACKUP_DOCKER_CONTAINER', 'saas-postgres');
const dockerPort = setting('BACKUP_DOCKER_PG_PORT', '5432');
function dockerAvailable() {
  const probe = spawnSync(
    'docker',
    ['inspect', '--format', '{{.State.Running}}', dockerContainer],
    { encoding: 'utf8' },
  );
  return probe.error === undefined && probe.status === 0 && String(probe.stdout).trim() === 'true';
}
const useDocker = directVersion === null && isLocal && dockerAvailable();
if (directVersion === null && !useDocker) {
  fail(
    'pg_dump is not available on PATH. Install the PostgreSQL client package whose major ' +
      'version matches the server (for example `apt-get install postgresql-client-18` on the ' +
      'PostgreSQL APT repository). A mismatched client aborts before dumping anything. ' +
      `(Docker fallback needs a local target and a running "${dockerContainer}" container.)`,
  );
}
if (!useDocker && clientVersion('pg_restore') === null) {
  fail('pg_restore is not available on PATH; the backup could not be verified.');
}
/** `docker exec -i <container> <binary> ...`; the password travels only in the environment. */
function dockerExec(binary, args, options = {}) {
  return spawnSync(
    'docker',
    ['exec', '-i', '-e', 'PGPASSWORD', '-e', 'PGCONNECT_TIMEOUT', dockerContainer, binary, ...args],
    {
      maxBuffer: 1024 * 1024 * 256,
      ...options,
      env: {
        ...process.env,
        PGPASSWORD: password,
        PGCONNECT_TIMEOUT: setting('PGCONNECT_TIMEOUT', '30'),
      },
    },
  );
}
const dumpVersion = useDocker
  ? `${String(dockerExec('pg_dump', ['--version'], { encoding: 'utf8' }).stdout).trim()} (docker exec ${dockerContainer})`
  : directVersion;
fs.mkdirSync(path.dirname(finalPath), { recursive: true });
log(`Backing up ${maskedTarget} (${sslMode ?? 'driver default'}) with ${dumpVersion} ...`);
const dumpFlags = ['--format=custom', '--compress=9', '--no-owner'];
let dump;
if (useDocker) {
  const out = fs.openSync(partialPath, 'w');
  try {
    dump = dockerExec(
      'pg_dump',
      [
        '--host',
        '127.0.0.1',
        '--port',
        dockerPort,
        '--username',
        username,
        '--dbname',
        database,
        ...dumpFlags,
      ],
      { stdio: ['ignore', out, 'pipe'], encoding: 'utf8' },
    );
  } finally {
    fs.closeSync(out);
  }
  if (dump.error !== undefined || dump.status !== 0) {
    // Never leave a half-written archive behind after a failed dump.
    fs.rmSync(partialPath, { force: true });
  }
} else {
  dump = runClient('pg_dump', [
    '--host',
    host,
    '--port',
    port,
    '--username',
    username,
    '--dbname',
    database,
    ...dumpFlags,
    '--file',
    partialPath,
  ]);
}
if (dump.error !== undefined) {
  fail(`pg_dump could not be started: ${dump.error.message}`);
}
if (dump.status !== 0) {
  const stderr = String(dump.stderr ?? '')
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.includes(password))
    .join(' ')
    .trim();
  fail(`pg_dump failed: ${stderr}`);
}

if (!fs.existsSync(partialPath)) {
  fail('pg_dump reported success but wrote no archive.');
}

const artifact = fs.readFileSync(partialPath);
if (artifact.byteLength === 0) {
  fail('pg_dump produced an empty archive; refusing to record a meaningless backup.');
}

const listing = useDocker
  ? dockerExec('pg_restore', ['--list'], { input: artifact, encoding: 'utf8' })
  : runClient('pg_restore', ['--list', partialPath]);
if (listing.status !== 0) {
  fail(`the produced archive cannot be read by pg_restore: ${String(listing.stderr).trim()}`);
}
const objectCount = String(listing.stdout)
  .split('\n')
  .filter((line) => {
    const trimmed = line.trim();
    return trimmed !== '' && !trimmed.startsWith(';');
  }).length;
if (objectCount === 0) {
  fail('the archive contains no objects; a database backup must contain at least the schema.');
}

fs.renameSync(partialPath, finalPath);
const checksum = createHash('sha256').update(artifact).digest('hex');

const manifest = {
  target: maskedTarget,
  label,
  database,
  createdAt: new Date().toISOString(),
  file: path.basename(finalPath),
  bytes: artifact.byteLength,
  sha256: checksum,
  archiveObjects: objectCount,
  clientVersion: dumpVersion,
  sslMode: sslMode ?? 'driver default',
  format: 'pg_dump custom (client-side, over a connection URL)',
  encryption: 'at rest by the backup store; the archive itself is not encrypted',
  mechanism: 'infra/scripts/backup-db-url.mjs',
};

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

log(`Backup written:  ${path.relative(repoRoot, finalPath)}`);
log(`Size:            ${artifact.byteLength} bytes`);
log(`SHA-256:         ${checksum}`);
log(`Archive objects: ${objectCount}`);
log('');
log('Restore it into a throwaway database and verify before trusting it:');
log('  docs/operations/backup-and-restore.md');
