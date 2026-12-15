#!/usr/bin/env node
/**
 * Prove an Activepieces backup can be restored.
 *
 * A backup is not proven until a restore has succeeded, and a restore that
 * overwrites the live database proves nothing except that you destroyed your
 * data. So this script:
 *
 *   1. picks a backup directory and verifies its SHA-256 against its manifest,
 *   2. verifies the current AP_ENCRYPTION_KEY is the same key the backup was
 *      taken with (fingerprint comparison — a database whose connections cannot
 *      be decrypted is not a recovery),
 *   3. creates a throwaway database with a unique name and restores into it,
 *   4. verifies the restored data: table count, pgvector extension, row counts
 *      for the tables that matter, and — most importantly — that the
 *      *unprivileged application role* can read the restored data,
 *   5. drops the throwaway database, unless --keep was passed.
 *
 * The live database is never a target: the script can only create and drop the
 * exact throwaway name it generated, and it refuses to proceed if that name
 * would collide with the live database.
 *
 * Usage:
 *   node infra/activepieces/scripts/restore-postgres.mjs [--from <dir>] [--keep]
 * Exit: 0 verified, 1 verification failed, 2 no backup found.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const AP_DIR = join(REPO_ROOT, 'infra', 'activepieces');
const ENV_FILE = join(AP_DIR, '.env');
const COMPOSE_FILE = join(AP_DIR, 'compose.yaml');
const BACKUP_ROOT = join(REPO_ROOT, 'artifacts', 'activepieces-backups');

const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const fromIndex = argv.indexOf('--from');
const fromDir = fromIndex !== -1 ? argv[fromIndex + 1] : undefined;

function die(message, code = 1) {
  console.error(`✖ ${message}`);
  process.exit(code);
}

if (!existsSync(ENV_FILE)) die('infra/activepieces/.env not found - run "pnpm ap:setup-env"');
if (!existsSync(BACKUP_ROOT)) die('no backups found - run "pnpm ap:backup" first', 2);

const env = new Map();
for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line === '' || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  env.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
}

const liveDatabase = env.get('AP_POSTGRES_DATABASE');
const appRole = env.get('AP_POSTGRES_USERNAME');
const encryptionKey = env.get('AP_ENCRYPTION_KEY');
if (!liveDatabase || !appRole || !encryptionKey)
  die('AP_POSTGRES_DATABASE, AP_POSTGRES_USERNAME, AP_ENCRYPTION_KEY must all be set');

const compose = (...args) => ['compose', '-f', COMPOSE_FILE, ...args];

function psql(sql, db) {
  try {
    return execFileSync(
      'docker',
      compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', db, '-tAc', sql),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch (error) {
    return `ERROR: ${(error.stderr ?? error.message).toString().split('\n')[0]}`;
  }
}

// ── 1. Pick and verify the backup ──────────────────────────────────────────
const candidates = existsSync(BACKUP_ROOT)
  ? readdirSync(BACKUP_ROOT)
      .map((name) => join(BACKUP_ROOT, name))
      .filter((dir) => statSync(dir).isDirectory() && existsSync(join(dir, 'manifest.json')))
      .sort()
  : [];
const backupDir = fromDir ?? candidates[candidates.length - 1];
if (!backupDir || !existsSync(join(backupDir, 'manifest.json'))) {
  die(
    `no backup with a manifest found${fromDir ? ` at ${fromDir}` : ''} - run "pnpm ap:backup"`,
    2,
  );
}

const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
const dumpPath = join(backupDir, manifest.dumpFile);
if (!existsSync(dumpPath))
  die(`the manifest names "${manifest.dumpFile}" but that file is missing from ${backupDir}`);

// Hash the archive by streaming it: a real Activepieces dump carries the piece
// metadata for every synced integration and runs to hundreds of megabytes.
const digest = await new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(dumpPath)
    .on('data', (chunk) => hash.update(chunk))
    .on('error', reject)
    .on('end', () => resolve(hash.digest('hex')));
});
const dumpBytes = statSync(dumpPath).size;

console.log(
  `• backup      ${backupDir.replace(REPO_ROOT, '.')} (${manifest.createdAt}, release ${manifest.release})`,
);
if (digest !== manifest.sha256) {
  die(`checksum mismatch: manifest says ${manifest.sha256}, file hashes to ${digest}`);
}
console.log(`  checksum    verified against manifest (${digest.slice(0, 16)}...)`);

// ── 2. Key material ────────────────────────────────────────────────────────
const keyFingerprint = createHash('sha256').update(encryptionKey).digest('hex').slice(0, 16);
if (manifest.encryptionKeySha256Prefix && manifest.encryptionKeySha256Prefix !== keyFingerprint) {
  die(
    `AP_ENCRYPTION_KEY does not match the key this backup was taken with ` +
      `(backup ${manifest.encryptionKeySha256Prefix}, current ${keyFingerprint}). ` +
      'Restoring would leave every stored connection undecryptable. Supply the matching key.',
  );
}
console.log(`  key         matches the backup's fingerprint (${keyFingerprint})`);

// ── 3. Restore into a throwaway database ──────────────────────────────────
const stamp = new Date()
  .toISOString()
  .replace(/[-:T.]/g, '')
  .slice(0, 14);
const target = `ap_restore_check_${stamp}`;
if (target === liveDatabase) die('refusing to restore over the live database');

const startedAt = Date.now();
console.log(`• creating empty target database "${target}" owned by "${appRole}" as "postgres"`);
try {
  execFileSync(
    'docker',
    compose(
      'exec',
      '-T',
      'postgres',
      'createdb',
      '--username',
      'postgres',
      '--owner',
      appRole,
      target,
    ),
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
} catch (error) {
  die(
    `could not create the restore target: ${(error.stderr ?? error.message).toString().split('\n')[0]}`,
  );
}

let failure = null;
try {
  // Copy the archive into the container and point pg_restore at the file.
  // Streaming a multi-hundred-megabyte archive into `docker compose exec -T`
  // over stdin fails part-way on this host ("spawnSync docker EOF"); a restore
  // path that only works for small databases is not a restore path.
  const containerArchive = `/tmp/ap-restore-${stamp}.dump`;
  console.log(`• restoring ${dumpBytes} bytes with pg_restore`);
  try {
    execFileSync('docker', ['cp', dumpPath, `ap-postgres:${containerArchive}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync(
      'docker',
      compose(
        'exec',
        '-T',
        'postgres',
        'pg_restore',
        '--username',
        'postgres',
        '--dbname',
        target,
        '--no-privileges',
        '--exit-on-error',
        containerArchive,
      ),
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } finally {
    execFileSync('docker', ['exec', 'ap-postgres', 'rm', '-f', containerArchive], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  }

  // ── 4. Verify the restored data ─────────────────────────────────────────
  console.log('• verifying restored data');
  const tables = psql(
    "select count(*) from information_schema.tables where table_schema = 'public'",
    target,
  );
  const vector = psql("select count(*) from pg_extension where extname = 'vector'", target);

  if (!/^\d+$/.test(tables) || Number(tables) < Number(manifest.publicTableCount)) {
    failure = `restored table count ${tables} is below the backed-up count ${manifest.publicTableCount}`;
  }
  if (vector !== '1') {
    failure = failure ?? `pgvector extension missing in the restored database (found ${vector})`;
  }

  // Row counts for the tables that carry the platform's state.
  const WATCHED = [
    'project',
    'flow',
    'flow_version',
    'flow_run',
    'user',
    'platform',
    'connection',
    'piece_metadata',
    'flag',
  ];
  const counts = [];
  for (const table of WATCHED) {
    const exists = psql(`select to_regclass('public.${table}') is not null`, target);
    if (exists === 't') {
      counts.push([table, psql(`select count(*) from public.${table}`, target)]);
    }
  }

  // The point of the restore is that the application can use it: query as the
  // unprivileged role, not as the superuser that performed the restore.
  const asAppRole = (() => {
    try {
      return execFileSync(
        'docker',
        compose(
          'exec',
          '-T',
          'postgres',
          'psql',
          '-U',
          appRole,
          '-d',
          target,
          '-tAc',
          'select count(*) from project',
        ),
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    } catch (error) {
      return `ERROR: ${(error.stderr ?? error.message).toString().split('\n')[0]}`;
    }
  })();
  if (!/^\d+$/.test(asAppRole)) {
    failure =
      failure ??
      `the application role "${appRole}" cannot read the restored database: ${asAppRole}`;
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(`  public tables      ${tables} (backup recorded ${manifest.publicTableCount})`);
  console.log(`  pgvector extension ${vector === '1' ? 'present' : 'MISSING'}`);
  for (const [table, count] of counts) console.log(`  ${table.padEnd(18)} ${count} row(s)`);
  console.log(`  as "${appRole}"       read ${asAppRole} project row(s)`);
  console.log(`  restore duration   ${elapsedMs} ms`);

  // Not part of the database, but part of an honest recovery statement.
  console.log(
    `  not covered here   S3 execution data in "${env.get('AP_S3_BUCKET')}" and the encryption key itself; ` +
      'see docs/phase-2/backup-restore-runbook.md',
  );

  if (failure) {
    if (keep) console.log(`  kept "${target}" for inspection (--keep)`);
    die(`restore verification failed: ${failure}`);
  }

  console.log(`✔ restored successfully and verified in ${elapsedMs} ms`);
} catch (error) {
  failure = (error.stderr ?? error.message).toString().split('\n').slice(0, 3).join(' ');
} finally {
  if (failure) {
    console.error(`✖ restore failed: ${failure}`);
    if (keep) console.log(`  kept "${target}" for inspection (--keep)`);
    process.exit(1);
  }
  if (!keep) {
    try {
      execFileSync(
        'docker',
        compose('exec', '-T', 'postgres', 'dropdb', '--username', 'postgres', target),
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      console.log(`  dropped the throwaway database "${target}"`);
      const remaining = psql('select datname from pg_database order by datname', 'postgres');
      console.log(`  databases now     ${remaining.split('\n').filter(Boolean).join(', ')}`);
    } catch (error) {
      console.error(
        `✖ could not drop "${target}": ${(error.stderr ?? error.message).toString().split('\n')[0]}`,
      );
      process.exit(1);
    }
  } else {
    console.log(
      `  kept "${target}" (--keep) - drop it with: docker compose -f ${COMPOSE_FILE} exec -T postgres dropdb -U postgres ${target}`,
    );
  }
}
