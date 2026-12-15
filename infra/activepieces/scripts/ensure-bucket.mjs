#!/usr/bin/env node
/**
 * Create the Activepieces execution-data bucket if it does not exist.
 *
 * Activepieces validates its S3 configuration during startup and refuses to
 * start with `NoSuchBucket` — it does not create the bucket for you. That is the
 * right behaviour (a typo in the bucket name should not silently provision a new
 * bucket), but it means the deployment needs an explicit provisioning step before
 * the app is started.
 *
 * Idempotent: an existing bucket is left alone.
 *
 * Usage: node infra/activepieces/scripts/ensure-bucket.mjs [--network-endpoint]
 *   default: talks to the bucket through the published host port
 *            (127.0.0.1:AP_STORAGE_HOST_PORT), because this script runs on the
 *            host where the compose service name `object-storage` does not
 *            resolve.
 *   --network-endpoint: uses AP_S3_ENDPOINT (the compose service name), which
 *            is the address Activepieces itself uses.
 * Exit: 0 ok, 1 failure.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createS3Client } from './s3-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AP_DIR = join(HERE, '..');
const ENV_FILE = join(AP_DIR, '.env');
const useNetworkEndpoint = process.argv.includes('--network-endpoint');

if (!existsSync(ENV_FILE)) {
  console.error('✖ infra/activepieces/.env not found - run "pnpm ap:setup-env"');
  process.exit(1);
}

const env = new Map();
for (const rawLine of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line === '' || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  env.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
}

const bucket = env.get('AP_S3_BUCKET');
if (!bucket) {
  console.error('✖ AP_S3_BUCKET is not set');
  process.exit(1);
}

const endpoint = useNetworkEndpoint
  ? env.get('AP_S3_ENDPOINT')
  : `http://127.0.0.1:${env.get('AP_STORAGE_HOST_PORT') || '59001'}`;

const client = createS3Client({
  endpoint,
  accessKeyId: env.get('AP_S3_ACCESS_KEY_ID'),
  secretAccessKey: env.get('AP_S3_SECRET_ACCESS_KEY'),
  region: env.get('AP_S3_REGION') || 'us-east-1',
});

try {
  const before = await client.headBucket(bucket);
  if (before.exists) {
    console.log(`• bucket "${bucket}" already exists at ${endpoint}`);
  } else {
    const created = await client.createBucket(bucket);
    if (!created.ok) {
      console.error(`✖ creating bucket "${bucket}" returned HTTP ${created.status}`);
      process.exit(1);
    }
    console.log(`✔ created bucket "${bucket}" at ${endpoint}`);
  }
  const after = await client.headBucket(bucket);
  if (!after.exists) {
    console.error(`✖ bucket "${bucket}" still does not exist after provisioning`);
    process.exit(1);
  }
  console.log(
    `✔ bucket "${bucket}" is present and private (HEAD ${after.status} with credentials)`,
  );
} catch (error) {
  console.error(`✖ could not reach ${endpoint}: ${error.message}`);
  process.exit(1);
}
