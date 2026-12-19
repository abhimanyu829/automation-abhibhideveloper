#!/usr/bin/env node
/**
 * Read a container's environment for audit purposes **without ever printing a value**.
 *
 * Written after an audit command in this repository's Phase 5 preflight printed live local
 * development secrets because its masking filter silently did not apply. A tool that cannot
 * print a secret cannot leak one, so the redaction lives here rather than in each caller's
 * recollection.
 *
 * Usage:
 *   node scripts/security/env-audit.mjs ap-app
 *   node scripts/security/env-audit.mjs ap-app --names-only
 *
 * Output is one line per variable: `NAME  <classification>  <present|empty>  <length>`. Length
 * is included because "is this configured" is an audit question; the value is not, because no
 * audit question needs it.
 */
import { execFileSync } from 'node:child_process';

const SECRET_PATTERN =
  /(PASSWORD|PASSWD|SECRET|TOKEN|_KEY|KEY_ID|PRIVATE|CREDENTIAL|DATABASE_URL|REDIS_URL|DSN|CONNECTION)/iu;

function classify(name) {
  if (SECRET_PATTERN.test(name)) return 'secret';
  if (
    /MODE|ENVIRONMENT|TYPE|HOST|PORT|REGION|BUCKET|USER|USERNAME|NAME|PATH|LOG_LEVEL|NODE_ENV/iu.test(
      name,
    )
  ) {
    return 'config';
  }
  return 'flag';
}

const [container, ...rest] = process.argv.slice(2);
if (container === undefined || container === '') {
  process.stderr.write('usage: node scripts/security/env-audit.mjs <container> [--names-only]\n');
  process.exit(2);
}

const namesOnly = rest.includes('--names-only');

let raw;
try {
  raw = execFileSync('docker', ['inspect', container, '--format', '{{json .Config.Env}}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (error) {
  process.stderr.write(
    `could not inspect ${container}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}

/** @type {unknown} */
let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  process.stderr.write('docker returned output that is not JSON\n');
  process.exit(1);
}

if (!Array.isArray(parsed)) {
  process.stderr.write('docker returned no environment array\n');
  process.exit(1);
}

const rows = parsed
  .filter((entry) => typeof entry === 'string')
  .map((entry) => {
    const separator = entry.indexOf('=');
    const name = separator === -1 ? entry : entry.slice(0, separator);
    const value = separator === -1 ? '' : entry.slice(separator + 1);
    return { name, present: value !== '', length: value.length };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

const header = namesOnly ? 'NAME\tCLASSIFICATION' : 'NAME\tCLASSIFICATION\tSTATE\tLENGTH';
process.stdout.write(`${header}\n`);
for (const row of rows) {
  const classification = classify(row.name);
  if (namesOnly) {
    process.stdout.write(`${row.name}\t${classification}\n`);
    continue;
  }
  const state = row.present ? 'present' : 'empty';
  process.stdout.write(`${row.name}\t${classification}\t${state}\t${String(row.length)}\n`);
}

const secrets = rows.filter((row) => classify(row.name) === 'secret');
process.stdout.write(
  `\n${String(rows.length)} variables; ${String(secrets.length)} classified as secret ` +
    `(${String(secrets.filter((row) => row.present).length)} configured). No values were read out.\n`,
);
