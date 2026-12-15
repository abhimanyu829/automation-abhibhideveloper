import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic, dependency-free SQL migration runner.
 *
 * Design notes (ADR-0005):
 *  - Migrations are plain `.sql` files named `<version>_<name>.sql`, applied in
 *    ascending numeric version order.
 *  - Each file is hashed. If an already-applied file changes, the run fails:
 *    silently drifting schema between environments is the classic cause of
 *    "works on staging, breaks in production".
 *  - Each migration runs inside its own transaction together with its bookkeeping
 *    row, so a partially applied migration can never be recorded as done.
 *  - A session-level advisory lock serialises concurrent deploys, so two
 *    replicas cannot race on the same migration.
 *  - The runner is invoked explicitly by the release pipeline. The application
 *    never migrates on boot: with N replicas that is an unbounded race.
 */

export const MIGRATIONS_TABLE = 'schema_migrations';

/** Arbitrary but fixed key so every process contends on the same lock. */
export const MIGRATION_ADVISORY_LOCK_KEY = 2024050101;

const FILENAME_PATTERN = /^(\d{4,})_([a-z0-9_]+)\.sql$/;

/** Minimal SQL executor so the runner is testable without a live database. */
export interface SqlExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]>;
}

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface AppliedMigration {
  readonly version: string;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export interface ChecksumMismatch {
  readonly version: string;
  readonly recorded: string;
  readonly actual: string;
}

export interface MigrationPlan {
  readonly pending: readonly MigrationFile[];
  readonly alreadyApplied: readonly MigrationFile[];
  readonly mismatches: readonly ChecksumMismatch[];
}

export class MigrationIntegrityError extends Error {
  constructor(mismatches: readonly ChecksumMismatch[]) {
    super(
      [
        'Migration integrity check failed: previously applied migrations were modified.',
        ...mismatches.map(
          (mismatch) =>
            `  - ${mismatch.version}: recorded ${mismatch.recorded}, found ${mismatch.actual}`,
        ),
        'Create a new migration instead of editing an applied one.',
      ].join('\n'),
    );
    this.name = 'MigrationIntegrityError';
  }
}

/** Normalizes line endings so a Windows checkout hashes identically to CI. */
export function normalizeSql(sql: string): string {
  const unified = sql.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return `${unified.trimEnd()}\n`;
}

export function computeChecksum(sql: string): string {
  return createHash('sha256').update(normalizeSql(sql), 'utf8').digest('hex');
}

export function parseMigrationFilename(filename: string): { version: string; name: string } | null {
  const match = FILENAME_PATTERN.exec(filename);
  if (match === null) {
    return null;
  }
  const version = match[1];
  const name = match[2];
  if (version === undefined || name === undefined) {
    return null;
  }
  return { version, name };
}

/**
 * Reads and validates every migration in a directory.
 *
 * @throws {Error} on an unparsable filename, duplicate version, or empty file —
 * configuration mistakes that must stop a release rather than be skipped.
 */
export function loadMigrationFiles(directory: string): MigrationFile[] {
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  const files: MigrationFile[] = [];
  const seenVersions = new Map<string, string>();

  for (const filename of entries) {
    const parsed = parseMigrationFilename(filename);
    if (parsed === null) {
      throw new Error(
        `Invalid migration filename "${filename}". Expected <version>_<snake_case_name>.sql (e.g. 0001_init.sql).`,
      );
    }
    const previous = seenVersions.get(parsed.version);
    if (previous !== undefined) {
      throw new Error(
        `Duplicate migration version ${parsed.version}: "${previous}" and "${filename}".`,
      );
    }
    seenVersions.set(parsed.version, filename);

    const raw = fs.readFileSync(path.join(directory, filename), 'utf8');
    if (raw.trim() === '') {
      throw new Error(`Migration "${filename}" is empty.`);
    }
    files.push({
      version: parsed.version,
      name: parsed.name,
      filename,
      sql: normalizeSql(raw),
      checksum: computeChecksum(raw),
    });
  }

  return files.sort((left, right) => Number(left.version) - Number(right.version));
}

/** Computes what still needs to run, and whether applied files have drifted. */
export function planMigrations(
  files: readonly MigrationFile[],
  applied: readonly AppliedMigration[],
): MigrationPlan {
  const appliedByVersion = new Map(applied.map((record) => [record.version, record]));
  const pending: MigrationFile[] = [];
  const alreadyApplied: MigrationFile[] = [];
  const mismatches: ChecksumMismatch[] = [];

  for (const file of files) {
    const record = appliedByVersion.get(file.version);
    if (record === undefined) {
      pending.push(file);
      continue;
    }
    alreadyApplied.push(file);
    if (record.checksum !== file.checksum) {
      mismatches.push({ version: file.version, recorded: record.checksum, actual: file.checksum });
    }
  }

  return { pending, alreadyApplied, mismatches };
}

/** Creates the bookkeeping table when absent. Idempotent. */
export async function ensureMigrationsTable(executor: SqlExecutor): Promise<void> {
  await executor.query(`
    create table if not exists ${MIGRATIONS_TABLE} (
      version      text        primary key,
      name         text        not null,
      checksum     text        not null,
      applied_at   timestamptz not null default now(),
      execution_ms integer     not null
    )
  `);
}

export async function readAppliedMigrations(executor: SqlExecutor): Promise<AppliedMigration[]> {
  const rows = await executor.query<{
    version: string;
    name: string;
    checksum: string;
    applied_at: Date | string;
  }>(`select version, name, checksum, applied_at from ${MIGRATIONS_TABLE} order by version asc`);

  return rows.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum,
    appliedAt:
      row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at),
  }));
}

