import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { loadEnvironmentFiles } from '../../config/load-env';
import {
  MIGRATION_ADVISORY_LOCK_KEY,
  applyPendingMigrations,
  describeStatus,
  loadMigrationFiles,
  planMigrations,
  readAppliedMigrations,
  ensureMigrationsTable,
  type SqlExecutor,
} from '../migrations/runner';

/**
 * Migration CLI. Run through the package script so the compiled/tsx entry point
 * and environment loading are identical locally and in CI:
 *
 *   pnpm db:migrate     # apply pending migrations
 *   pnpm db:status      # report applied/pending state
 *
 * Production runs the compiled build:
 *   node dist/database/cli/migrate.js up
 *
 * Guardrails:
 *  - uses MIGRATION_DATABASE_URL (owning role), never the runtime app role,
 *  - refuses to run in production without an explicit --allow-production flag,
 *    because a production migration requires a verified backup first,
 *  - prints a credential-free connection target.
 */
const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const MIGRATIONS_DIR = path.resolve(__dirname, '../../../migrations');

function maskConnectionTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const database = parsed.pathname.replace(/^\//, '');
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || '(default)'}/${database}`;
  } catch {
    return '<unparsable connection target>';
  }
}

function createExecutor(client: PoolClient): SqlExecutor {
  return {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<Row[]> {
      const result = await client.query(sql, params === undefined ? undefined : [...params]);
      return result.rows as Row[];
    },
  };
}

function resolveConnectionString(): string {
  const migrationUrl = process.env.MIGRATION_DATABASE_URL;
  if (migrationUrl !== undefined && migrationUrl.trim() !== '') {
    return migrationUrl;
  }
  const runtimeUrl = process.env.DATABASE_URL;
  if (runtimeUrl !== undefined && runtimeUrl.trim() !== '') {
    process.stderr.write(
      'MIGRATION_DATABASE_URL is not set; falling back to DATABASE_URL. The runtime role should not own schema.\n',
    );
    return runtimeUrl;
  }
  throw new Error('Neither MIGRATION_DATABASE_URL nor DATABASE_URL is set.');
}

async function main(): Promise<number> {
  loadEnvironmentFiles();

  const args = process.argv.slice(2);
  const command = args[0] ?? 'up';
  const allowProduction = args.includes('--allow-production');
  const isProduction = process.env.NODE_ENV === 'production';

  if (command !== 'up' && command !== 'status') {
    process.stderr.write(`Unknown command "${command}". Expected "up" or "status".\n`);
    return EXIT_USAGE;
  }

  if (isProduction && !allowProduction) {
    process.stderr.write(
      'Refusing to touch a production database without --allow-production.\n' +
        'Take and verify a backup first (see docs/operations/backup-and-restore.md), then re-run with the flag.\n',
    );
    return EXIT_USAGE;
  }

  const connectionString = resolveConnectionString();
  process.stdout.write(`Target: ${maskConnectionTarget(connectionString)}\n`);

  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 300_000,
    application_name: 'saas-migrations',
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
  });

  const client = await pool.connect();
  try {
    const executor = createExecutor(client);
    const files = loadMigrationFiles(MIGRATIONS_DIR);

    if (command === 'status') {
      await ensureMigrationsTable(executor);
      const plan = planMigrations(files, await readAppliedMigrations(executor));
      process.stdout.write(`${describeStatus(plan)}\n`);
      return plan.mismatches.length > 0 ? EXIT_FAILURE : EXIT_OK;
    }

    const { applied } = await applyPendingMigrations(executor, files, {
      log: (message) => process.stdout.write(`${message}\n`),
    });
    process.stdout.write(`Migrations applied this run: ${applied.length}\n`);
    return EXIT_OK;
  } finally {
    client.release();
    await pool.end();
  }
}

void main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `Migration failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exitCode = EXIT_FAILURE;
  });

export { MIGRATION_ADVISORY_LOCK_KEY };
