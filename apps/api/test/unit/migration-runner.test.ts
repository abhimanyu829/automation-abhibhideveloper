import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MIGRATION_ADVISORY_LOCK_KEY,
  MIGRATIONS_TABLE,
  MigrationIntegrityError,
  applyPendingMigrations,
  computeChecksum,
  describeStatus,
  loadMigrationFiles,
  normalizeSql,
  parseMigrationFilename,
  planMigrations,
  type AppliedMigration,
  type MigrationFile,
  type SqlExecutor,
} from '../../src/database/migrations/runner';

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'saas-migrations-'));
  temporaryDirectories.push(directory);
  return directory;
}

function writeMigration(directory: string, filename: string, contents: string): void {
  fs.writeFileSync(path.join(directory, filename), contents, 'utf8');
}

function migration(version: string, sql: string): MigrationFile {
  return {
    version,
    name: `migration_${version}`,
    filename: `${version}_migration_${version}.sql`,
    sql: normalizeSql(sql),
    checksum: computeChecksum(sql),
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** In-memory executor that records every statement and can fail on demand. */
class FakeExecutor implements SqlExecutor {
  readonly statements: { sql: string; params?: readonly unknown[] }[] = [];
  appliedRows: Record<string, unknown>[] = [];
  failWhen: RegExp | null = null;

  async query<Row extends Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]> {
    this.statements.push(params === undefined ? { sql } : { sql, params });
    if (this.failWhen !== null && this.failWhen.test(sql)) {
      throw new Error('simulated driver failure');
    }
    if (/select\s+version/i.test(sql)) {
      return this.appliedRows as Row[];
    }
    return [] as Row[];
  }

  /** Statements reduced to their leading keyword for readable assertions. */
  keywords(): string[] {
    return this.statements.map(
      (statement) => statement.sql.trim().split(/\s+/)[0]?.toLowerCase() ?? '',
    );
  }
}

describe('migration filename parsing (P1-DB)', () => {
  it('P1-DB-101 accepts <version>_<name>.sql', () => {
    expect(parseMigrationFilename('0001_platform_metadata.sql')).toEqual({
      version: '0001',
      name: 'platform_metadata',
    });
  });

  it.each([
    'init.sql',
    '0001-platform-metadata.sql',
    '0001_invalid-name.sql',
    '0001_init.txt',
    '.hidden.sql',
  ])('P1-DB-102 rejects the filename %s', (filename) => {
    expect(parseMigrationFilename(filename)).toBeNull();
  });
});

describe('migration checksums (P1-DB)', () => {
  it('P1-DB-103 normalizes line endings so a Windows checkout hashes like CI', () => {
    expect(normalizeSql('select 1;\r\nselect 2;\r\n')).toBe('select 1;\nselect 2;\n');
    expect(normalizeSql('select 1;\nselect 2;')).toBe('select 1;\nselect 2;\n');
    expect(computeChecksum('select 1;\r\n')).toBe(computeChecksum('select 1;\n'));
  });

  it('P1-DB-104 produces a different checksum when content changes', () => {
    expect(computeChecksum('create table a (id int);')).not.toBe(
      computeChecksum('create table b (id int);'),
    );
  });
});

describe('migration discovery (P1-DB)', () => {
  it('P1-DB-105 loads migrations in ascending numeric version order', () => {
    const directory = makeTemporaryDirectory();
    writeMigration(directory, '0010_ten.sql', 'select 10;');
    writeMigration(directory, '0002_two.sql', 'select 2;');
    writeMigration(directory, '0001_one.sql', 'select 1;');
    fs.writeFileSync(path.join(directory, 'notes.md'), 'ignored', 'utf8');

    const files = loadMigrationFiles(directory);

    expect(files.map((file) => file.version)).toEqual(['0001', '0002', '0010']);
    expect(files[0]?.checksum).toBe(computeChecksum('select 1;'));
  });

  it('P1-DB-106 refuses an invalid migration filename', () => {
    const directory = makeTemporaryDirectory();
    writeMigration(directory, 'init.sql', 'select 1;');

    expect(() => loadMigrationFiles(directory)).toThrow(/Invalid migration filename/);
  });

  it('P1-DB-107 refuses a duplicate migration version', () => {
    const directory = makeTemporaryDirectory();
    writeMigration(directory, '0001_first.sql', 'select 1;');
    writeMigration(directory, '0001_second.sql', 'select 2;');

    expect(() => loadMigrationFiles(directory)).toThrow(/Duplicate migration version 0001/);
  });

  it('P1-DB-108 refuses an empty migration', () => {
    const directory = makeTemporaryDirectory();
    writeMigration(directory, '0001_empty.sql', '   \n\n');

    expect(() => loadMigrationFiles(directory)).toThrow(/is empty/);
  });

  it('P1-DB-109 the repository migration directory is valid', () => {
    const migrationsDirectory = path.resolve(__dirname, '../../migrations');
    const files = loadMigrationFiles(migrationsDirectory);

    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(files[0]?.filename).toBe('0001_platform_metadata.sql');
  });
});

describe('migration planning (P1-DB)', () => {
  const first = migration('0001', 'create table a (id int);');
  const second = migration('0002', 'create table b (id int);');

  function applied(record: MigrationFile): AppliedMigration {
    return {
      version: record.version,
      name: record.name,
      checksum: record.checksum,
      appliedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  it('P1-DB-110 plans only unapplied migrations as pending', () => {
    const plan = planMigrations([first, second], [applied(first)]);

    expect(plan.pending.map((file) => file.version)).toEqual(['0002']);
    expect(plan.alreadyApplied.map((file) => file.version)).toEqual(['0001']);
    expect(plan.mismatches).toHaveLength(0);
  });

  it('P1-DB-111 reports an edited already-applied migration as a checksum mismatch', () => {
    const drifted: AppliedMigration = { ...applied(first), checksum: 'deadbeef' };
    const plan = planMigrations([first, second], [drifted]);

    expect(plan.mismatches).toHaveLength(1);
    expect(plan.mismatches[0]?.version).toBe('0001');
    expect(plan.mismatches[0]?.recorded).toBe('deadbeef');
    expect(plan.mismatches[0]?.actual).toBe(first.checksum);
  });

  it('P1-DB-112 plans everything as pending against an empty database', () => {
    const plan = planMigrations([first, second], []);

    expect(plan.pending).toHaveLength(2);
    expect(plan.alreadyApplied).toHaveLength(0);
  });

  it('P1-DB-113 the status report names pending and modified migrations', () => {
    const drifted: AppliedMigration = { ...applied(first), checksum: 'deadbeef' };
    const report = describeStatus(planMigrations([first, second], [drifted]));

    expect(report).toContain('Applied migrations: 1');
    expect(report).toContain('Pending migrations: 1');
    expect(report).toContain('Modified applied migrations: 0001');
  });
});

describe('migration application (P1-DB)', () => {
  it('P1-DB-114 applies each pending migration in its own transaction under an advisory lock', async () => {
    const executor = new FakeExecutor();
    const appliedFiles: string[] = [];

    const result = await applyPendingMigrations(executor, [migration('0001', 'select 1;')], {
      log: (message) => appliedFiles.push(message),
    });

    expect(result.applied).toEqual(['0001']);
    const lockStatement = executor.statements.find((statement) =>
      /pg_advisory_lock/.test(statement.sql),
    );
    expect(lockStatement?.params).toEqual([MIGRATION_ADVISORY_LOCK_KEY]);
    expect(MIGRATION_ADVISORY_LOCK_KEY).toBe(2024050101);
    expect(executor.keywords()).toEqual(
      expect.arrayContaining(['create', 'select', 'begin', 'insert', 'commit']),
    );
    // The bookkeeping row is written with the migration's own checksum.
    const insert = executor.statements.find((statement) => /insert into/.test(statement.sql));
    expect(insert?.params?.[0]).toBe('0001');
    expect(appliedFiles[0]).toMatch(/Applied 0001_migration_0001\.sql/);
  });

  it('P1-DB-115 rolls back and reports the failing migration', async () => {
    const executor = new FakeExecutor();
    executor.failWhen = /select 2;/;

    await expect(
      applyPendingMigrations(executor, [migration('0001', 'select 2;')]),
    ).rejects.toThrow(/failed and was rolled back.*simulated driver failure/);
    expect(executor.keywords()).toContain('rollback');
    expect(executor.keywords()).not.toContain('commit');
  });

  it('P1-DB-116 refuses to run when an applied migration was edited', async () => {
    const executor = new FakeExecutor();
    const file = migration('0001', 'select 1;');
    executor.appliedRows = [
      {
        version: '0001',
        name: file.name,
        checksum: 'tampered',
        applied_at: '2026-01-01T00:00:00.000Z',
      },
    ];

    await expect(applyPendingMigrations(executor, [file])).rejects.toBeInstanceOf(
      MigrationIntegrityError,
    );
    expect(executor.keywords()).not.toContain('begin');
  });

  it('P1-DB-117 releases the advisory lock even when a migration fails', async () => {
    const executor = new FakeExecutor();
    executor.failWhen = /select 1;/;

    await expect(
      applyPendingMigrations(executor, [migration('0001', 'select 1;')]),
    ).rejects.toThrow();
    expect(executor.statements.some((statement) => /pg_advisory_unlock/.test(statement.sql))).toBe(
      true,
    );
  });

  it('P1-DB-118 reports no work when everything is already applied', async () => {
    const executor = new FakeExecutor();
    const file = migration('0001', 'select 1;');
    executor.appliedRows = [
      {
        version: '0001',
        name: file.name,
        checksum: file.checksum,
        applied_at: '2026-01-01T00:00:00.000Z',
      },
    ];
    const messages: string[] = [];

    const result = await applyPendingMigrations(executor, [file], {
      log: (message) => messages.push(message),
    });

    expect(result.applied).toHaveLength(0);
    expect(messages).toContain('No pending migrations.');
  });

  it('P1-DB-119 creates the bookkeeping table idempotently', async () => {
    const executor = new FakeExecutor();

    await applyPendingMigrations(executor, [], {});

    const create = executor.statements.find((statement) => /create table/i.test(statement.sql));
    expect(create?.sql).toContain(MIGRATIONS_TABLE);
    expect(create?.sql).toContain('if not exists');
  });
});
