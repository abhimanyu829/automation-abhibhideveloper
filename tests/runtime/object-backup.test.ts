import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as S3Module from '@aws-sdk/client-s3';
import { repoPath, run } from '../repo/helpers';

/**
 * Object backup and restore (release-gap-closure requirement 1), against the local object
 * storage (127.0.0.1:59000). Test objects live under a unique namespace in the live bucket and
 * are removed afterwards. Backups go to a temp BACKUP_ARTIFACTS_ROOT.
 */
const apiRequire = createRequire(repoPath('apps/api/package.json'));
const s3 = apiRequire('@aws-sdk/client-s3') as typeof S3Module;

function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    for (const raw of fs.readFileSync(repoPath('.env'), 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      const at = line.indexOf('=');
      if (line === '' || line.startsWith('#') || at <= 0) continue;
      env[line.slice(0, at).trim()] = line
        .slice(at + 1)
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // no .env: rely on the process environment
  }
  return env;
}
const fileEnv = loadEnv();
const setting = (key: string): string => process.env[key] ?? fileEnv[key] ?? '';

const bucket = setting('STORAGE_BUCKET');
const client = new s3.S3Client({
  endpoint: setting('STORAGE_ENDPOINT'),
  region: setting('STORAGE_REGION') || 'us-east-1',
  forcePathStyle: setting('STORAGE_FORCE_PATH_STYLE') !== 'false',
  credentials: {
    accessKeyId: setting('STORAGE_ACCESS_KEY_ID'),
    secretAccessKey: setting('STORAGE_SECRET_ACCESS_KEY'),
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const namespace = `object-backup-test-${Date.now()}`;
const testKeys = [0, 1, 2].map((i) => `${namespace}/nested/file-${i}.txt`);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'object-backup-'));
const env = { ...process.env, BACKUP_ARTIFACTS_ROOT: tempRoot };
let storageUp = false;

async function bucketExists(name: string): Promise<boolean> {
  try {
    await client.send(new s3.HeadBucketCommand({ Bucket: name }));
    return true;
  } catch {
    return false;
  }
}

async function listBuckets(): Promise<string[]> {
  const result = await client.send(new s3.ListBucketsCommand({}));
  return (result.Buckets ?? []).map((b) => b.Name ?? '');
}

function latestBackup(): string {
  const root = path.join(tempRoot, 'object-backups');
  const names = fs.readdirSync(root).sort();
  return path.join(root, names.at(-1) ?? '');
}

beforeAll(async () => {
  try {
    for (const [i, key] of testKeys.entries()) {
      await client.send(
        new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: `object backup test ${i}` }),
      );
    }
    storageUp = true;
  } catch {
    storageUp = false;
  }
}, 60_000);

afterAll(async () => {
  if (storageUp) {
    for (const key of testKeys) {
      await client.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {});
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}, 60_000);

describe('object backup and restore', () => {
  it('backs up, restores into a disposable bucket, verifies and removes it', async (context) => {
    if (!storageUp) return context.skip('BLOCKED: local object storage not reachable');
    const backup = run('node', ['infra/scripts/backup-objects.mjs'], { env, timeoutMs: 120_000 });
    expect(backup.status).toBe(0);
    expect(backup.stdout).toMatch(/object backup complete: objects=\d+/);

    const dir = latestBackup();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.bucket).toBe(bucket);
    expect(manifest.objectCount).toBe(manifest.objects.length);
    expect(manifest.objectCount).toBeGreaterThanOrEqual(3);
    for (const key of testKeys) {
      expect(manifest.objects.some((o: { key: string }) => o.key === key)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'files', ...key.split('/')))).toBe(true);
    }

    const restore = run('node', ['infra/scripts/restore-objects.mjs', '--from', dir], {
      env,
      timeoutMs: 120_000,
    });
    expect(restore.status).toBe(0);
    expect(restore.stdout).toContain(`uploaded: ${manifest.objectCount}`);
    expect(restore.stdout).toContain(`verified: ${manifest.objectCount}`);
    expect(restore.stdout).toContain('mismatched: 0');
    expect(restore.stdout).toMatch(/durations: verifyBackupMs=\d+ uploadMs=\d+ readbackMs=\d+/);
    expect(restore.stdout).toContain('restore verified');
    expect((await listBuckets()).filter((n) => n.startsWith('restore-check-'))).toEqual([]);
    expect(`${restore.stdout}${restore.stderr}`).not.toContain(
      setting('STORAGE_SECRET_ACCESS_KEY'),
    );
  }, 240_000);

  it('refuses a corrupted backup file before creating any bucket', async (context) => {
    if (!storageUp) return context.skip('BLOCKED: local object storage not reachable');
    const copy = path.join(tempRoot, 'corrupt-copy');
    fs.cpSync(latestBackup(), copy, { recursive: true });
    fs.appendFileSync(path.join(copy, 'files', ...(testKeys[0] ?? '').split('/')), 'x');
    const before = await listBuckets();
    const result = run('node', ['infra/scripts/restore-objects.mjs', '--from', copy], { env });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('refusing');
    expect(await listBuckets()).toEqual(before);
  }, 120_000);

  it('refuses a backup with no manifest', async (context) => {
    if (!storageUp) return context.skip('BLOCKED: local object storage not reachable');
    const copy = path.join(tempRoot, 'no-manifest');
    fs.cpSync(latestBackup(), copy, { recursive: true });
    fs.rmSync(path.join(copy, 'manifest.json'));
    const before = await listBuckets();
    const result = run('node', ['infra/scripts/restore-objects.mjs', '--from', copy], { env });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('manifest.json is missing');
    expect(await listBuckets()).toEqual(before);
  }, 120_000);

  it('refuses the live bucket name as the target', async (context) => {
    if (!storageUp) return context.skip('BLOCKED: local object storage not reachable');
    const result = run(
      'node',
      ['infra/scripts/restore-objects.mjs', '--from', latestBackup(), '--target', bucket],
      { env },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('equals the live bucket');
    expect(await bucketExists(bucket)).toBe(true);
  }, 120_000);
});
