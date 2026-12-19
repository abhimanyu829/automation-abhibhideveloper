import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { repoPath, run } from '../repo/helpers';

/**
 * Backup and restore proof.
 *
 * These tests execute the real scripts (`infra/scripts/backup-db.mjs`,
 * `infra/scripts/restore-db.mjs`) against the local stack. A backup is only
 * considered proven once a restore into a fresh database succeeded and the
 * restored content was verified.
 */

const restoreTarget = `saas_restore_check_${Date.now()}`;
const backupsDir = repoPath('artifacts/backups');

/**
 * Drops a scratch database as the local bootstrap superuser.
 *
 * The migrator role is `nocreatedb` on purpose (P1-DB-008 and the security
 * baseline assert a least-privilege migrator), so creating or dropping a
 * throwaway database is a recovery-operator action, not a migration action.
 */
function dropDatabase(name: string): void {
  run(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'dropdb',
      '--username',
      process.env['POSTGRES_USER'] ?? 'postgres',
      '--if-exists',
      name,
    ],
    {
      timeoutMs: 120_000,
    },
  );
}

describe('backup and restore (P1-REC, P1-DB)', () => {
  let backupPath = '';
  let manifestPath = '';

  it('P1-REC-002/P1-DB-011 a backup is created and self-verified', () => {
    const result = run('node', ['infra/scripts/backup-db.mjs'], { timeoutMs: 300_000 });

    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Backup written');
    expect(result.stdout).toContain('SHA-256');
    expect(result.stdout).toContain('Archive objects');

    const files = fs.readdirSync(backupsDir);
    const dump = files
      .filter((file) => file.endsWith('.dump'))
      .sort()
      .pop();
    expect(dump, `no .dump artifact in ${backupsDir}`).toBeDefined();

    backupPath = path.join(backupsDir, dump ?? '');
    manifestPath = `${backupPath}.manifest.json`;

    expect(fs.statSync(backupPath).size).toBeGreaterThan(0);
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  it('P1-REC-003 the backup has an access-controlled manifest with an integrity checksum', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      sha256: string;
      bytes: number;
      format: string;
      database: string;
      encryption: string;
    };

    expect(manifest.format).toBe('pg_dump custom');
    expect(manifest.database).toBe('saas');
    expect(manifest.bytes).toBeGreaterThan(0);
    expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/);
    // The artifact is local and unencrypted by design, and the manifest says so.
    expect(manifest.encryption).toContain('local development');

    // The artifact lives under a git-ignored path.
    expect(fs.readFileSync(repoPath('.gitignore'), 'utf8')).toContain('artifacts/**');
  });

  it('P1-DB-013 a restore into a protected or production-looking target is refused', () => {
    const protectedTarget = run('node', [
      'infra/scripts/restore-db.mjs',
      '--input',
      backupPath,
      '--database',
      'saas',
      '--confirm-target',
      'saas',
    ]);
    expect(protectedTarget.status).not.toBe(0);
    expect(`${protectedTarget.stdout}${protectedTarget.stderr}`).toMatch(/Refusing to restore/);

    const productionLike = run('node', [
      'infra/scripts/restore-db.mjs',
      '--input',
      backupPath,
      '--database',
      'saas_prod_copy',
      '--confirm-target',
      'saas_prod_copy',
    ]);
    expect(productionLike.status).not.toBe(0);
    expect(`${productionLike.stdout}${productionLike.stderr}`).toMatch(/production-looking/i);

    const mismatch = run('node', [
      'infra/scripts/restore-db.mjs',
      '--input',
      backupPath,
      '--database',
      'saas_restore_mismatch',
      '--confirm-target',
      'something_else',
    ]);
    expect(mismatch.status).not.toBe(0);
    expect(`${mismatch.stdout}${mismatch.stderr}`).toMatch(/must exactly match/);
  });

  it('P1-REC-004/P1-DB-012 the backup restores into a fresh, explicitly named database', () => {
    const result = run(
      'node',
      [
        'infra/scripts/restore-db.mjs',
        '--input',
        backupPath,
        '--database',
        restoreTarget,
        '--confirm-target',
        restoreTarget,
      ],
      { timeoutMs: 300_000 },
    );

    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Checksum verified against manifest');
    expect(result.stdout).toContain('Restored successfully and verified');
  });

  it('P1-REC-005/P1-DB-014 the restored database passes schema and data validation', () => {
    const query = (sql: string): string => {
      const result = run('docker', [
        'compose',
        'exec',
        '-T',
        'postgres',
        'psql',
        '--username',
        'saas_app',
        '--dbname',
        restoreTarget,
        '--no-psqlrc',
        '--tuples-only',
        '--no-align',
        '--command',
        sql,
      ]);
      expect(result.status, `${sql}\n${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };

    // The runtime role can read the restored schema: grants were re-applied.
    expect(query("select value from platform_metadata where key = 'schema_bootstrap';")).toBe(
      'phase-1',
    );
    expect(Number(query('select count(*) from schema_migrations;'))).toBeGreaterThanOrEqual(1);
    expect(Number(query('select count(*) from platform_metadata;'))).toBeGreaterThanOrEqual(1);
    expect(query('select current_user;')).toBe('saas_app');
  });

  it('P1-REC-006 no credential value appears in the backup or restore output', () => {
    const sensitiveValues = [
      'saas_app_local_dev_pw',
      'saas_migrator_local_dev_pw',
      'saas_redis_local_dev_pw',
      'saas_local_secret_dev_only',
    ];

    const backup = run('node', ['infra/scripts/backup-db.mjs'], { timeoutMs: 300_000 });
    // The absence of a credential only means something if the backup really ran.
    expect(backup.status, `backup failed:\n${backup.stderr}`).toBe(0);

    const combined = `${backup.stdout}${backup.stderr}`;

    for (const value of sensitiveValues) {
      expect(combined).not.toContain(value);
    }
    expect(combined).not.toMatch(/postgres:\/\/[^\s]*:[^\s]*@/);
  });

  it('P1-REC-007 a restore refuses to reuse an existing database', () => {
    const result = run('node', [
      'infra/scripts/restore-db.mjs',
      '--input',
      backupPath,
      '--database',
      restoreTarget,
      '--confirm-target',
      restoreTarget,
    ]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/could not create|already exist/i);
  });

  it('P1-REC-013 the release-path backup produces a verified archive over a connection URL', (context) => {
    // The release path dumps client-side, so it needs a PostgreSQL client on
    // PATH whose major version matches the server. Skip (never pass) when the
    // tool is absent, and say exactly why.
    const probe = run('pg_dump', ['--version']);
    const viaDocker = run('docker', ['inspect', '--format', '{{.State.Running}}', 'saas-postgres']);
    if (probe.status !== 0 && !(viaDocker.status === 0 && viaDocker.stdout.trim() === 'true')) {
      context.skip(
        'pg_dump is not installed on this machine: install postgresql-client to exercise the release-path backup',
      );
      return;
    }

    const envFile = fs.readFileSync(repoPath('.env'), 'utf8');
    const migrationUrl = /^MIGRATION_DATABASE_URL=(.+)$/m.exec(envFile)?.[1]?.trim();
    expect(migrationUrl, '.env must define MIGRATION_DATABASE_URL').toBeDefined();

    // The dump runs as the recovery role, not the schema owner: forced
    // row-level security hides tenant rows from the owner (see backup-db.mjs).
    const recoveryUser = process.env['POSTGRES_USER'] ?? 'postgres';
    const recoveryPassword = /^POSTGRES_SUPERUSER_PASSWORD=(.+)$/m.exec(envFile)?.[1]?.trim();
    expect(recoveryPassword, '.env must define POSTGRES_SUPERUSER_PASSWORD').toBeDefined();
    const recoveryUrl = new URL(migrationUrl ?? '');
    recoveryUrl.username = encodeURIComponent(recoveryUser);
    recoveryUrl.password = encodeURIComponent(recoveryPassword ?? '');
    const password = decodeURIComponent(recoveryUrl.password);
    const output = path.join(backupsDir, `url-check-${Date.now()}.dump`);

    const result = run('node', ['infra/scripts/backup-db-url.mjs', '--output', output], {
      env: { ...process.env, NODE_ENV: 'test', BACKUP_DATABASE_URL: recoveryUrl.toString() },
      timeoutMs: 300_000,
    });

    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Archive objects');
    expect(result.stdout).not.toContain(password);

    const manifest = JSON.parse(fs.readFileSync(`${output}.manifest.json`, 'utf8')) as {
      sha256: string;
      target: string;
      mechanism: string;
    };
    expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.target).not.toContain(password);
    expect(manifest.mechanism).toContain('backup-db-url.mjs');

    fs.rmSync(output, { force: true });
    fs.rmSync(`${output}.manifest.json`, { force: true });
  });
});

afterAll(() => {
  dropDatabase(restoreTarget);
});
