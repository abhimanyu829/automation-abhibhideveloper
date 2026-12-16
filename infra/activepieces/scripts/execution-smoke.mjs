#!/usr/bin/env node
/**
 * Proves a workflow actually executes on a worker.
 *
 * This is the check Phase 2 taught us to run first: a healthy container, a green
 * HTTP endpoint and a non-empty queue can all coexist with a platform where
 * nothing executes. The selected test creates a flow, triggers a real run and
 * reads the step output back out of the run record.
 */

import { runSmoke } from './lib/smoke.mjs';

process.exitCode = runSmoke({
  file: 'tests/execution/execution.test.ts',
  pattern: 'P3-030',
  label: 'execution smoke (real multi-step run on a worker)',
});
