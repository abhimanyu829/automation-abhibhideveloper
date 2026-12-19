import { createRequire } from 'node:module';
import path from 'node:path';
import { log, repoRoot, setting } from './common.mjs';

export const EXIT_BLOCKED = 3;

export function blocked(reason) {
  log(`BLOCKED: ${reason}`);
  process.exit(EXIT_BLOCKED);
}

/** Error text without anything that could carry a credential. */
export function safeMessage(error) {
  return String(error?.code ?? error?.name ?? 'Error');
}

export function artifactsRoot() {
  return path.resolve(process.env['BACKUP_ARTIFACTS_ROOT'] || path.join(repoRoot, 'artifacts'));
}

/** Loads the S3 SDK from apps/api and builds a client from the STORAGE_* settings. */
export function createStorage() {
  let s3;
  try {
    s3 = createRequire(path.join(repoRoot, 'apps', 'api', 'package.json'))('@aws-sdk/client-s3');
  } catch {
    blocked('dependencies not installed (@aws-sdk/client-s3 resolved from apps/api)');
  }
  const endpoint = setting('STORAGE_ENDPOINT', '');
  const bucket = setting('STORAGE_BUCKET', '');
  const accessKeyId = setting('STORAGE_ACCESS_KEY_ID', '');
  const secretAccessKey = setting('STORAGE_SECRET_ACCESS_KEY', '');
  if (endpoint === '' || bucket === '' || accessKeyId === '' || secretAccessKey === '') {
    blocked(
      'storage configuration incomplete (STORAGE_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY)',
    );
  }
  const client = new s3.S3Client({
    endpoint,
    region: setting('STORAGE_REGION', 'us-east-1'),
    forcePathStyle: setting('STORAGE_FORCE_PATH_STYLE', 'true') !== 'false',
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
    requestHandler: { requestTimeout: 60_000, connectionTimeout: 10_000 },
  });
  return { s3, client, bucket };
}

/** True when an object key cannot be mapped to a path strictly inside the files directory. */
export function isUnsafeKey(key) {
  if (typeof key !== 'string' || key === '' || key.length > 1024) return true;
  if (key.includes('\0') || key.includes('\\') || key.includes(':')) return true;
  if (key.startsWith('/') || key.endsWith('/')) return true;
  return key.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/** Maps a key to an absolute path inside `filesDir`, or returns undefined when unsafe. */
export function resolveKeyPath(filesDir, key) {
  if (isUnsafeKey(key)) return undefined;
  const base = path.resolve(filesDir);
  const target = path.resolve(base, ...key.split('/'));
  return target.startsWith(base + path.sep) ? target : undefined;
}

/** Filesystem-safe UTC timestamp, e.g. 2025-01-01T00-00-00-000Z. */
export function stamp(date = new Date()) {
  return date.toISOString().replaceAll(':', '-').replaceAll('.', '-');
}
