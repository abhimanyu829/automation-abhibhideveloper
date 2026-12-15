#!/usr/bin/env node
/**
 * Creates a logical backup of the local SaaS PostgreSQL database.
 *
 * The dump is written with pg_dump's custom format (compressed, restorable in any
 * order) inside the database container, then streamed to a gitignored directory.
 * A manifest with a SHA-256 checksum is written alongside it so a later restore
 * can prove it is restoring the exact artifact that was taken.
 *
 * Usage:
 *   pnpm db:backup [--database saas] [--output <path>]
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { composeExec, fail, loadLocalEnvironment, log, repoRoot, setting } from './lib/common.mjs';

loadLocalEnvironment();

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    database: { type: 'string' },
    output: { type: 'string' },
  },
  allowPositionals: true,
});

const database = values.database ?? setting('BACKUP_DATABASE', 'saas');
const migratorRole = setting('SAAS_MIGRATOR_ROLE', 'saas_migrator');
const backupDir = path.resolve(repoRoot, setting('BACKUP_DIR', './artifacts/backups'));

if (process.env['NODE_ENV'] === 'production') {
  fail(
    'Refusing to run: this script backs up the LOCAL docker compose database. ' +
      'Production backups must use the provider snapshot mechanism described in docs/operations/backup-and-restore.md.',
  );
}

fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const defaultName = `${database}-${stamp}.dump`;
const target =
  values.output === undefined ? path.join(backupDir, defaultName) : path.resolve(values.output);

log(`Backing up database "${database}" as role "${migratorRole}"...`);

const dump = composeExec(
  'postgres',
  [
    'pg_dump',
    '--username',
    migratorRole,
    '--dbname',
    database,
    '--format=custom',
    '--compress=9',
    // Ownership is environment-specific; restore re-applies it.
    '--no-owner',
  ],
  { maxBuffer: 1024 * 1024 * 1024 },
);

if (dump.status !== 0) {
  fail(`pg_dump failed: ${String(dump.stderr).trim()}`);
}

const artifact = Buffer.isBuffer(dump.stdout)
  ? dump.stdout
  : Buffer.from(dump.stdout ?? '', 'utf8');
if (artifact.byteLength === 0) {
  fail('pg_dump produced an empty archive; refusing to record a meaningless backup.');
}

fs.writeFileSync(target, artifact);
const checksum = createHash('sha256').update(artifact).digest('hex');

// Verify the archive is readable before declaring success.
const listing = composeExec('postgres', ['pg_restore', '--list'], {
  input: artifact,
  encoding: 'utf8',
});
if (listing.status !== 0) {
  fail(`the produced archive cannot be read by pg_restore: ${String(listing.stderr).trim()}`);
}
const objectCount = String(listing.stdout)
  .split('\n')
  .filter((line) => line.trim() !== '' && !line.trim().startsWith(';')).length;

const serverVersion = composeExec('postgres', ['postgres', '--version'], { encoding: 'utf8' });

const manifest = {
  database,
  createdAt: new Date().toISOString(),
  file: path.basename(target),
  bytes: artifact.byteLength,
  sha256: checksum,
  archiveObjects: objectCount,
  serverVersion: String(serverVersion.stdout).trim(),
  format: 'pg_dump custom',
  encryption: 'none (local development artifact; see docs/operations/backup-and-restore.md)',
};

fs.writeFileSync(`${target}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);

log('');
log(`Backup written:  ${path.relative(repoRoot, target)}`);
log(`Size:            ${artifact.byteLength} bytes`);
log(`SHA-256:         ${checksum}`);
log(`Archive objects: ${objectCount}`);
log('');
log('Prove the backup by restoring it:');
log(
  `  pnpm db:restore -- --input ${path.relative(repoRoot, target)} --database saas_restore_check --confirm-target saas_restore_check`,
);
