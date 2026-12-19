import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoPath, run } from '../repo/helpers';

/**
 * Restore safety gaps not covered by recovery.test.ts (requirements 5.2-5.5):
 * tenant isolation after restore, corrupted archive rejected before any write,
 * the live database untouched, and the throwaway database removed afterwards.
 *
 * Test rows are written only into the throwaway restored database, never into
 * the live one, and the backup artifacts are only read (corruption is applied
 * to a copy in the OS temp directory).
 */

const adminRole = process.env['POSTGRES_USER'] ?? 'postgres';
const stamp = Date.now();
const restoreTarget = `saas_restore_iso_${stamp}`;
const corruptTarget = `saas_restore_corrupt_${stamp}`;
const missingManifestTarget = `saas_restore_nomanifest_${stamp}`;
const failedRestoreTarget = `saas_restore_failed_${stamp}`;
const tenantA = '11111111-1111-4111-8111-111111111111';
const tenantB = '22222222-2222-4222-8222-222222222222';

function psql(user: string, database: string, sql: string): { status: number; out: string } {
  const result = run('docker', [
    'compose',
    'exec',
    '-T',
    'postgres',
    'psql',
    '--username',
    user,
    '--dbname',
    database,
    '--no-psqlrc',
    '--tuples-only',
    '--no-align',
    '--quiet',
    '--set',
    'ON_ERROR_STOP=1',
    '--command',
    sql.replace(/\s+/g, ' ').trim(),
  ]);
  return { status: result.status ?? 1, out: `${result.stdout}`.trim() };
}

function databaseExists(name: string): boolean {
  const result = psql(
    adminRole,
    'postgres',
    `select count(*) from pg_database where datname = '${name}';`,
  );
  expect(result.status).toBe(0);
  return result.out === '1';
}

function dropDatabase(name: string): void {
  run(
    'docker',
    ['compose', 'exec', '-T', 'postgres', 'dropdb', '--username', adminRole, '--if-exists', name],
    { timeoutMs: 120_000 },
  );
}

/** Newest existing SaaS dump, or a fresh one when none exists. */
function newestDump(): string {
  const dir = repoPath('artifacts/backups');
  const pick = (): string | undefined =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.dump') && fs.existsSync(path.join(dir, `${f}.manifest.json`)))
          .sort()
          .pop()
      : undefined;
  let dump = pick();
  if (dump === undefined) {
    const backup = run('node', ['infra/scripts/backup-db.mjs'], { timeoutMs: 300_000 });
    expect(backup.status, backup.stderr).toBe(0);
    dump = pick();
  }
  expect(dump, 'no SaaS backup available').toBeDefined();
  return path.join(dir, dump ?? '');
}

