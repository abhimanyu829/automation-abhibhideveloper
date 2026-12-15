/**
 * Phase 3 execution-tier helpers.
 *
 * Everything here is built on the pinned release's own API and on `docker`
 * inspection of the running stack — no mocks, no direct writes to Activepieces
 * tables or queue keys. Where a helper reads a queue counter it does so with
 * read-only Redis commands, because mutating the queue would be
 * indistinguishable from faking execution.
 */

import { execFileSync } from 'node:child_process';

import { api, compose, envValue, operatorToken, validationProjectId } from './deployment';

const COMPOSE = ['-f', 'infra/activepieces/compose.yaml'];

// ── Flows with real triggers ────────────────────────────────────────────────

export interface TriggeredFlow {
  readonly flowId: string;
  readonly versionId: string;
  readonly webhookPath?: string;
}

interface FlowDetail {
  id?: string;
  version?: { id?: string; trigger?: { settings?: { input?: Record<string, unknown> } } };
}

async function createFlow(displayName: string): Promise<string> {
  const token = await operatorToken();
  const projectId = await validationProjectId();
  const response = await api('POST', '/flows', { token, body: { displayName, projectId } });
  if (response.status !== 201) {
    throw new Error(
      `POST /flows failed with HTTP ${response.status}: ${response.text.slice(0, 200)}`,
    );
  }
  return (response.body as { id: string }).id;
}

async function addCodeAction(
  flowId: string,
  code: string,
  input: Record<string, unknown> = {},
): Promise<void> {
  const token = await operatorToken();
  const response = await api('POST', `/flows/${flowId}`, {
    token,
    body: {
      type: 'ADD_ACTION',
      request: {
        parentStep: 'trigger',
        stepLocationRelativeToParent: 'AFTER',
        action: {
          name: 'step_1',
          valid: true,
          displayName: 'Code',
          type: 'CODE',
          settings: { sourceCode: { packageJson: '{}', code }, input },
        },
      },
    },
  });
  if (response.status !== 200) {
    throw new Error(
      `ADD_ACTION failed with HTTP ${response.status}: ${response.text.slice(0, 200)}`,
    );
  }
}

async function updateTrigger(
  flowId: string,
  trigger: {
    pieceName: string;
    pieceVersion: string;
    triggerName: string;
    input: Record<string, unknown>;
    type: 'WEBHOOK' | 'POLLING';
  },
): Promise<void> {
  const token = await operatorToken();
  const response = await api('POST', `/flows/${flowId}`, {
    token,
    body: {
      type: 'UPDATE_TRIGGER',
      request: {
        name: 'trigger',
        valid: true,
        displayName: 'Trigger',
        type: 'PIECE_TRIGGER',
        settings: {
          pieceName: trigger.pieceName,
          pieceVersion: trigger.pieceVersion,
          triggerName: trigger.triggerName,
          input: trigger.input,
          propertySettings: {},
        },
      },
    },
  });
  if (response.status !== 200) {
    throw new Error(
      `UPDATE_TRIGGER failed with HTTP ${response.status}: ${response.text.slice(0, 300)}`,
    );
  }
}

/**
 * Publish a flow the way 0.95.0 requires: lock, then lock-and-publish. There is
 * no `/v1/flows/{id}/publish` route in this release.
 */
export async function publishFlow(flowId: string): Promise<void> {
  const token = await operatorToken();
  for (const type of ['LOCK_FLOW', 'LOCK_AND_PUBLISH']) {
    // Both operations validate a `request` object even though LOCK_FLOW carries
    // no fields; sending `{}` is what the release accepts.
    const response = await api('POST', `/flows/${flowId}`, { token, body: { type, request: {} } });
    if (response.status !== 200) {
      throw new Error(
        `${type} failed with HTTP ${response.status}: ${response.text.slice(0, 300)}`,
      );
    }
  }
}

