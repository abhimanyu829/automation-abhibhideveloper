/**
 * Phase 3 acceptance gate.
 *
 *   pnpm ap:phase3:validate
 *
 * Runs the checks in the order that costs least first, and stops at the first
 * structural problem. The last step — the execution smoke — is the only one that
 * can prove the platform works, so it is never skipped and never inferred from an
 * earlier step's success.
 *
 * Exit 0 means: configuration valid, worker tier ready, queue sane, and a real
 * flow executed with a real output on a real worker.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// This file lives at <repo>/infra/activepieces/scripts/, so the repository root is
// four levels up. Getting this wrong does not fail loudly: the gate simply reports
// that the configuration step "failed" while `validate-config.mjs` exits 0 when run
// directly — which is exactly what happened the first time.
const REPO_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

const steps = [
  {
    name: 'configuration',
    command: ['node', join(REPO_ROOT, 'infra/activepieces/scripts/validate-config.mjs')],
    why: 'A deployment that cannot validate its own configuration must not be tested further.',
  },
  {
    name: 'worker tier readiness',
    command: ['node', join(REPO_ROOT, 'infra/activepieces/scripts/worker-health.mjs')],
    why: 'Health plus registry registration — the only proof a worker can receive work.',
  },
  {
    name: 'queue',
    command: ['node', join(REPO_ROOT, 'infra/activepieces/scripts/queue-status.mjs')],
    why: 'A stalled queue makes every later assertion meaningless.',
  },
  {
    name: 'execution (real run on a real worker)',
    // Invoke vitest through node rather than `npx`: on Windows `npx` is a `.cmd`
    // shim that `execFileSync` cannot launch without a shell, which turns a working
    // check into a spurious failure.
    command: [
      process.execPath,
      join(REPO_ROOT, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--config',
      join(REPO_ROOT, 'tests/vitest.activepieces.config.ts'),
      join(REPO_ROOT, 'tests/workers/worker.test.ts'),
      '-t',
      'P3-029',
    ],
    why: 'The Phase 2 lesson: everything above can be green while nothing executes.',
  },
];

let passed = 0;
for (const step of steps) {
  console.log(`\n▶ ${step.name}`);
  console.log(`  ${step.why}`);
  try {
    execFileSync(step.command[0], step.command.slice(1), {
      stdio: 'inherit',
      cwd: REPO_ROOT,
    });
    console.log(`✔ ${step.name}`);
    passed += 1;
  } catch {
    console.error(`\n✖ ${step.name} failed — stopping here.`);
    console.error(`  ${passed}/${steps.length} checks passed before this one.`);
    process.exit(1);
  }
}

console.log(`\n✔ Phase 3 gate: all ${steps.length} checks passed on this host.`);
console.log('  Not covered by this gate (see docs/phase-3/test-results.md):');
console.log('  - public HTTPS ingress (BLOCKED: no domain, DNS or certificate)');
console.log('  - external-client webhook delivery (BLOCKED: host is not publicly reachable)');
