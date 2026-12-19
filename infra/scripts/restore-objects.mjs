#!/usr/bin/env node
/**
 * Proves an object backup is restorable by restoring it into a DISPOSABLE bucket.
 *
 * Guards:
 *   * the backup directory (default: newest under <root>/object-backups) must contain a valid
 *     manifest.json and every listed file with the recorded size and SHA-256. This is checked
 *     for ALL files before anything is created or written,
 *   * the target bucket is `restore-check-<timestamp>` (or --target, which must start with
 *     `restore-check-`), must differ from the live STORAGE_BUCKET and must not already exist,
 *   * the disposable bucket and its objects are deleted afterwards unless --keep is passed
 *     (also on failure, unless --keep).
 *
 * After upload every object is read back and its SHA-256 compared. Counts and durations are
 * printed. No credential is printed.
 *
 * Exit codes: 0 restored and verified, 1 refused or verification failed, 3 BLOCKED.
 *
 * Usage: pnpm ops:restore-objects -- [--from <dir>] [--target <bucket>] [--keep]
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fail, loadLocalEnvironment, log } from './lib/common.mjs';
import {
  artifactsRoot,
  blocked,
  createStorage,
  isUnsafeKey,
  resolveKeyPath,
  safeMessage,
} from './lib/object-backup.mjs';

loadLocalEnvironment();
const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    from: { type: 'string' },
    target: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});

if (process.env['NODE_ENV'] === 'production') {
  fail('Refusing to run: restore verification must never target production.');
}

const { s3, client, bucket: liveBucket } = createStorage();

// ── Locate the backup ────────────────────────────────────────────────────────────────────────
function newestBackupDir() {
  const root = path.join(artifactsRoot(), 'object-backups');
  let names = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('objects-'))
      .map((e) => e.name)
      .sort();
  } catch {
    // handled below
  }
  return names.length === 0 ? undefined : path.join(root, names[names.length - 1]);
}

const backupDir = values.from !== undefined ? path.resolve(values.from) : newestBackupDir();
if (backupDir === undefined) fail('no object backup found; run `pnpm ops:backup-objects` first.');
const filesDir = path.join(backupDir, 'files');
const manifestPath = path.join(backupDir, 'manifest.json');

// ── Verify everything BEFORE writing anything ───────────────────────────────────────────────
if (!fs.existsSync(manifestPath)) fail('refusing: manifest.json is missing from the backup.');
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch {
  fail('refusing: manifest.json is not valid JSON.');
}
if (!Array.isArray(manifest?.objects)) fail('refusing: manifest has no objects list.');
const objects = manifest.objects;
if (
  manifest.objectCount !== objects.length ||
  objects.reduce((sum, o) => sum + (Number.isInteger(o?.size) ? o.size : NaN), 0) !==
    manifest.totalBytes
) {
  fail('refusing: manifest totals do not match its object list.');
}
const verifyStart = Date.now();
for (const object of objects) {
  if (
    isUnsafeKey(object?.key) ||
    !Number.isInteger(object.size) ||
    !/^[0-9a-f]{64}$/.test(object.sha256)
  ) {
    fail('refusing: manifest contains an invalid or unsafe entry.');
  }
  const file = resolveKeyPath(filesDir, object.key);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    fail(`refusing: backup file missing for key ${object.key}`);
  }
  if (!stat.isFile() || stat.size !== object.size) {
    fail(`refusing: size mismatch for key ${object.key}`);
  }
  const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest !== object.sha256) fail(`refusing: SHA-256 mismatch for key ${object.key}`);
}
const verifyMs = Date.now() - verifyStart;

// ── Target bucket guards ─────────────────────────────────────────────────────────────────────
const target =
  values.target ??
  `restore-check-${new Date()
    .toISOString()
    .toLowerCase()
    .replace(/[^0-9a-z]/g, '')}`;
if (target === liveBucket) fail('refusing: target bucket equals the live bucket.');
if (!/^restore-check-[a-z0-9][a-z0-9-]{0,40}$/.test(target)) {
  fail('refusing: target bucket must be named restore-check-<suffix> (lowercase, digits, -).');
}

let exists = true;
try {
  await client.send(new s3.HeadBucketCommand({ Bucket: target }));
} catch (error) {
  if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') {
    exists = false;
  } else {
    blocked(`storage unreachable (${safeMessage(error)})`);
  }
}
if (exists) fail('refusing: target bucket already exists.');

// ── Restore, read back, compare ──────────────────────────────────────────────────────────────
async function deleteBucket(name) {
  let token;
  do {
    const page = await client.send(
      new s3.ListObjectsV2Command({ Bucket: name, ContinuationToken: token }),
    );
    for (const item of page.Contents ?? []) {
      await client.send(new s3.DeleteObjectCommand({ Bucket: name, Key: item.Key }));
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  await client.send(new s3.DeleteBucketCommand({ Bucket: name }));
}

let created = false;
let exitCode = 0;
const counts = { uploaded: 0, verified: 0, mismatched: 0 };
let uploadMs = 0;
let readbackMs = 0;
try {
  await client.send(new s3.CreateBucketCommand({ Bucket: target }));
  created = true;

  const uploadStart = Date.now();
  for (const object of objects) {
    const file = resolveKeyPath(filesDir, object.key);
    await client.send(
      new s3.PutObjectCommand({
        Bucket: target,
        Key: object.key,
        Body: fs.readFileSync(file),
        ContentLength: object.size,
      }),
    );
    counts.uploaded += 1;
  }
  uploadMs = Date.now() - uploadStart;

  const readStart = Date.now();
  for (const object of objects) {
    const response = await client.send(
      new s3.GetObjectCommand({ Bucket: target, Key: object.key }),
    );
    const hash = createHash('sha256');
    for await (const chunk of response.Body) hash.update(chunk);
    if (hash.digest('hex') === object.sha256) {
      counts.verified += 1;
    } else {
      counts.mismatched += 1;
      log(`mismatch after restore: ${object.key}`);
    }
  }
  readbackMs = Date.now() - readStart;
  if (counts.mismatched > 0 || counts.verified !== objects.length) exitCode = 1;
} catch (error) {
  log(`error: restore failed (${safeMessage(error)})`);
  exitCode = 1;
}

let cleanup = 'kept';
if (created && !values.keep) {
  const cleanupStart = Date.now();
  try {
    await deleteBucket(target);
    cleanup = `deleted in ${Date.now() - cleanupStart}ms`;
  } catch (error) {
    cleanup = `FAILED (${safeMessage(error)}); remove bucket ${target} manually`;
    exitCode = 1;
  }
}

log(`restore target bucket: ${target}`);
log(`manifest objects: ${objects.length}`);
log(`uploaded: ${counts.uploaded}`);
log(`verified: ${counts.verified}`);
log(`mismatched: ${counts.mismatched}`);
log(`durations: verifyBackupMs=${verifyMs} uploadMs=${uploadMs} readbackMs=${readbackMs}`);
log(`disposable bucket: ${cleanup}`);
log(exitCode === 0 ? 'restore verified' : 'restore FAILED');
process.exit(exitCode);