export async function flowDetail(flowId: string): Promise<FlowDetail> {
  const token = await operatorToken();
  const response = await api('GET', `/flows/${flowId}`, { token });
  if (response.status !== 200) throw new Error(`GET /flows/${flowId} -> HTTP ${response.status}`);
  return response.body as FlowDetail;
}

/**
 * A published flow whose trigger is the built-in webhook piece.
 *
 * `authType` is the piece's own authentication control (`none`, `basic`,
 * `header`, `hmac`) — proving webhook authenticity is a supported feature of the
 * pinned release rather than something we bolt on.
 */
export async function createWebhookFlow(
  displayName: string,
  options: {
    authType?: 'none' | 'basic' | 'header' | 'hmac';
    code?: string;
    /** Step input mapping; defaults to passing the webhook body through. */
    input?: Record<string, unknown>;
  } = {},
): Promise<TriggeredFlow> {
  const flowId = await createFlow(displayName);
  await addCodeAction(
    flowId,
    options.code ??
      'export const code = async (inputs) => ({ ok: true, body: inputs.body, method: inputs.method });',
    // The webhook trigger's output is nested under `output` (measured):
    // {{trigger}} -> { output: { method, headers, body, queryParams, rawBody } }
    options.input ?? {
      body: '{{trigger.output.body}}',
      method: '{{trigger.output.method}}',
    },
  );
  await updateTrigger(flowId, {
    pieceName: '@activepieces/piece-webhook',
    pieceVersion: '0.2.1',
    triggerName: 'catch_webhook',
    type: 'WEBHOOK',
    input: { authType: options.authType ?? 'none' },
  });
  await publishFlow(flowId);
  const detail = await flowDetail(flowId);
  return {
    flowId,
    versionId: detail.version?.id ?? '',
    webhookPath: `/api/v1/webhooks/${flowId}`,
  };
}

/**
 * A published flow on the built-in schedule piece. `every_x_minutes` is a
 * POLLING trigger: the app's poller dispatches it, so the smallest meaningful
 * interval for a test is one minute.
 */
export async function createScheduleFlow(
  displayName: string,
  options: { minutes?: number; code?: string } = {},
): Promise<TriggeredFlow> {
  const flowId = await createFlow(displayName);
  await addCodeAction(
    flowId,
    options.code ??
      'export const code = async (inputs) => ({ ok: true, firedAt: new Date().toISOString(), trigger: inputs });',
  );
  await updateTrigger(flowId, {
    pieceName: '@activepieces/piece-schedule',
    pieceVersion: '0.1.28',
    triggerName: 'every_x_minutes',
    type: 'POLLING',
    input: { minutes: String(options.minutes ?? 1) },
  });
  await publishFlow(flowId);
  const detail = await flowDetail(flowId);
  return { flowId, versionId: detail.version?.id ?? '' };
}

/** Change a published flow's status (ENABLED / DISABLED). */
export async function setFlowStatus(
  flowId: string,
  status: 'ENABLED' | 'DISABLED',
): Promise<number> {
  const token = await operatorToken();
  const response = await api('POST', `/flows/${flowId}`, {
    token,
    body: { type: 'CHANGE_STATUS', request: { status } },
  });
  return response.status;
}

// ── Runs ────────────────────────────────────────────────────────────────────

export interface FlowRun {
  readonly id: string;
  readonly status?: string;
  readonly environment?: string;
  readonly startTime?: string;
  readonly finishTime?: string;
  readonly flowId?: string;
  readonly steps?: Record<string, { status?: string; output?: unknown } | undefined>;
}

interface RunList {
  data?: FlowRun[];
}

/** Runs of one flow, newest first, as the API reports them. */
export async function listRuns(flowId: string): Promise<FlowRun[]> {
  const token = await operatorToken();
  const projectId = await validationProjectId();
  const response = await api(
    'GET',
    `/flow-runs?projectId=${projectId}&flowId=${flowId}&limit=20&includeArchived=true`,
    { token },
  );
  if (response.status !== 200) throw new Error(`GET /flow-runs -> HTTP ${response.status}`);
  return (response.body as RunList).data ?? [];
}

