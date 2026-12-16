import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { AP_ENV_FILE, envValue } from './support/deployment';
import { repoPath, repoRoot, run } from '../repo/helpers';

/**
 * Backup and restore verification (P2-DR).
 *
 * A backup is not proven until a restore succeeds, so these tests run the real
 * scripts: dump the live database, verify the archive, restore into a throwaway
 * database, and confirm the guards that stop an unusable restore.
 */

const BACKUP_ROOT = path.join(repoRoot, 'artifacts', 'activepieces-backups');

function backups(): string[] {
  if (!fs.existsSync(BACKUP_ROOT)) return [];
  return fs
    .readdirSync(BACKUP_ROOT)
    .map((name) => path.join(BACKUP_ROOT, name))
    .filter(
      (dir) => fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'manifest.json')),
    )
    .sort();
}

interface Manifest {
  readonly createdAt?: string;
  readonly release?: string;
  readonly database?: string;
  readonly dumpFile?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly pgRestoreTocEntries?: number;
  readonly publicTableCount?: number;
  readonly encryptionKeySha256Prefix?: string;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
}

/**
 * A full dump of this platform is hundreds of megabytes, so the backup and the
 * restore each run once and both reading tests share the result.
 */
let backupResult: ReturnType<typeof run> | undefined;
let restoreResult: ReturnType<typeof run> | undefined;

function ensureBackup(): ReturnType<typeof run> {
  backupResult ??= run(
    'node',
    [path.join('infra', 'activepieces', 'scripts', 'backup-postgres.mjs')],
    {
      timeoutMs: 600_000,
    },
  );
  return backupResult;
}

function ensureRestore(): ReturnType<typeof run> {
  restoreResult ??= run(
    'node',
    [path.join('infra', 'activepieces', 'scripts', 'restore-postgres.mjs')],
    {
      timeoutMs: 900_000,
    },
  );
  return restoreResult;
}

describe('backup (P2-DR)', () => {
  it('P2-DR-001 a backup is produced, checksummed and verified against the live schema', () => {
    const result = ensureBackup();

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('backup written');

    const latest = backups().at(-1);
    expect(latest).toBeDefined();
    const manifest = readManifest(latest ?? '');

    expect(manifest.release).toBe('ghcr.io/activepieces/activepieces:0.95.0');
    expect(manifest.database).toBe(envValue('AP_POSTGRES_DATABASE'));
    expect(manifest.bytes ?? 0).toBeGreaterThan(10_000);
    expect(manifest.publicTableCount ?? 0).toBeGreaterThan(20);
    // A pg_dump custom archive has a table of contents; the script refuses to
    // trust an archive it cannot list.
    expect(manifest.pgRestoreTocEntries ?? 0).toBeGreaterThanOrEqual(10);
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.encryptionKeySha256Prefix).toMatch(/^[0-9a-f]{16}$/);
  });

  it('P2-DR-002 the manifest records the encryption key fingerprint the data needs', () => {
    const manifest = readManifest(backups().at(-1) ?? '');
    const expected = createHash('sha256')
      .update(envValue('AP_ENCRYPTION_KEY'))
      .digest('hex')
      .slice(0, 16);

    expect(manifest.encryptionKeySha256Prefix).toBe(expected);
    // ... but never the key itself.
    const manifestText = JSON.stringify(manifest);
    expect(manifestText).not.toContain(envValue('AP_ENCRYPTION_KEY'));
  });
});

describe('restore (P2-DR)', () => {
  it('P2-DR-003 the newest backup restores into a throwaway database and is verified', () => {
    ensureBackup();
    const result = ensureRestore();

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('checksum    verified against manifest');
    expect(result.stdout).toContain("matches the backup's fingerprint");
    expect(result.stdout).toContain('pgvector extension present');
    expect(result.stdout).toContain('restored successfully and verified');
    expect(result.stdout).toContain('dropped the throwaway database');
    // The live database is never the restore target.
    expect(result.stdout).toContain('databases now');
    expect(result.stdout).not.toMatch(/ap_restore_check_\d{14},/);
  });

  it('P2-DR-004 the restored data is readable by the unprivileged application role', () => {
    ensureBackup();
    const result = ensureRestore();

    expect(result.status, result.stderr).toBe(0);
    const asAppRole = /as "([a-z_]+)"\s+read (\d+) project row\(s\)/.exec(result.stdout);
    expect(
      asAppRole,
      'the restore must report what the application role could read',
    ).not.toBeNull();
    expect(asAppRole?.[1]).toBe(envValue('AP_POSTGRES_USERNAME'));
    expect(Number(asAppRole?.[2])).toBeGreaterThan(0);
    expect(result.stdout).toContain('project');
    expect(result.stdout).toContain('flow');
  });

  it('P2-DR-005 a restore with the wrong encryption key is refused before anything is written', () => {
    const source = backups().at(-1);
    expect(source).toBeDefined();

    const tamperedDir = path.join(BACKUP_ROOT, `tampered-key-${Date.now()}`);
    fs.mkdirSync(tamperedDir, { recursive: true });
    const manifest = readManifest(source ?? '');
    fs.copyFileSync(
      path.join(source ?? '', manifest.dumpFile ?? ''),
      path.join(tamperedDir, manifest.dumpFile ?? 'activepieces.dump'),
    );
    fs.writeFileSync(
      path.join(tamperedDir, 'manifest.json'),
      JSON.stringify({ ...manifest, encryptionKeySha256Prefix: 'deadbeefdeadbeef' }, null, 2),
    );

    try {
      const result = run(
        'node',
        [
          path.join('infra', 'activepieces', 'scripts', 'restore-postgres.mjs'),
          '--from',
          tamperedDir,
        ],
        // The refusal itself is immediate; the budget covers spawning a shell and a
        // container under load. The default two minutes was reached once during a
        // full-suite run while other suites were still finishing.
        { timeoutMs: 240_000 },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('does not match the key this backup was taken with');
      expect(result.stderr).toContain('undecryptable');
    } finally {
      fs.rmSync(tamperedDir, { recursive: true, force: true });
    }
  });

  it('P2-DR-006 a corrupted archive is refused by the checksum guard', () => {
    const source = backups().at(-1);
    expect(source).toBeDefined();

    const tamperedDir = path.join(BACKUP_ROOT, `tampered-archive-${Date.now()}`);
    fs.mkdirSync(tamperedDir, { recursive: true });
    const manifest = readManifest(source ?? '');
    const dumpFile = manifest.dumpFile ?? 'activepieces.dump';
    fs.writeFileSync(path.join(tamperedDir, dumpFile), 'this is not a pg_dump archive');
    fs.writeFileSync(path.join(tamperedDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    try {
      const result = run('node', [
        path.join('infra', 'activepieces', 'scripts', 'restore-postgres.mjs'),
        '--from',
        tamperedDir,
      ]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('checksum mismatch');
    } finally {
      fs.rmSync(tamperedDir, { recursive: true, force: true });
    }
  });

  it('P2-DR-001 the backup scripts never read a SaaS database', () => {
    for (const script of ['backup-postgres.mjs', 'restore-postgres.mjs']) {
      const source = fs.readFileSync(
        repoPath(path.join('infra', 'activepieces', 'scripts', script)),
        'utf8',
      );

      expect(source).toContain('infra');
      expect(source).not.toContain('SAAS_');
      expect(source).not.toContain('saas-platform');
    }
    expect(envValue('AP_POSTGRES_DATABASE')).not.toBe('saas');
    expect(fs.existsSync(path.join(repoRoot, AP_ENV_FILE))).toBe(true);
  });
});
