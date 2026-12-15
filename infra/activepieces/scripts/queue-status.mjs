/**
 * Report queue depth and — more usefully — queue age.
 *
 *   pnpm ap:queue            # one report
 *   pnpm ap:queue --watch    # report every 5s
 *
 * Reads BullMQ keys with read-only Redis commands only: SCAN, TYPE, LLEN, ZCARD,
 * ZRANGE WITHSCORES, HGET. Nothing here can mutate or consume a job, so running it
 * cannot change the system it measures.
 *
 * Alert on AGE, not depth: a single waiting job that is 40 minutes old is a broken
 * platform, and four waiting jobs that are 2ms old is a busy one. Depth alone
 * cannot tell those apart.
 */

import { execFileSync } from 'node:child_process';

import { envValue } from './lib/api-client.mjs';

/** A waiting job older than this means nobody is picking work up. */
const AGE_WARN_MS = 60_000;
const AGE_CRIT_MS = 300_000;

function redis(...args) {
  return execFileSync(
    'docker',
    [
      'exec',
      'ap-redis',
      'redis-cli',
      '--no-auth-warning',
      '-a',
      envValue('AP_REDIS_PASSWORD'),
      ...args,
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  ).trim();
}

function sample() {
  const counters = {
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
    completed: 0,
    oldestWaitingAgeMs: 0,
    keysScanned: 0,
  };

  const keys = redis('--scan', '--pattern', 'bull:*')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

  for (const key of keys) {
    counters.keysScanned += 1;
    const queue = key.split(':')[1];
    if (key.endsWith(':wait') || key.endsWith(':paused')) {
      counters.waiting += Number(redis('llen', key) || '0');
      for (const entry of redis('lrange', key, '0', '-1').split(/\r?\n/)) {
        const jobId = entry.trim();
        if (jobId === '') continue;
        const timestamp = Number(redis('hget', `bull:${queue}:${jobId}`, 'timestamp') || '0');
        if (Number.isFinite(timestamp) && timestamp > 0) {
          const age = Date.now() - timestamp;
          if (age > counters.oldestWaitingAgeMs) counters.oldestWaitingAgeMs = age;
        }
      }
    } else if (key.endsWith(':active')) {
      counters.active += Number(redis('llen', key) || '0');
    } else if (key.endsWith(':delayed') || key.endsWith(':prioritized')) {
      counters.delayed += Number(redis('zcard', key) || '0');
    } else if (key.endsWith(':failed')) {
      counters.failed += Number(redis('zcard', key) || '0');
    } else if (key.endsWith(':completed')) {
      counters.completed += Number(redis('zcard', key) || '0');
    }
  }
  return counters;
}

function verdict(counters) {
  if (counters.keysScanned === 0) {
    // Not the same thing as an idle queue: it means the scan saw nothing, which is
    // usually a wrong Redis instance or an empty database.
    return { level: 'unknown', message: 'no bull:* keys found — is this the right Redis?' };
  }
  if (counters.oldestWaitingAgeMs >= AGE_CRIT_MS) {
    return {
      level: 'critical',
      message: `oldest waiting job is ${Math.round(counters.oldestWaitingAgeMs / 1000)}s old — dispatch is stalled`,
    };
  }
  if (counters.oldestWaitingAgeMs >= AGE_WARN_MS) {
    return {
      level: 'warn',
      message: `oldest waiting job is ${Math.round(counters.oldestWaitingAgeMs / 1000)}s old`,
    };
  }
  if (counters.failed > 0) {
    return { level: 'warn', message: `${counters.failed} failed job(s) retained` };
  }
  return { level: 'ok', message: 'queue is draining' };
}

function report() {
  const counters = sample();
  const result = verdict(counters);
  const ageSeconds = (counters.oldestWaitingAgeMs / 1000).toFixed(1);
  console.log(
    [
      `waiting=${counters.waiting}`,
      `active=${counters.active}`,
      `delayed=${counters.delayed}`,
      `failed=${counters.failed}`,
      `completed=${counters.completed}`,
      `oldestWaiting=${ageSeconds}s`,
      `keys=${counters.keysScanned}`,
    ].join(' '),
  );
  console.log(
    `${result.level === 'ok' ? '✔' : result.level === 'warn' ? '!' : '✖'} ${result.message}`,
  );
  return result.level === 'ok' || result.level === 'warn';
}

if (process.argv.includes('--watch')) {
  let healthy = true;
  for (;;) {
    healthy = report() && healthy;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
} else {
  process.exit(report() ? 0 : 1);
}
