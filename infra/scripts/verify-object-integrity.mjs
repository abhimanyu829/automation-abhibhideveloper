#!/usr/bin/env node
/**
 * Verifies that every stored template package still matches the SHA-256 recorded for it.
 *
 * Read-only: one SELECT against `automation_template_versions` and GET requests against the
 * private bucket. Nothing is written, repaired, or deleted.
 *
 * Database URL, in order: INTEGRITY_DATABASE_URL, MIGRATION_DATABASE_URL, BACKUP_DATABASE_URL.
 * Note: the table has FORCE ROW LEVEL SECURITY and the schema owner is not exempt, so the owner
 * role can see zero rows. When the connected role is subject to RLS the script says so; supply a
 * recovery role through INTEGRITY_DATABASE_URL for a complete check.
 *
 * Exit codes: 0 all match (or no objects), 1 mismatch or missing object, 3 BLOCKED (database or
 * storage unreachable, or configuration absent).
 *
 * Usage: pnpm ops:verify-objects
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadLocalEnvironment, log, repoRoot, setting } from './lib/common.mjs';

loadLocalEnvironment();

const EXIT_BLOCKED = 3;

function blocked(reason) {
  log(`BLOCKED: ${reason}`);
  process.exit(EXIT_BLOCKED);
}

/** Error text without anything that could carry a credential. */
function safeMessage(error) {
  const code = error?.code ?? error?.name ?? 'Error';
  return String(code);
}

const apiRequire = createRequire(path.join(repoRoot, 'apps', 'api', 'package.json'));
let pg;
let s3;
try {
  pg = apiRequire('pg');
  s3 = apiRequire('@aws-sdk/client-s3');
} catch {
  blocked('dependencies not installed (pg / @aws-sdk/client-s3 resolved from apps/api)');
}

const databaseUrl =
  setting('INTEGRITY_DATABASE_URL', '') ||
  setting('MIGRATION_DATABASE_URL', '') ||
  setting('BACKUP_DATABASE_URL', '');
const endpoint = setting('STORAGE_ENDPOINT', '');
const bucket = setting('STORAGE_BUCKET', '');
const accessKeyId = setting('STORAGE_ACCESS_KEY_ID', '');
const secretAccessKey = setting('STORAGE_SECRET_ACCESS_KEY', '');
if (databaseUrl === '') {
  blocked(
    'no database URL (INTEGRITY_DATABASE_URL, MIGRATION_DATABASE_URL or BACKUP_DATABASE_URL)',
  );
}
if (endpoint === '' || bucket === '' || accessKeyId === '' || secretAccessKey === '') {
  blocked(
    'storage configuration incomplete (STORAGE_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY)',
  );
}

// ── Database: read-only ──────────────────────────────────────────────────────
let rows;
let rlsWarning = false;
const db = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
try {
  await db.connect();
  await db.query('begin read only');
  const result = await db.query(
    'select storage_object_key, sha256_checksum from automation_template_versions order by created_at, id',
  );
  rows = result.rows;
  const role = await db.query(
    `select (r.rolsuper or r.rolbypassrls) as exempt,
            coalesce((select c.relforcerowsecurity from pg_class c
                      where c.oid = 'public.automation_template_versions'::regclass), false) as forced
       from pg_roles r where r.rolname = current_user`,
  );
  rlsWarning = rows.length === 0 && role.rows[0]?.exempt === false && role.rows[0]?.forced === true;
  await db.query('rollback');
} catch (error) {
  blocked(`database unreachable or unreadable (${safeMessage(error)})`);
} finally {
  await db.end().catch(() => undefined);
}

// ── Storage: stream and hash ─────────────────────────────────────────────────
const client = new s3.S3Client({
  endpoint,
  region: setting('STORAGE_REGION', 'us-east-1'),
  forcePathStyle: setting('STORAGE_FORCE_PATH_STYLE', 'true') !== 'false',
  credentials: { accessKeyId, secretAccessKey },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  maxAttempts: 2,
  requestHandler: { requestTimeout: 30_000, connectionTimeout: 10_000 },
});

const counts = { ok: 0, mismatch: 0, missing: 0 };
const problems = [];
for (const row of rows) {
  const key = row.storage_object_key;
  const expected = String(row.sha256_checksum).trim();
  try {
    const response = await client.send(new s3.GetObjectCommand({ Bucket: bucket, Key: key }));
    const hash = createHash('sha256');
    for await (const chunk of response.Body) {
      hash.update(chunk);
    }
    if (hash.digest('hex') === expected) {
      counts.ok += 1;
    } else {
      counts.mismatch += 1;
      problems.push(`mismatch ${key}`);
    }
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) {
      counts.missing += 1;
      problems.push(`missing  ${key}`);
    } else {
      blocked(`storage unreachable (${safeMessage(error)})`);
    }
  }
}

log(`objects checked: ${rows.length}`);
log(`ok: ${counts.ok}`);
log(`mismatch: ${counts.mismatch}`);
log(`missing: ${counts.missing}`);
for (const problem of problems) {
  log(problem);
}
if (rlsWarning) {
  log(
    'warning: 0 rows visible to a role subject to forced row-level security; ' +
      'set INTEGRITY_DATABASE_URL to a recovery role for a complete check.',
  );
}
process.exit(counts.mismatch + counts.missing > 0 ? 1 : 0);
