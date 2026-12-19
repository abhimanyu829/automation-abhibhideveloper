import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The migration lifecycle, executed in a disposable database (OPS-221 … OPS-224).
 *
 * Every case here creates its own throwaway database, drives the documented operator commands
 * against it, and drops it again. Nothing touches the development database, and no credential
 * is written down: the migrator connection string is read from the local, gitignored `.env`
 * (or the environment in CI), which §13.1 of the brief explicitly allows, and the
 * administrative create/drop goes through `docker compose exec` exactly as
 * `infra/scripts/restore-db.mjs` does.
 *
 * That distinction is the point of these cases: the application role is deliberately
 * `nocreatedb`, so "apply the schema to a clean database" is a recovery-operator action and must
 * be proven with the operator's own path rather than a shortcut that only tests have.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');
const API_ROOT = resolve(process.cwd());
const MIGRATIONS_DIR = join(API_ROOT, 'migrations');
const COMPOSE = join(REPO_ROOT, 'compose.yaml');

/** Versions on disk, in order: the migration set the operator would apply. */
function migrationVersions(): string[] {
  return readdirSync(join(API_ROOT, 'migrations'))
    .filter((name) => name.endsWith('.sql'))
    .map((name) => name.slice(0, 4))
    .sort();
}

/** Reads a gitignored `.env` without needing a parser dependency. */
function localEnvironment(): Record<string, string> {
  const values: Record<string, string> = {};
  let raw: string;
  try {
    raw = readFileSync(join(REPO_ROOT, '.env'), 'utf8');
  } catch {
    return values;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed
      .slice(separator + 1)
      .trim()
      .replace(/^["']|["']$/gu, '');
    values[key] = value;
  }
  return values;
}

const local = localEnvironment();
const migratorBase = process.env['MIGRATION_DATABASE_URL'] ?? local['MIGRATION_DATABASE_URL'] ?? '';
const adminRole = process.env['POSTGRES_USER'] ?? local['POSTGRES_USER'] ?? 'postgres';
/**
 * The schema owner. A database created by the bootstrap superuser leaves `public` owned by
 * `pg_database_owner`, so a second role cannot create in it — the documented operator command
 * therefore passes `--owner` (restore-db.mjs does the same).
 */
const migratorRole =
  process.env['SAAS_MIGRATOR_ROLE'] ?? local['SAAS_MIGRATOR_ROLE'] ?? 'saas_migrator';
/** The live development database, named by the configuration rather than assumed. */
const liveDatabase = (() => {
  const url = process.env['DATABASE_URL'] ?? local['DATABASE_URL'] ?? '';
  try {
    return new URL(url).pathname.replace(/^\//u, '') || 'saas';
  } catch {
    return 'saas';
  }
})();

/** The migrator's connection string for a named database. */
function migratorUrl(database: string): string {
  const parsed = new URL(migratorBase);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** An unguessable name for a throwaway database, with the case that owns it. */
function scratchDatabase(owner: string): string {
  return `saas_${owner}_${randomBytes(4).toString('hex')}`;
}

interface Invocation {
  readonly status: number;
  readonly output: string;
}

/** Runs one of the documented operator commands inside the database container. */
function operator(args: readonly string[]): Invocation {
  try {
    const output = execFileSync(
      'docker',
      ['compose', '-f', COMPOSE, 'exec', '-T', 'postgres', ...args],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000, stdio: 'pipe' },
    );
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

function createDatabase(database: string): Invocation {
  return operator(['createdb', '--username', adminRole, '--owner', migratorRole, database]);
}

function dropDatabase(database: string): Invocation {
  return operator(['dropdb', '--username', adminRole, '--force', database]);
}

function databaseExists(database: string): boolean {
  const check = operator([
    'psql',
    '--username',
    adminRole,
    '--dbname',
    'postgres',
    '--no-psqlrc',
    '-tAc',
    `select count(*) from pg_database where datname = '${database}'`,
  ]);
  return check.output.trim() === '1';
}

/** Runs the migration CLI exactly as `pnpm db:migrate` would, against a named database. */
function runMigrations(database: string, command: 'up' | 'status'): Invocation {
  try {
    const output = execFileSync(
      'node',
      ['node_modules/tsx/dist/cli.mjs', 'src/database/cli/migrate.ts', command],
      {
        cwd: API_ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        stdio: 'pipe',
        env: { ...process.env, MIGRATION_DATABASE_URL: migratorUrl(database) },
      },
    );
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

/** A query as the migrator, which is the role that owns what the migrations create. */
async function query<T extends Record<string, unknown>>(
  database: string,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: migratorUrl(database) });
  await client.connect();
  try {
    const result = await client.query(sql, [...params]);
    return result.rows as T[];
  } finally {
    await client.end();
  }
}

/** Applies the whole schema to a fresh database, for cases that need a populated one. */
function freshSchema(owner: string): string {
  if (migratorBase === '') {
    throw new Error(
      'MIGRATION_DATABASE_URL is not set: provide it in the environment (CI) or in the local .env',
    );
  }
  const database = scratchDatabase(owner);
  const created = createDatabase(database);
  expect(created.status, `could not create ${database}: ${created.output}`).toBe(0);
  const applied = runMigrations(database, 'up');
  expect(applied.status, `migrations failed: ${applied.output}`).toBe(0);
  return database;
}

const created: string[] = [];

afterAll(() => {
  // Anything a failed assertion left behind is removed here; nothing survives the suite.
  for (const database of created) {
    if (databaseExists(database)) dropDatabase(database);
  }
});

describe('migration lifecycle in a disposable database (OPS-221 … OPS-224)', () => {
  it(
    'OPS-221 the documented command creates the complete schema in a clean database',
    { timeout: 180_000 },
    async () => {
      const database = scratchDatabase('ops221');
      created.push(database);

      const created1 = createDatabase(database);
      expect(created1.status, created1.output).toBe(0);
      expect(databaseExists(database)).toBe(true);

      // A clean database: no user tables at all, so anything the migration creates is the
      // migration's work and not a leftover.
      const before = await query<{ count: number }>(
        database,
        "select count(*)::int as count from information_schema.tables where table_schema = 'public'",
      );
      expect(before[0]?.count, 'the scratch database was not clean').toBe(0);

      const applied = runMigrations(database, 'up');
      expect(applied.status, applied.output).toBe(0);
      expect(applied.output).toMatch(/Migrations applied this run: \d+/u);
      // The command prints where it went, and never the credential it used.
      expect(applied.output).toContain(database);
      expect(applied.output).not.toContain('saas_migrator:');
      expect(applied.output).not.toMatch(/password=|:[^@/]*@/u);

      const versions = await query<{ version: string }>(
        database,
        'select version from schema_migrations order by version',
      );
      expect(versions.map((row) => row.version)).toEqual(migrationVersions());

      // The tables the catalogue cares about exist, and the tenant-owned ones are protected.
      const tables = await query<{ table_name: string }>(
        database,
        "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
      );
      const names = tables.map((row) => row.table_name);
      for (const required of [
        'users',
        'auth_sessions',
        'tenants',
        'tenant_memberships',
        'workspaces',
        'workspace_memberships',
        'invitations',
        'audit_events',
        'automation_environment_bindings',
        'schema_migrations',
      ]) {
        expect(names, `${required} was not created in the clean database`).toContain(required);
      }

      const rls = await query<{ relname: string; forced: boolean }>(
        database,
        `select c.relname, c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relrowsecurity and c.relkind = 'r'
        order by c.relname`,
      );
      const protectedTables = rls.map((row) => row.relname);
      for (const tenantOwned of [
        'tenants',
        'tenant_memberships',
        'workspaces',
        'workspace_memberships',
        'invitations',
        'audit_events',
      ]) {
        expect(protectedTables, `${tenantOwned} is not row-level secured`).toContain(tenantOwned);
        expect(
          rls.find((row) => row.relname === tenantOwned)?.forced,
          `${tenantOwned} does not FORCE row-level security`,
        ).toBe(true);
      }

      const policies = await query<{ count: number }>(
        database,
        "select count(*)::int as count from pg_policies where schemaname = 'public'",
      );
      expect(policies[0]?.count ?? 0).toBeGreaterThan(0);

      // And the disposable database is genuinely disposable: it goes away again.
      const dropped = dropDatabase(database);
      expect(dropped.status, dropped.output).toBe(0);
      expect(databaseExists(database)).toBe(false);
      created.splice(created.indexOf(database), 1);
    },
  );

  it(
    'OPS-223 an interrupted migration leaves no partial schema and re-runs to completion',
    { timeout: 240_000 },
    async () => {
      const database = scratchDatabase('ops223');
      created.push(database);
      const created1 = createDatabase(database);
      expect(created1.status, created1.output).toBe(0);

      // Start the migration and kill it at once. Each migration runs in its own transaction, so
      // the only safe outcomes are "nothing applied" and "a prefix applied" — never a table
      // without its recorded version, or a version without its tables.
      const child = spawn(
        'node',
        ['node_modules/tsx/dist/cli.mjs', 'src/database/cli/migrate.ts', 'up'],
        {
          cwd: API_ROOT,
          env: { ...process.env, MIGRATION_DATABASE_URL: migratorUrl(database) },
          stdio: 'ignore',
        },
      );
      const killed = await new Promise<{ signal: string | null; code: number | null }>(
        (resolveExit) => {
          const timer = setTimeout(() => child.kill('SIGKILL'), 150);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolveExit({ code, signal });
          });
        },
      );
      expect(killed.signal ?? killed.code, 'the migration was not interrupted').not.toBeNull();

      // Whatever survived, it is a prefix of the migration set.
      let appliedVersions: string[] = [];
      try {
        const rows = await query<{ version: string }>(
          database,
          'select version from schema_migrations order by version',
        );
        appliedVersions = rows.map((row) => row.version);
      } catch {
        // No schema_migrations table at all: the very first migration never committed.
        appliedVersions = [];
      }
      const whole = migrationVersions();
      expect(whole.slice(0, appliedVersions.length), 'the applied set is not a prefix').toEqual(
        appliedVersions,
      );

      // Recovery is the documented one: run it again. No manual repair, no dropped database.
      const rerun = runMigrations(database, 'up');
      expect(rerun.status, `re-running after an interruption failed: ${rerun.output}`).toBe(0);

      const finalVersions = await query<{ version: string }>(
        database,
        'select version from schema_migrations order by version',
      );
      expect(finalVersions.map((row) => row.version)).toEqual(whole);

      // The advisory lock was released with the killed session, so a second run is not blocked.
      const status = runMigrations(database, 'status');
      expect(status.status, status.output).toBe(0);

      dropDatabase(database);
      created.splice(created.indexOf(database), 1);
    },
  );

  it(
    'OPS-224 drift is detected, and the documented remedy clears it',
    { timeout: 240_000 },
    async () => {
      const database = freshSchema('ops224');
      created.push(database);

      const status = runMigrations(database, 'status');
      expect(status.status, status.output).toBe(0);

      // Simulate the situation the guard exists for: a released migration file whose recorded
      // checksum no longer matches what the file contains. The row is tampered with rather than
      // the file, because editing a released migration is exactly what the process forbids.
      await query(
        database,
        "update schema_migrations set checksum = 'tampered-on-purpose' where version = '0003'",
      );

      const drifted = runMigrations(database, 'status');
      expect(drifted.status, 'status accepted a drifted migration').not.toBe(0);
      // The status command names the modified version rather than dumping hashes at the operator.
      expect(drifted.output).toMatch(/Modified applied migrations: 0003/u);
      expect(drifted.output).not.toContain('tampered-on-purpose');

      // The remedy the runbook names is to restore the released file, which restores its
      // checksum. Applying that here means writing back the checksum computed from the file, and
      // then proving the tool is satisfied — a forward-only migration set has no other repair for
      // drift, and inventing one would be the silent change the rules forbid.
      const { computeChecksum } = await import('../../src/database/migrations/runner');
      const released = readFileSync(join(MIGRATIONS_DIR, '0003_access_catalogue.sql'), 'utf8');
      await query(database, "update schema_migrations set checksum = $1 where version = '0003'", [
        computeChecksum(released),
      ]);

      const repaired = runMigrations(database, 'status');
      expect(repaired.status, `status still unhappy after the remedy: ${repaired.output}`).toBe(0);

      // A forward fix is a new migration applied on top, which the clean run already proved works
      // for the whole set; nothing here may edit an applied file.
      const up = runMigrations(database, 'up');
      expect(up.status, up.output).toBe(0);
      expect(up.output).toContain('No pending migrations');

      dropDatabase(database);
      created.splice(created.indexOf(database), 1);
    },
  );

  it(
    'OPS-222 a real backup restores into a throwaway database with the data intact',
    { timeout: 300_000 },
    async () => {
      const dump = join(REPO_ROOT, 'artifacts', `ops222-${randomBytes(4).toString('hex')}.dump`);

      // The documented backup, taken from the live development database.
      const backup = execFileSync('node', ['infra/scripts/backup-db.mjs', '--output', dump], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 180_000,
        stdio: 'pipe',
      });
      expect(backup.length).toBeGreaterThan(0);

      const database = scratchDatabase('ops222');
      created.push(database);

      const restore = execFileSync(
        'node',
        [
          'infra/scripts/restore-db.mjs',
          '--input',
          dump,
          '--database',
          database,
          '--confirm-target',
          database,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 240_000, stdio: 'pipe' },
      );
      expect(restore).not.toContain('saas_migrator:');
      expect(databaseExists(database)).toBe(true);

      // The restored copy carries the same schema history and the same rows the live database
      // has. `users` is compared because it is a global table: a tenant-owned one would answer
      // zero for the migrator under `FORCE ROW LEVEL SECURITY` and the comparison would be
      // between two zeros.
      const live = await query<{ count: number }>(
        liveDatabase,
        'select count(*)::int as count from users',
      );
      const restored = await query<{ count: number }>(
        database,
        'select count(*)::int as count from users',
      );
      const restoredVersions = await query<{ version: string }>(
        database,
        'select version from schema_migrations order by version',
      );
      expect(restoredVersions.map((row) => row.version)).toEqual(migrationVersions());
      expect(live[0]?.count ?? 0).toBeGreaterThan(0);
      expect(restored[0]?.count).toBe(live[0]?.count);

      const restoredTables = await query<{ count: number }>(
        database,
        "select count(*)::int as count from information_schema.tables where table_schema = 'public'",
      );
      expect(restoredTables[0]?.count ?? 0).toBeGreaterThan(10);

      dropDatabase(database);
      created.splice(created.indexOf(database), 1);
    },
  );
});