/**
 * Wait for a run of `flowId` that started after `sinceMs` and has settled.
 *
 * Polling the run list (rather than a single run id) is the only way to observe
 * a trigger-initiated run: nothing in the trigger path returns the run id, which
 * is exactly why "the webhook returned 200" is not evidence of execution.
 */
export async function waitForTriggeredRun(
  flowId: string,
  options: { sinceMs: number; timeoutMs?: number; minRuns?: number } = { sinceMs: 0 },
): Promise<FlowRun[]> {
  const deadline = Date.now() + (options.timeoutMs ?? 180_000);
  const wanted = options.minRuns ?? 1;
  let last: FlowRun[] = [];
  let lastError: string | undefined;
  let polled = false;

  while (Date.now() < deadline) {
    try {
      last = (await listRuns(flowId)).filter((run) => {
        const started = run.startTime === undefined ? 0 : Date.parse(run.startTime);
        return Number.isNaN(started) || started >= options.sinceMs - 5_000;
      });
      polled = true;
      lastError = undefined;
      const settled = last.filter(
        (run) => run.status !== undefined && !['QUEUED', 'RUNNING'].includes(run.status),
      );
      if (settled.length >= wanted) return last;
    } catch (error) {
      // The app may be restarting (P3-093 restarts it deliberately). A transient
      // failure is not an answer — keep polling until the deadline. Surfacing it
      // immediately would turn "the app was busy for two seconds" into a red test.
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  // Never reaching the API at all is a real failure and must not look like an
  // empty result set.
  if (!polled && lastError !== undefined) {
    throw new Error(`could not reach the API while waiting for a run: ${lastError}`);
  }
  return last;
}

export async function getRun(runId: string): Promise<FlowRun> {
  const token = await operatorToken();
  const response = await api('GET', `/flow-runs/${runId}`, { token });
  if (response.status !== 200)
    throw new Error(`GET /flow-runs/${runId} -> HTTP ${response.status}`);
  return response.body as FlowRun;
}

// ── Workers ─────────────────────────────────────────────────────────────────

export interface WorkerMachine {
  readonly id?: string;
  readonly workerId?: string;
  readonly created?: string;
  readonly updated?: string;
  readonly information?: {
    workerProps?: { WORKER_CONCURRENCY?: string; [key: string]: unknown };
    metrics?: {
      cpuUsagePercentage?: number;
      cpuCores?: number;
      totalAvailableMemoryInBytes?: number;
    };
    [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

/** The app's own view of connected workers — the source of truth for readiness. */
export async function workerRoster(): Promise<WorkerMachine[]> {
  const token = await operatorToken();
  const response = await api('GET', '/worker-machines?limit=100', { token });
  if (response.status !== 200) {
    throw new Error(
      `GET /worker-machines -> HTTP ${response.status}: ${response.text.slice(0, 200)}`,
    );
  }
  const body = response.body as { data?: WorkerMachine[] } | WorkerMachine[];
  return Array.isArray(body) ? body : (body.data ?? []);
}

/** Total execution slots the platform reports, summed over connected workers. */
export async function totalSlots(): Promise<number> {
  const roster = await workerRoster();
  return roster.reduce((sum, worker) => {
    const raw = worker.information?.workerProps?.WORKER_CONCURRENCY ?? '0';
    const parsed = Number(raw);
    return sum + (Number.isFinite(parsed) ? parsed : 0);
  }, 0);
}

/** Worker container names as Compose created them (`<project>-worker-N`). */
export function workerContainers(): string[] {
  const output = execFileSync(
    'docker',
    ['ps', '-a', '--filter', 'name=activepieces-worker', '--format', '{{.Names}}'],
    { encoding: 'utf8' },
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .sort();
}

export interface WorkerEnvAudit {
  readonly name: string;
  readonly keys: string[];
  readonly forbidden: string[];
}

/**
 * Read a worker container's environment *names* only. Values are never read into
 * the process, so an audit failure cannot leak a credential into a test report.
 */
export function workerEnvAudit(container: string): WorkerEnvAudit {
  const raw = execFileSync('docker', ['inspect', container, '--format', '{{json .Config.Env}}'], {
    encoding: 'utf8',
  });
  const keys = (JSON.parse(raw) as string[]).map((entry) => entry.slice(0, entry.indexOf('=')));
  const forbidden = keys.filter((key) => WORKER_FORBIDDEN_CREDENTIALS.includes(key));
  return { name: container, keys, forbidden };
}

/**
 * Every credential the pinned worker process does not read. Established from
 * packages/server/worker in the 0.95.0 image: no PostgreSQL, Redis, S3, JWT or
 * encryption-key reference exists there (docs/phase-3/pre-implementation-audit.md §5).
 */
export const WORKER_FORBIDDEN_CREDENTIALS = [
  'AP_ENCRYPTION_KEY',
  'AP_JWT_SECRET',
  'AP_POSTGRES_USERNAME',
  'AP_POSTGRES_PASSWORD',
  'AP_POSTGRES_SUPERUSER_PASSWORD',
  'AP_REDIS_USER',
  'AP_REDIS_PASSWORD',
  'AP_S3_ACCESS_KEY_ID',
  'AP_S3_SECRET_ACCESS_KEY',
];

// ── Queue (read-only) ───────────────────────────────────────────────────────

export interface QueueCounters {
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
  readonly completed: number;
  readonly oldestWaitingAgeMs: number;
  readonly keysScanned: number;
}

function redisCli(args: string[]): string {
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
    { encoding: 'utf8' },
  );
}

/**
 * Read BullMQ queue counters straight from Redis using read-only commands.
 *
 * `SCAN` + `TYPE`/`LLEN`/`ZCARD`/`ZRANGE WITHSCORES` never mutate a key, so this
 * cannot influence the system it is measuring (P3-067). It deliberately does not
 * name individual job ids or payloads (P3-070).
 */
export function queueCounters(): QueueCounters {
  const counters = {
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
    completed: 0,
    oldestWaitingAgeMs: 0,
    keysScanned: 0,
  };

  const keys = redisCli(['--scan', '--pattern', 'bull:*'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

  let oldestScore = 0;
  for (const key of keys) {
    counters.keysScanned += 1;
    if (key.endsWith(':wait') || key.endsWith(':paused')) {
      counters.waiting += Number(redisCli(['llen', key]).trim() || '0');
      for (const entry of redisCli(['lrange', key, '0', '-1']).split(/\r?\n/)) {
        const jobId = entry.trim();
        if (jobId === '') continue;
        const timestamp = Number(
          redisCli(['hget', `bull:${key.split(':')[1]}:${jobId}`, 'timestamp']).trim(),
        );
        if (Number.isFinite(timestamp) && timestamp > 0) {
          const age = Date.now() - timestamp;
          if (age > counters.oldestWaitingAgeMs) counters.oldestWaitingAgeMs = age;
          if (oldestScore === 0 || timestamp < oldestScore) oldestScore = timestamp;
        }
      }
    } else if (key.endsWith(':active')) {
      counters.active += Number(redisCli(['llen', key]).trim() || '0');
    } else if (key.endsWith(':delayed') || key.endsWith(':prioritized')) {
      counters.delayed += Number(redisCli(['zcard', key]).trim() || '0');
    } else if (key.endsWith(':failed')) {
      counters.failed += Number(redisCli(['zcard', key]).trim() || '0');
    } else if (key.endsWith(':completed')) {
      counters.completed += Number(redisCli(['zcard', key]).trim() || '0');
    }
  }
  return counters;
}

/** Container logs for one service, for asserting worker/queue behaviour. */
export function composeLogs(service: string, tail = 200): string {
  return compose([...COMPOSE, 'logs', '--no-color', '--tail', String(tail), service]).stdout;
}
