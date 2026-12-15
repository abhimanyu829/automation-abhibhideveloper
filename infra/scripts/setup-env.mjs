#!/usr/bin/env node
/**
 * Creates local environment files from the committed templates.
 *
 * Idempotent: an existing file is never overwritten, because a developer may
 * have local overrides that must not be silently reset.
 */
import fs from 'node:fs';
import path from 'node:path';
import { log, repoRoot } from './lib/common.mjs';

const targets = [
  { template: '.env.example', target: '.env' },
  { template: 'apps/web/.env.example', target: 'apps/web/.env.local' },
];

let created = 0;
let skipped = 0;

for (const entry of targets) {
  const templatePath = path.join(repoRoot, entry.template);
  const targetPath = path.join(repoRoot, entry.target);

  if (!fs.existsSync(templatePath)) {
    process.stderr.write(`error: template missing: ${entry.template}\n`);
    process.exit(1);
  }

  if (fs.existsSync(targetPath)) {
    log(`keep    ${entry.target} (already exists)`);
    skipped += 1;
    continue;
  }

  fs.copyFileSync(templatePath, targetPath);
  log(`create  ${entry.target} (from ${entry.template})`);
  created += 1;
}

log('');
log(`Environment files ready (${created} created, ${skipped} kept).`);
log(
  'These contain disposable LOCAL development values only. Never reuse them for staging or production.',
);