describe('restore isolation and safety (requirements 5.2-5.5)', () => {
  let dump = '';
  let liveTenantsBefore = '';
  let tempDir = '';

  beforeAll(() => {
    dump = newestDump();
    liveTenantsBefore = psql(adminRole, 'saas', 'select count(*) from tenants;').out;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-iso-'));
  });

  it('a corrupted archive is rejected by the checksum guard before any database is created', () => {
    const copy = path.join(tempDir, path.basename(dump));
    const bytes = fs.readFileSync(dump);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(copy, bytes);
    fs.copyFileSync(`${dump}.manifest.json`, `${copy}.manifest.json`);

    const result = run(
      'node',
      [
        'infra/scripts/restore-db.mjs',
        '--input',
        copy,
        '--database',
        corruptTarget,
        '--confirm-target',
        corruptTarget,
      ],
      { timeoutMs: 120_000 },
    );
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/checksum does not match/i);
    expect(output).not.toContain('Creating empty target database');
    expect(databaseExists(corruptTarget)).toBe(false);
  });

  it('a missing manifest is refused before any database is created', () => {
    const copy = path.join(tempDir, `nomanifest-${path.basename(dump)}`);
    fs.copyFileSync(dump, copy);
    const result = run(
      'node',
      [
        'infra/scripts/restore-db.mjs',
        '--input',
        copy,
        '--database',
        missingManifestTarget,
        '--confirm-target',
        missingManifestTarget,
      ],
      { timeoutMs: 120_000 },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/no manifest found/i);
    expect(output).not.toContain('Creating empty target database');
    expect(databaseExists(missingManifestTarget)).toBe(false);
  });

  it('a failure after creation leaves no throwaway database behind', () => {
    const truncated = path.join(tempDir, `truncated-${path.basename(dump)}`);
    fs.writeFileSync(truncated, fs.readFileSync(dump).subarray(0, 4096));
    const result = run(
      'node',
      [
        'infra/scripts/restore-db.mjs',
        '--input',
        truncated,
        '--database',
        failedRestoreTarget,
        '--confirm-target',
        failedRestoreTarget,
        '--no-manifest',
      ],
      { timeoutMs: 120_000 },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toMatch(/--no-manifest given/);
    expect(output).toContain('Creating empty target database');
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/pg_restore failed/);
    expect(databaseExists(failedRestoreTarget)).toBe(false);
  });

  it('restores into a throwaway database and measures the duration', () => {
    const started = Date.now();
    const result = run(
      'node',
      [
        'infra/scripts/restore-db.mjs',
        '--input',
        dump,
        '--database',
        restoreTarget,
        '--confirm-target',
        restoreTarget,
      ],
      { timeoutMs: 300_000 },
    );
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    // eslint-disable-next-line no-console -- measured duration is evidence for the handoff
    console.log(`[restore-isolation] restore duration: ${seconds}s into ${restoreTarget}`);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(databaseExists(restoreTarget)).toBe(true);
    // The live database is never the restore target.
    expect(psql(adminRole, 'saas', 'select count(*) from tenants;').out).toBe(liveTenantsBefore);
  });

  it('forced row-level security is still on every tenant table in the restored database', () => {
    const missing = psql(
      adminRole,
      restoreTarget,
      `select string_agg(c.relname, ',') from pg_class c
        where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace
          and c.relname in ('tenants','tenant_memberships','workspaces','workspace_memberships','invitations','audit_events')
          and not (c.relrowsecurity and c.relforcerowsecurity);`,
    );
    expect(missing.status).toBe(0);
    expect(missing.out).toBe('');

    const live = psql(
      adminRole,
      'saas',
      `select count(*) from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace and relforcerowsecurity;`,
    ).out;
    const restored = psql(
      adminRole,
      restoreTarget,
      `select count(*) from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace and relforcerowsecurity;`,
    ).out;
    expect(Number(restored)).toBeGreaterThan(0);
    expect(restored).toBe(live);
  });

  it('a tenant-scoped query as the runtime role cannot see another tenant after restore', () => {
    const seed = psql(
      adminRole,
      restoreTarget,
      `insert into tenants (id, name, slug) values
         ('${tenantA}', 'Isolation A', 'iso-a-${stamp}'),
         ('${tenantB}', 'Isolation B', 'iso-b-${stamp}');`,
    );
    expect(seed.status, seed.out).toBe(0);

    const visible = (tenantId: string | null): string[] => {
      const setting = tenantId === null ? '' : `set app.tenant_id = '${tenantId}';`;
      const result = psql(
        'saas_app',
        restoreTarget,
        `${setting} select id from tenants where id in ('${tenantA}','${tenantB}') order by id;`,
      );
      expect(result.status, result.out).toBe(0);
      return result.out.split(/\r?\n/).filter((line) => /^[0-9a-f-]{36}$/.test(line));
    };

    expect(visible(tenantA)).toEqual([tenantA]);
    expect(visible(tenantB)).toEqual([tenantB]);
    expect(visible(null)).toEqual([]);

    // The runtime role is not a superuser and does not bypass row-level security.
    const flags = psql(
      'saas_app',
      restoreTarget,
      `select rolsuper::text || ',' || rolbypassrls::text from pg_roles where rolname = current_user;`,
    );
    expect(flags.out).toBe('false,false');
  });

  it('the throwaway database is removed afterwards and the live data is unchanged', () => {
    dropDatabase(restoreTarget);
    expect(databaseExists(restoreTarget)).toBe(false);
    expect(psql(adminRole, 'saas', 'select count(*) from tenants;').out).toBe(liveTenantsBefore);
  });

  afterAll(() => {
    dropDatabase(restoreTarget);
    dropDatabase(corruptTarget);
    dropDatabase(missingManifestTarget);
    dropDatabase(failedRestoreTarget);
    if (tempDir !== '') {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
