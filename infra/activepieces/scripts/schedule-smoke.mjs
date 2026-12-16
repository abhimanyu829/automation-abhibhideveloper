#!/usr/bin/env node
/**
 * Proves a scheduled trigger fires without any HTTP request.
 *
 * The selected test publishes a one-minute schedule and waits for a run to appear
 * on its own. It takes real wall-clock minutes — there is no way to hurry a
 * minute past the app's poller, and faking it would defeat the point.
 */

import { runSmoke } from './lib/smoke.mjs';

process.exitCode = runSmoke({
  file: 'tests/schedules/schedule.test.ts',
  pattern: 'P3-089',
  label: 'schedule smoke (real scheduled run, no HTTP request)',
});
