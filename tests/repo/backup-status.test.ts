import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from './helpers';

const script = 'infra/scripts/backup-status.mjs';
const roots: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-status-'));
  roots.push(dir);
  return dir;
}
function status(root: string) {
  return run('node', [script], { env: { ...process.env, BACKUP_ARTIFACTS_ROOT: root } });
}
function write(file: string, body: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
}

afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

describe('backup-status', () => {
  it('prints NO_BACKUP for all three and exits 1 when nothing exists', () => {
    const result = status(tempRoot());
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('NO_BACKUP saas');
    expect(result.stdout).toContain('NO_BACKUP activepieces');
    expect(result.stdout).toContain('NO_BACKUP objects');
  });

  it('reports newest of each, exits 0, and never prints manifest secrets', () => {
    const root = tempRoot();
    const old = new Date(Date.now() - 7200_000).toISOString();
    const recent = new Date(Date.now() - 60_000).toISOString();
    write(path.join(root, 'backups', 'saas-old.dump.manifest.json'), { createdAt: old });
    write(path.join(root, 'backups', 'saas-new.dump.manifest.json'), {
      createdAt: recent,
      sha256: 'SECRETDIGEST',
    });
    write(path.join(root, 'activepieces-backups', '2020-01-01T00-00-00-000Z', 'manifest.json'), {
      createdAt: recent,
      encryptionKeySha256Prefix: 'SECRETPREFIX',
    });
    write(path.join(root, 'object-backups', 'objects-2020-01-01T00-00-00-000Z', 'manifest.json'), {
      createdAt: recent,
      objects: [{ key: 'SECRETKEY', sha256: 'SECRETOBJ' }],
    });
    const result = status(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('newest=saas-new.dump');
    expect(result.stdout).toContain('newest=2020-01-01T00-00-00-000Z');
    expect(result.stdout).toContain('objects: newest=objects-2020-01-01T00-00-00-000Z');
    expect(result.stdout).toMatch(/ageSeconds=(5\d|6\d)\b/);
    expect(result.stdout).not.toContain('SECRET');
  });

  it('exits 1 and names the missing object backup when only database backups exist', () => {
    const root = tempRoot();
    write(path.join(root, 'backups', 'saas-a.dump.manifest.json'), {
      createdAt: new Date().toISOString(),
    });
    const result = status(root);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('NO_BACKUP activepieces');
    expect(result.stdout).toContain('NO_BACKUP objects');
  });
});