export interface ApplyOptions {
  readonly log?: (message: string) => void;
}

/**
 * Applies pending migrations under an advisory lock.
 *
 * @throws {MigrationIntegrityError} when applied migrations were modified.
 * @throws {Error} when any single migration fails (transaction rolled back).
 */
export async function applyPendingMigrations(
  executor: SqlExecutor,
  files: readonly MigrationFile[],
  options: ApplyOptions = {},
): Promise<{ applied: readonly string[] }> {
  const log = options.log ?? (() => {});

  await ensureMigrationsTable(executor);
  await executor.query('select pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);

  try {
    // Re-read after acquiring the lock: another deploy may have just finished.
    const plan = planMigrations(files, await readAppliedMigrations(executor));
    if (plan.mismatches.length > 0) {
      throw new MigrationIntegrityError(plan.mismatches);
    }

    const appliedVersions: string[] = [];
    for (const migration of plan.pending) {
      const startedAt = process.hrtime.bigint();
      await executor.query('begin');
      try {
        await executor.query(migration.sql);
        const executionMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1_000_000);
        await executor.query(
          `insert into ${MIGRATIONS_TABLE} (version, name, checksum, execution_ms) values ($1, $2, $3, $4)`,
          [migration.version, migration.name, migration.checksum, executionMs],
        );
        await executor.query('commit');
        appliedVersions.push(migration.version);
        log(`Applied ${migration.filename} (${executionMs}ms)`);
      } catch (error) {
        await executor.query('rollback');
        const reason = error instanceof Error ? error.message : 'unknown error';
        throw new Error(`Migration ${migration.filename} failed and was rolled back: ${reason}`);
      }
    }

    if (appliedVersions.length === 0) {
      log('No pending migrations.');
    }
    return { applied: appliedVersions };
  } finally {
    await executor.query('select pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
  }
}

/** Human-readable status report for `db:status`. */
export function describeStatus(plan: MigrationPlan): string {
  const lines: string[] = [];
  lines.push(`Applied migrations: ${plan.alreadyApplied.length}`);
  lines.push(`Pending migrations: ${plan.pending.length}`);
  if (plan.pending.length > 0) {
    lines.push(`Pending: ${plan.pending.map((file) => file.filename).join(', ')}`);
  }
  if (plan.mismatches.length > 0) {
    lines.push(
      `Modified applied migrations: ${plan.mismatches.map((mismatch) => mismatch.version).join(', ')}`,
    );
  }
  return lines.join('\n');
}
