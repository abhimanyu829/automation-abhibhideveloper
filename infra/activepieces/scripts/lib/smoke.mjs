#!/usr/bin/env node
/**
 * Shared runner for the one-suite smoke scripts.
 *
 * These are deliberately thin: they invoke the real Phase 3 test that proves the
 * behaviour, rather than re-implementing a "smoke test" that could pass while the
 * actual assertion rots. `execution-smoke`, `webhook-smoke` and `schedule-smoke`
 * differ only in which test they select.
 *
 * vitest is launched through `node` and its own entry point because on Windows
 * `npx` is a `.cmd` shim that a child-process call cannot execute without a shell.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
// lib -> scripts -> activepieces -> infra -> repository root. Four hops, not
// three: this exact mistake made the Phase 3 gate report a false failure once.
const REPO_ROOT = dirname(dirname(dirname(dirname(LIB_DIR))));

/**
 * Run one test file, optionally narrowed by a `-t` name pattern.
 * Returns the process exit code so `process.exitCode` can carry it through.
 */
export function runSmoke({ file, pattern, label }) {
  const args = [
    join(REPO_ROOT, 'node_modules/vitest/vitest.mjs'),
    'run',
    '--config',
    join(REPO_ROOT, 'tests/vitest.activepieces.config.ts'),
    join(REPO_ROOT, file),
  ];
  if (pattern !== undefined) args.push('-t', pattern);

  console.log(`▶ ${label}`);
  try {
    execFileSync(process.execPath, args, { stdio: 'inherit', cwd: REPO_ROOT, timeout: 900_000 });
    console.log(`✔ ${label}`);
    return 0;
  } catch (error) {
    // A non-zero exit is the test's own verdict. Report it as such instead of a
    // stack trace, so the CI log line matches a failing test and not a script bug.
    console.error(`✖ ${label} failed (exit ${error.status ?? 'unknown'})`);
    return typeof error.status === 'number' ? error.status : 1;
  }
}
