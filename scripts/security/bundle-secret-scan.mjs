#!/usr/bin/env node
/**
 * Build the web and API bundles with random sentinel secret values and prove none of them end up in
 * the build output.
 *
 * How it works:
 *  1. Every secret variable the API configuration reads (apps/api/src/config/parse-env.ts) gets a
 *     random sentinel, shaped to pass that variable's validation (URLs stay URLs).
 *  2. `@saas/contracts`, the API and `next build` for apps/web run with the sentinels in the CHILD
 *     process environment only. No .env file is read by this script. Next.js loads
 *     apps/web/.env.local on its own, but values already present in the process environment win for
 *     the same names, so every secret name below is overridden by its sentinel.
 *  3. apps/web/.next and apps/api/dist are scanned byte-for-byte for each sentinel's random token.
 *  4. Output lists variable NAMES and hit counts only. Values are never printed.
 *  5. The sentinel-built output is deleted and the normal build is run again, so the repository is
 *     never left holding artifacts that were built with sentinel values.
 *
 * Usage:
 *   node scripts/security/bundle-secret-scan.mjs                 build, scan, rebuild normally
 *   node scripts/security/bundle-secret-scan.mjs --no-rebuild    skip the final normal rebuild
 *   node scripts/security/bundle-secret-scan.mjs --scan-only <dir> --sentinel NAME=TOKEN [...]
 *       scan one directory for the given tokens without building (used by the repo test)
 *
 * Exit code: 0 when no sentinel was found, 1 on any hit or build failure.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Secret variable names taken from the secret readers in apps/api/src/config/parse-env.ts. */
export const SECRET_VARIABLES = [
  'DATABASE_URL',
  'REDIS_URL',
  'STORAGE_ACCESS_KEY_ID',
  'STORAGE_SECRET_ACCESS_KEY',
  'AUTH_MFA_ENCRYPTION_KEY',
  'MAIL_SMTP_USER',
  'MAIL_SMTP_PASSWORD',
  'AI_GATEWAY_MASTER_KEY',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'ALERT_WEBHOOK_URL',
];

const hex = (bytes) => randomBytes(bytes).toString('hex');

/** Returns `{ NAME: { token, value } }`. The token is the random part that is searched for. */
export function generateSentinels() {
  const result = {};
  for (const name of SECRET_VARIABLES) {
    const token = `SENTINEL_${name}_${hex(12)}`;
    let value = token;
    if (name === 'ALERT_WEBHOOK_URL') {
      value = `https://hooks.sentinel.invalid/${token}`;
    } else if (name === 'DATABASE_URL') {
      value = `postgres://sentinel_user:${token}@db.sentinel.invalid:5432/sentinel`;
    } else if (name === 'REDIS_URL') {
      value = `rediss://:${token}@redis.sentinel.invalid:6379`;
    } else if (name === 'AUTH_MFA_ENCRYPTION_KEY') {
      // A real key is 64 hex characters; keep the token as a prefix so it stays searchable.
      value = `${token}${hex(16)}`;
    }
    result[name] = { token, value };
  }
  return result;
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

/**
 * Scans every file under each directory for each token. Binary safe: files are compared as bytes.
 * Missing directories are reported, not skipped silently.
 *
 * @returns {{ counts: Record<string, number>, files: number, missing: string[] }}
 */
export function scanDirectories(dirs, tokens) {
  const counts = Object.fromEntries(Object.keys(tokens).map((name) => [name, 0]));
  const needles = Object.entries(tokens).map(([name, token]) => [name, Buffer.from(token, 'utf8')]);
  const missing = [];
  let files = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      missing.push(dir);
      continue;
    }
    for (const file of walk(dir)) {
      files += 1;
      const content = fs.readFileSync(file);
      for (const [name, needle] of needles) {
        let from = 0;
        for (;;) {
          const at = content.indexOf(needle, from);
          if (at === -1) break;
          counts[name] += 1;
          from = at + needle.length;
        }
      }
    }
  }
  return { counts, files, missing };
}

function report(result) {
  for (const [name, count] of Object.entries(result.counts)) {
    console.log(`${count === 0 ? 'ok  ' : 'HIT '} ${name}: ${count}`);
  }
  console.log(`scanned ${result.files} files`);
  for (const dir of result.missing) {
    console.log(`MISSING directory: ${path.relative(REPO_ROOT, dir)}`);
  }
}

function pnpm(args, env) {
  execFileSync('pnpm', args, { cwd: REPO_ROOT, env, stdio: 'inherit', shell: true });
}

function removeOutputs() {
  fs.rmSync(path.join(REPO_ROOT, 'apps', 'web', '.next'), { recursive: true, force: true });
  fs.rmSync(path.join(REPO_ROOT, 'apps', 'api', 'dist'), { recursive: true, force: true });
}

function scanOnly(argv) {
  const dir = argv[argv.indexOf('--scan-only') + 1];
  const tokens = {};
  argv.forEach((arg, index) => {
    if (arg === '--sentinel') {
      const [name, ...rest] = (argv[index + 1] ?? '').split('=');
      if (name && rest.length > 0) tokens[name] = rest.join('=');
    }
  });
  if (!dir || Object.keys(tokens).length === 0) {
    console.error('usage: --scan-only <dir> --sentinel NAME=TOKEN [--sentinel ...]');
    return 2;
  }
  const result = scanDirectories([path.resolve(dir)], tokens);
  report(result);
  return result.missing.length > 0 || Object.values(result.counts).some((n) => n > 0) ? 1 : 0;
}

function main(argv) {
  if (argv.includes('--scan-only')) {
    return scanOnly(argv);
  }

  const sentinels = generateSentinels();
  const childEnv = { ...process.env };
  for (const [name, { value }] of Object.entries(sentinels)) {
    childEnv[name] = value;
  }
  // A fixed, public value: NEXT_PUBLIC_* is inlined into browser code by design, so it must never
  // carry a secret. Also stops a developer's own value from varying between scan runs.
  childEnv.NEXT_PUBLIC_API_BASE_URL = 'http://127.0.0.1:3001';
  const publicSecretNames = Object.keys(childEnv).filter(
    (name) => name.startsWith('NEXT_PUBLIC_') && Object.hasOwn(sentinels, name),
  );
  if (publicSecretNames.length > 0) {
    console.error(`NEXT_PUBLIC_ variables must not be secrets: ${publicSecretNames.join(', ')}`);
    return 1;
  }

  const tokens = Object.fromEntries(Object.entries(sentinels).map(([n, s]) => [n, s.token]));
  let exit = 0;
  try {
    removeOutputs();
    pnpm(['--filter', '@saas/contracts', 'build'], childEnv);
    pnpm(['--filter', '@saas/api', 'build'], childEnv);
    pnpm(['--filter', '@saas/web', 'build'], childEnv);
    const result = scanDirectories(
      [path.join(REPO_ROOT, 'apps', 'web', '.next'), path.join(REPO_ROOT, 'apps', 'api', 'dist')],
      tokens,
    );
    report(result);
    if (result.missing.length > 0 || Object.values(result.counts).some((n) => n > 0)) {
      exit = 1;
    }
  } catch (error) {
    console.error(`build failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    exit = 1;
  } finally {
    if (!argv.includes('--no-rebuild')) {
      console.log('rebuilding with the normal environment');
      removeOutputs();
      try {
        pnpm(['build'], { ...process.env });
      } catch {
        console.error('normal rebuild failed; build output is not valid');
        exit = 1;
      }
    }
  }
  return exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
