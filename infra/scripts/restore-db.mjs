#!/usr/bin/env node
/**
 * Restores a backup into a FRESH, explicitly named non-production database.
 *
 * Guards (each one is deliberate):
 *   * refuses to run with NODE_ENV=production, with no override,
 *   * refuses protected database names (the live dev database, templates),
 *   * refuses names containing "prod",
 *   * requires --confirm-target to equal --database, so a typo cannot overwrite
 *     something unintended,
 *   * refuses to continue when the target database already exists,
 *   * verifies the artifact's SHA-256 against its manifest before restoring, and refuses a
 *     missing manifest (before creating anything) unless --no-manifest is passed,
 *   * drops the throwaway database it created if anything fails after creation.
 *
 * Usage:
 *   pnpm db:restore -- --input artifacts/backups/saas-....dump \
 *                     --database saas_restore_check --confirm-target saas_restore_check
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  composeExec,
  dockerCapture,
  fail,
  loadLocalEnvironment,
  log,
  setting,
} from './lib/common.mjs';

loadLocalEnvironment();

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    input: { type: 'string' },
    database: { type: 'string' },
    'confirm-target': { type: 'string' },
    'no-manifest': { type: 'boolean', default: false },
  },
  allowPositionals: true,
});

const migratorRole = setting('SAAS_MIGRATOR_ROLE', 'saas_migrator');
const appRole = setting('SAAS_APP_ROLE', 'saas_app');

// Creating and dropping a scratch database is a recovery-operator action, not an
// application action: the migrator role is deliberately created with nocreatedb.
// A restore
// therefore uses a separate administrative role, which in local development is
// the bootstrap superuser the container was initialised with. Staging and
// production must supply a dedicated recovery role via RESTORE_ADMIN_ROLE.
const adminRole = setting('RESTORE_ADMIN_ROLE', process.env['POSTGRES_USER'] ?? 'postgres');

const PROTECTED_DATABASES = new Set(['saas', 'postgres', 'template0', 'template1']);

if (process.env['NODE_ENV'] === 'production') {
  fail('Refusing to run: restore verification must never target production.');
}

const inputPath = values.input;
const database = values.database;
const confirmTarget = values['confirm-target'];

if (inputPath === undefined || database === undefined || confirmTarget === undefined) {
  fail(
    'Usage: pnpm db:restore -- --input <backup file> --database <new db name> --confirm-target <same name>',
    2,
  );
}
if (PROTECTED_DATABASES.has(database.toLowerCase()) || database.toLowerCase().includes('prod')) {
  fail(
    `Refusing to restore into "${database}": protected or production-looking database name. ` +
      'Restore verification always targets a throwaway database.',
  );
}
if (confirmTarget !== database) {
  fail(
    '--confirm-target must exactly match --database. This prevents restoring into an unintended database.',
    2,
  );
}

const resolvedInput = path.isAbsolute(inputPath)
  ? inputPath
  : path.resolve(process.cwd(), inputPath);
if (!fs.existsSync(resolvedInput)) {
  fail(`backup file not found: ${resolvedInput}`);
}

const artifact = fs.readFileSync(resolvedInput);
if (artifact.byteLength === 0) {
  fail('backup file is empty');
}

const manifestPath = `${resolvedInput}.manifest.json`;
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const actual = createHash('sha256').update(artifact).digest('hex');
  if (typeof manifest.sha256 === 'string' && manifest.sha256 !== actual) {
    fail('artifact checksum does not match its manifest; the backup was modified or corrupted.');
  }
  log(`Checksum verified against manifest (${actual.slice(0, 16)}…).`);
} else if (values['no-manifest'] === true) {
  log('WARNING: --no-manifest given and no manifest found; checksum verification is skipped.');
} else {
  fail(
    `no manifest found at ${manifestPath}. Refusing to restore an unverified archive; ` +
      'pass --no-manifest to restore without checksum verification.',
  );
}

// Cleanup guarantee (the finally of create-restore-verify). `fail` calls process.exit, which
// skips `finally` blocks, so cleanup is a synchronous exit hook instead. It runs on every exit
// path, including uncaught exceptions, and only ever drops the database this run created.
let createdByThisRun = false;
let completed = false;
process.on('exit', () => {
  if (!createdByThisRun || completed) {
    return;
  }
  const dropped = composeExec('postgres', [
    'dropdb',
    '--username',
    adminRole,
    '--if-exists',
    database,
  ]);
  log(
    dropped.status === 0
      ? `Dropped throwaway database "${database}" after failure.`
      : `WARNING: could not drop throwaway database "${database}": ${String(dropped.stderr).trim()}`,
  );
});

log(`Creating empty target database "${database}" owned by "${migratorRole}" as "${adminRole}"...`);
const create = composeExec('postgres', [
  'createdb',
  '--username',
  adminRole,
  '--owner',
  migratorRole,
  database,
]);
if (create.status === 0) {
  createdByThisRun = true;
}
if (create.status !== 0) {
  fail(
    `could not create "${database}" (it may already exist; drop it first with: ` +
      `docker compose exec postgres dropdb --username ${adminRole} ${database}): ${String(create.stderr).trim()}`,
  );
}

// The restore writes with the recovery role for the same reason the backup reads with it: the
// archive contains tenant rows, and `FORCE ROW LEVEL SECURITY` applies to the table owner, so
// `saas_migrator` cannot insert them. `--no-owner` keeps the objects with their original owner.
log('Restoring archive...');
// The archive is copied into the container and restored from a file. Piping it through
// `spawnSync` input fails with a child EOF once the artifact reaches a realistic size, which
// presented as a failed restore of a perfectly good backup.
const remotePath = `/tmp/${path.basename(resolvedInput)}.restore`;
const copied = dockerCapture(['compose', 'cp', resolvedInput, `postgres:${remotePath}`], {
  encoding: 'utf8',
});
if (copied.status !== 0) {
  fail(`could not copy the archive into the container: ${String(copied.stderr).trim()}`);
}
const restore = composeExec(
  'postgres',
  [
    'pg_restore',
    '--username',
    adminRole,
    '--dbname',
    database,
    '--no-owner',
    '--exit-on-error',
    remotePath,
  ],
  { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 },
);
composeExec('postgres', ['rm', '-f', remotePath], { encoding: 'utf8' });
if (restore.status !== 0) {
  fail(`pg_restore failed: ${String(restore.stderr).trim()}`);
}

// Ownership is normalised before the grants.
//
// The restore runs as the recovery role (forced row-level security prevents the schema owner
// from inserting tenant rows), and `--no-owner` therefore leaves every restored object owned by
// the recovery role. Production has them owned by the migration role, and the grants below can
// only be issued by an owner, so the restored database is put back into the shape the
// migrations produce before anything else touches it.
const ownership = composeExec('postgres', [
  'psql',
  '--username',
  adminRole,
  '--dbname',
  database,
  '--no-psqlrc',
  '--set',
  'ON_ERROR_STOP=1',
  '--command',
  `do $$
   declare item record;
   begin
     for item in select tablename from pg_tables where schemaname = 'public' loop
       execute format('alter table public.%I owner to %I', item.tablename, '${migratorRole}');
     end loop;
     for item in select sequence_name from information_schema.sequences where sequence_schema = 'public' loop
       execute format('alter sequence public.%I owner to %I', item.sequence_name, '${migratorRole}');
     end loop;
   end
   $$;`,
]);
if (ownership.status !== 0) {
  fail(
    `could not restore object ownership to "${migratorRole}": ${String(ownership.stderr).trim()}`,
  );
}

// Grants are re-applied explicitly: the runtime role's privileges are part of the
// platform's provisioning contract, not of the data itself.
const grants = composeExec('postgres', [
  'psql',
  '--username',
  migratorRole,
  '--dbname',
  database,
  '--no-psqlrc',
  '--set',
  'ON_ERROR_STOP=1',
  '--command',
  `grant select, insert, update, delete on all tables in schema public to ${appRole};` +
    `grant usage, select on all sequences in schema public to ${appRole};`,
]);
if (grants.status !== 0) {
  fail(`re-applying grants failed: ${String(grants.stderr).trim()}`);
}

/** Runs a scalar query and returns the trimmed value. */
function scalarQuery(sql) {
  const result = composeExec(
    'postgres',
    [
      'psql',
      '--username',
      migratorRole,
      '--dbname',
      database,
      '--no-psqlrc',
      '--tuples-only',
      '--no-align',
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      sql,
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    fail(`verification query failed: ${String(result.stderr).trim()}`);
  }
  return String(result.stdout).trim();
}

const tableCount = scalarQuery(
  "select count(*) from information_schema.tables where table_schema = 'public';",
);
const appliedMigrations = scalarQuery('select count(*) from schema_migrations;');
const metadataRows = scalarQuery('select count(*) from platform_metadata;');
const bootstrapMarker = scalarQuery(
  "select value from platform_metadata where key = 'schema_bootstrap';",
);

log('');
log('Restore verification:');
log(`  public tables:        ${tableCount}`);
log(`  applied migrations:   ${appliedMigrations}`);
log(`  platform_metadata:    ${metadataRows} row(s)`);
log(`  schema_bootstrap:     ${bootstrapMarker}`);

if (Number(appliedMigrations) < 1) {
  fail('restored database has no applied migrations; the backup is not usable.');
}
if (bootstrapMarker !== 'phase-1') {
  fail(`unexpected bootstrap marker "${bootstrapMarker}" in the restored database.`);
}

completed = true;
const port = setting('POSTGRES_HOST_PORT', '55832');
log('');
log('Restored successfully and verified.');
log(`Inspect it with:`);
log(
  `  docker compose exec postgres psql --username ${migratorRole} --dbname ${database} --command 'select * from platform_metadata;'`,
);
log(`  (host connection) postgres://${appRole}:***@127.0.0.1:${port}/${database}`);
log('');
log(`Drop the throwaway database when finished:`);
log(`  docker compose exec postgres dropdb --username ${adminRole} ${database}`);
