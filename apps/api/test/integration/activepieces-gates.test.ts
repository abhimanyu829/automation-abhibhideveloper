import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Release gate integrity for Activepieces (release-integration-go-no-go, task 2.2, Req 3).
 *
 * Audit of existing coverage (activepieces-workspace.test.ts, template-marketplace.test.ts,
 * activepieces-adapter.test.ts) already asserts the refusal codes for embed-session, activate,
 * connections, flow listing and the template preflight. This file adds only what they do not:
 * with the Activepieces base URL pointing at a counting stand-in server and no licence / no
 * ingress, every gated route over real HTTP (a) refuses with the explicit code, (b) leaves the
 * SaaS binding / external-identity / signing-key tables unchanged, and (c) sends zero requests
 * to the stand-in.
 */

const API = API_V1_PREFIX;

let harness: AuthHarness;
let standIn: Server;
let standInRequests = 0;
let admin: Pool | undefined;
const jar = new Map<string, string>();
let tenantId = '';
let workspaceId = '';
let userId = '';

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function send(method: 'get' | 'post', path: string, payload?: unknown): Promise<Reply> {
  let pending = harness.http()[method](`${API}${path}`).set('origin', harness.origin);
  if (jar.size > 0) {
    pending = pending.set('cookie', [...jar].map(([n, v]) => `${n}=${v}`).join('; '));
  }
  const csrf = jar.get(harness.config.auth.csrfCookieName) ?? '';
  if (csrf !== '') {
    pending = pending.set('x-csrf-token', csrf);
  }
  if (payload !== undefined) {
    pending = pending.send(payload as object);
  }
  const response = await pending;
  for (const cookie of response.headers['set-cookie'] ?? []) {
    const [pair] = String(cookie).split(';');
    const index = pair?.indexOf('=') ?? -1;
    if (pair !== undefined && index > 0) {
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }
  return { status: response.status, body: (response.body ?? {}) as Record<string, unknown> };
}

function errorCode(reply: Reply): string {
  const error = reply.body['error'];
  return typeof error === 'object' && error !== null
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

function ok(reply: Reply, status: number, label: string): Reply {
  expect(reply.status, `${label}: ${JSON.stringify(reply.body)}`).toBe(status);
  return reply;
}

const TABLES = [
  'automation_environment_bindings',
  'automation_external_identities',
  'automation_signing_keys',
] as const;

/** Row counts as the application sees them (tenant scope) and as the table owner sees them. */
async function counts(): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const table of TABLES) {
    const scoped = await harness.sql<{ n: string }>(
      `select count(*)::text as n from ${table}`,
      [],
      { userId, tenantId },
    );
    result[`${table}:scoped`] = Number(scoped[0]?.n ?? '0');
    if (admin !== undefined) {
      const all = await admin.query<{ n: string }>(`select count(*)::text as n from ${table}`);
      result[`${table}:all`] = Number(all.rows[0]?.n ?? '0');
    }
  }
  return result;
}

describe('Activepieces gate integrity (licence unconfirmed, ingress not ready)', () => {
  beforeAll(async () => {
    standIn = createServer((_request, response) => {
      standInRequests += 1;
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
    const { port } = standIn.address() as AddressInfo;

    harness = await createAuthHarness({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ACTIVEPIECES_BASE_URL: `http://127.0.0.1:${port}`,
    });
    const migrationUrl = process.env['MIGRATION_DATABASE_URL'];
    if (migrationUrl !== undefined && migrationUrl !== '') {
      admin = new Pool({ connectionString: migrationUrl, max: 1 });
    }

    const email = harness.email('gates');
    ok(await send('post', '/auth/register', { email, password: TEST_PASSWORD }), 202, 'register');
    ok(
      await send('post', '/auth/email/verification/confirm', {
        token: harness.capturedToken(email),
      }),
      200,
      'verify',
    );
    ok(await send('post', '/auth/login', { email, password: TEST_PASSWORD }), 200, 'login');
    const me = ok(await send('get', '/auth/me'), 200, 'me');
    userId = String((me.body['user'] as Record<string, unknown>)['id']);
    const tenant = ok(await send('post', '/tenants', { name: 'Gates tenant' }), 201, 'tenant');
    tenantId = String(tenant.body['id']);
    const workspace = ok(
      await send('post', `/tenants/${tenantId}/workspaces`, { name: 'gates workspace' }),
      201,
      'workspace',
    );
    workspaceId = String((workspace.body['workspace'] as Record<string, unknown>)['id']);
  }, 180_000);

  afterAll(async () => {
    await admin?.end();
    await harness?.close();
    await new Promise<void>((resolve) => standIn?.close(() => resolve()));
  });

  it('refuses every gated route with its explicit code, writes no rows, and contacts no Activepieces', async () => {
    const base = `/tenants/${tenantId}/workspaces/${workspaceId}/activepieces`;
    const rowsBefore = await counts();
    const requestsBefore = standInRequests;

    const observed: Record<string, string> = {};

    const capabilities = ok(await send('get', `${base}/capabilities`), 200, 'capabilities');
    expect(capabilities.body['licenceConfirmed']).toBe(false);
    expect(capabilities.body['phase3IngressReady']).toBe(false);
    const entries = capabilities.body['capabilities'] as Array<{ id: string; state: string }>;
    const state = (id: string): string | undefined => entries.find((e) => e.id === id)?.state;
    expect(state('embed_session')).toBe('LICENSE_GATED');
    expect(state('connections')).toBe('LICENSE_GATED');
    expect(state('run_history')).toBe('LICENSE_GATED');
    expect(state('activation')).toBe('INFRA_BLOCKED');
    expect(state('webhook_triggers')).toBe('INFRA_BLOCKED');
    expect(state('production_execution')).toBe('INFRA_BLOCKED');
    expect(state('scheduled_triggers')).not.toBe('AVAILABLE');
    expect(state('flows_list')).toBe('LICENSE_GATED');

    const embed = await send('post', `${base}/embed-session`);
    ok(embed, 403, 'embed-session');
    observed['POST embed-session'] = `${embed.status} ${errorCode(embed)}`;
    expect(errorCode(embed)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');

    const activate = await send('post', `${base}/flows/abcdefgh12345678/activate`);
    ok(activate, 409, 'activate');
    observed['POST flows/:id/activate'] = `${activate.status} ${errorCode(activate)}`;
    expect(errorCode(activate)).toBe('PHASE3_INGRESS_NOT_READY');

    const runs = await send('get', `${base}/runs`);
    ok(runs, 403, 'runs');
    observed['GET runs'] = `${runs.status} ${errorCode(runs)}`;
    expect(errorCode(runs)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');

    const connections = await send('get', `${base}/connections`);
    ok(connections, 403, 'connections');
    observed['GET connections'] = `${connections.status} ${errorCode(connections)}`;
    expect(errorCode(connections)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');

    const preflight = ok(await send('get', '/templates/deployment-preflight'), 200, 'preflight');
    expect(preflight.body['ready']).toBe(false);
    expect(preflight.body['code']).toBe('TEMPLATE_DEPLOYMENT_UNAVAILABLE');
    expect(preflight.body['blockedCapabilities'] as string[]).toEqual(
      expect.arrayContaining(['PROJECT_PROVISIONING', 'WORKFLOW_IMPORT', 'ACTIVATION_INGRESS']),
    );

    expect(await counts()).toEqual(rowsBefore);
    expect(standInRequests).toBe(requestsBefore);
    // Printed so the release report can quote the codes actually observed.
    console.info(
      'observed refusals',
      JSON.stringify(observed),
      'preflight',
      preflight.body['code'],
    );
  });
});
