#!/usr/bin/env node
/**
 * Back up the Activepieces PostgreSQL database.
 *
 * Produces a directory under artifacts/activepieces-backups/ containing:
 *   * activepieces.dump — pg_dump custom-format archive (ownership preserved),
 *   * manifest.json     — what was backed up, from which release, and a digest.
 *
 * Two things this deliberately does that a bare `pg_dump > file` does not:
 *
 * 1. It verifies the archive after writing it, by asking pg_restore to list its
 *    table of contents. A dump that cannot be listed cannot be restored, and a
 *    backup that has never been read back is not evidence of anything.
 * 2. It records a fingerprint (not the value) of AP_ENCRYPTION_KEY. Connections
 *    stored by Activepieces are encrypted with that key; a database backup whose
 *    matching key is lost is unusable. Recording the fingerprint lets a restore
 *    prove it has the *same* key material without ever writing the key down.
 *
 * Usage: node infra/activepieces/scripts/backup-postgres.mjs [--label <text>]
 * Exit: 0 success, 1 failure.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const AP_DIR = join(REPO_ROOT, 'infra', 'activepieces');
const ENV_FILE = join(AP_DIR, '.env');
const COMPOSE_FILE = join(AP_DIR, 'compose.yaml');
const BACKUP_ROOT = join(REPO_ROOT, 'artifacts', 'activepieces-backups');

const labelIndex = process.argv.indexOf('--label');
const label = labelIndex !== -1 ? (process.argv[labelIndex + 1] ?? '') : '';

function die(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

if (!existsSync(ENV_FILE)) die('infra/activepieces/.env not found - run "pnpm ap:setup-env"');

const env = new Map();
for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line === '' || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  env.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
}

const database = env.get('AP_POSTGRES_DATABASE');
const encryptionKey = env.get('AP_ENCRYPTION_KEY');
if (!database) die('AP_POSTGRES_DATABASE is not set in infra/activepieces/.env');
if (!encryptionKey)
  die('AP_ENCRYPTION_KEY is not set - a database-only backup is not recoverable without it');

const compose = (...args) => ['compose', '-f', COMPOSE_FILE, ...args];

function psql(sql, db = database) {
  const out = execFileSync(
    'docker',
    compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', db, '-tAc', sql),
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return out.trim();
}

/** Resolve a promise-returning helper synchronously by awaiting it at top level. */
function sha256OfFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
const dir = join(BACKUP_ROOT, stamp);
const dumpPath = join(dir, 'activepieces.dump');

// ── Preconditions ──────────────────────────────────────────────────────────
let release = 'unknown';
let imageDigest = 'unknown';
try {
  release = execFileSync('docker', ['inspect', 'ap-app', '--format', '{{.Config.Image}}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  imageDigest = execFileSync('docker', ['inspect', 'ap-app', '--format', '{{index .Image}}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
} catch {
  die('cannot inspect the ap-app container - is the stack running?');
}

const tableCount = psql(
  "select count(*) from information_schema.tables where table_schema = 'public'",
);
if (!/^\d+$/.test(tableCount) || Number(tableCount) === 0) {
  die(
    `database "${database}" reports ${tableCount} tables; refusing to record an empty backup as a success`,
  );
}

// ── Dump ───────────────────────────────────────────────────────────────────
// The archive is streamed straight to disk instead of being captured in memory:
// a real Activepieces database carries the piece metadata for every synced
// integration, which is hundreds of megabytes, and a buffer that large is both
// slow and a hard limit waiting to be hit.
console.log(`• dumping ${database} (release ${release}, ${tableCount} tables)`);
mkdirSync(dir, { recursive: true });
const dumpFd = openSync(dumpPath, 'w');
const dumpResult = spawnSync(
  'docker',
  compose('exec', '-T', 'postgres', 'pg_dump', '-U', 'postgres', '-d', database, '--format=custom'),
  { stdio: ['ignore', dumpFd, 'pipe'], maxBuffer: 32 * 1024 * 1024 },
);
closeSync(dumpFd);
if (dumpResult.status !== 0) {
  rmSync(dir, { recursive: true, force: true });
  die(`pg_dump failed: ${(dumpResult.stderr ?? '').toString().split('\n')[0]}`);
}

const dumpBytes = existsSync(dumpPath) ? statSync(dumpPath).size : 0;
if (dumpBytes < 1024) {
  rmSync(dir, { recursive: true, force: true });
  die(`pg_dump produced ${dumpBytes} bytes - refusing to record it`);
}
const sha256 = await sha256OfFile(dumpPath);

// ── Verify the archive is readable ─────────────────────────────────────────
// pg_restore is pointed at a copy inside the database container. Streaming a
// multi-hundred-megabyte archive into `docker compose exec -T` over stdin fails
// part-way on this host ("spawnSync docker EOF"), and a verification that only
// works for small databases is not a verification.
let tocEntries;
const containerArchive = `/tmp/ap-backup-verify-${stamp}.dump`;
try {
  execFileSync('docker', ['cp', dumpPath, `ap-postgres:${containerArchive}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const toc = execFileSync(
    'docker',
    ['exec', 'ap-postgres', 'pg_restore', '--list', containerArchive],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  tocEntries = toc.split(/\r?\n/).filter((line) => line !== '' && !line.startsWith(';')).length;
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  die(
    `the dump cannot be read back by pg_restore: ${String(error.stderr ?? error.message).split('\n')[0]}`,
  );
} finally {
  execFileSync('docker', ['exec', 'ap-postgres', 'rm', '-f', containerArchive], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
}
if (!tocEntries || tocEntries < 10) {
  rmSync(dir, { recursive: true, force: true });
  die(`pg_restore --list returned ${tocEntries} entries; the archive looks empty`);
}

// ── Write the manifest ─────────────────────────────────────────────────────
const manifest = {
  kind: 'activepieces-postgres-backup',
  createdAt: startedAt.toISOString(),
  label,
  release,
  imageDigest,
  database,
  dumpFile: 'activepieces.dump',
  bytes: dumpBytes,
  sha256,
  pgRestoreTocEntries: tocEntries,
  publicTableCount: Number(tableCount),
  // Fingerprint only. Proves a restore has the matching key without recording it.
  encryptionKeySha256Prefix: createHash('sha256').update(encryptionKey).digest('hex').slice(0, 16),
  notes:
    'Restoring this dump is not a full recovery on its own: Activepieces encrypts stored connections with AP_ENCRYPTION_KEY, and the file storage lives outside PostgreSQL. Both are covered in docs/phase-2/backup-restore-runbook.md.',
};
writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`✔ backup written to ${dumpPath.replace(REPO_ROOT, '.')}`);
console.log(`  bytes           ${dumpBytes}`);
console.log(`  sha256          ${sha256}`);
console.log(`  toc entries     ${tocEntries}`);
console.log(`  tables          ${tableCount}`);
console.log(
  `  key fingerprint ${manifest.encryptionKeySha256Prefix} (SHA-256 prefix of AP_ENCRYPTION_KEY)`,
);
console.log('  verify with:    pnpm ap:restore');
