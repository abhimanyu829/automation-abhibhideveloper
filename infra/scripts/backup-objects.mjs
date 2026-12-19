#!/usr/bin/env node
/**
 * Backs up every object of the configured STORAGE bucket.
 *
 * Output: <root>/object-backups/objects-<UTC timestamp>/{files/<key>, manifest.json}
 * where <root> is ./artifacts unless BACKUP_ARTIFACTS_ROOT is set. The manifest records
 * createdAt, bucket, objectCount, totalBytes and {key,size,sha256} per object. Read-only against
 * the bucket. An empty bucket is a valid backup (objectCount 0). No credential is printed.
 *
 * Exit codes: 0 done, 1 failure (unsafe key, read error), 3 BLOCKED (configuration or storage).
 *
 * Usage: pnpm ops:backup-objects
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { loadLocalEnvironment, log } from './lib/common.mjs';
import {
  artifactsRoot,
  blocked,
  createStorage,
  resolveKeyPath,
  safeMessage,
  stamp,
} from './lib/object-backup.mjs';

loadLocalEnvironment();
const { s3, client, bucket } = createStorage();
const started = Date.now();

const keys = [];
try {
  let token;
  do {
    const page = await client.send(
      new s3.ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    );
    for (const item of page.Contents ?? []) keys.push(item.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
} catch (error) {
  blocked(`storage unreachable or unreadable (${safeMessage(error)})`);
}

const createdAt = new Date();
const backupDir = path.join(artifactsRoot(), 'object-backups', `objects-${stamp(createdAt)}`);
const filesDir = path.join(backupDir, 'files');

// Validate every key before writing anything.
for (const key of keys) {
  if (resolveKeyPath(filesDir, key) === undefined) {
    log(`error: refusing unsafe object key (${keys.indexOf(key)})`);
    process.exit(1);
  }
}
fs.mkdirSync(filesDir, { recursive: true });

const objects = [];
let totalBytes = 0;
try {
  for (const key of keys) {
    const target = resolveKeyPath(filesDir, key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const response = await client.send(new s3.GetObjectCommand({ Bucket: bucket, Key: key }));
    const hash = createHash('sha256');
    let size = 0;
    response.Body.on('data', (chunk) => {
      hash.update(chunk);
      size += chunk.length;
    });
    await pipeline(response.Body, fs.createWriteStream(target));
    objects.push({ key, size, sha256: hash.digest('hex') });
    totalBytes += size;
  }
} catch (error) {
  fs.rmSync(backupDir, { recursive: true, force: true });
  log(`error: object backup failed (${safeMessage(error)}); partial backup removed`);
  process.exit(1);
}

const manifest = {
  createdAt: createdAt.toISOString(),
  bucket,
  objectCount: objects.length,
  totalBytes,
  objects,
};
fs.writeFileSync(path.join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
log(
  `object backup complete: objects=${objects.length} totalBytes=${totalBytes} ` +
    `durationMs=${Date.now() - started}`,
);
log(`backup directory: ${path.relative(process.cwd(), backupDir) || backupDir}`);
