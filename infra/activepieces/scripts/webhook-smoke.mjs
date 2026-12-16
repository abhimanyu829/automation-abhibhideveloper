#!/usr/bin/env node
/**
 * Proves a webhook delivery becomes a real run.
 *
 * "The webhook returned 200" is explicitly not evidence of execution — the
 * selected test posts a payload and then reads it back out of the executed step,
 * which is the only thing that distinguishes ingress from execution.
 */

import { runSmoke } from './lib/smoke.mjs';

process.exitCode = runSmoke({
  file: 'tests/webhooks/webhook.test.ts',
  pattern: 'P3-071',
  label: 'webhook smoke (delivery -> run -> payload in step output)',
});
