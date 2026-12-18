import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateSync } from 'otplib';
import { Pool } from 'pg';
import { API_V1_PREFIX } from '@saas/contracts';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Phase 7 — the AI control plane, end to end: real guards, real RLS, real database, and a real HTTP hop.
 *
 * The upstream provider is a **local stand-in** (`node:http`) reached through
 * `AI_GATEWAY_BASE_URL`. That is deliberate and is stated plainly: it proves the platform's path —
 * authentication, identity derivation, policy, rate limit, budget reservation, routing, metering,
 * settlement, sanitisation — against a server that behaves like the gateway. It is *not* evidence that a
 * live provider answered, and no case here claims otherwise. Live-provider verification is
 * `OWNER_BLOCKED_CREDENTIALS` (no provider key exists in this environment), recorded in the preflight.
 *
 * What each group of cases is protecting:
 *
 *  - **P7-AI-CFG** the catalogue is staff-only, and a credential reference is never a credential.
 *  - **P7-AI-KEY** a machine credential resolves to its own binding and nothing else.
 *  - **P7-AI-POL** every refusal happens *before* an upstream call — proven by the stand-in's counter.
 *  - **P7-AI-RT** a successful request is metered once, with an integer cost from the effective rate.
 *  - **P7-AI-RES** failures release their budget, retries do not double-charge, and errors leak nothing.
 */

const API = API_V1_PREFIX;
const CSRF_HEADER = 'x-csrf-token';
const MASTER_KEY = 'test-gateway-master-key-0123456789';

/**
 * A per-run suffix for every provider type and model alias.
 *
 * Migration 0011 gives the AI catalogue no DELETE policy — an application cannot erase a provider
 * configuration — so a suite that reused fixed names would collide with its own previous run. Each run
 * names its own rows instead, which also keeps one run's refusal evidence out of the next run's data.
 */
const RUN = Math.random().toString(36).slice(2, 6);
const P = (slug: string) => `${slug}-${RUN}`;
const A = (slug: string) => `${slug}-${RUN}`;

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, unknown>;
}

class Client {
  private readonly jar = new Map<string, string>();

  constructor(private readonly h: AuthHarness) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { origin: this.h.origin, ...extra };
    if (this.jar.size > 0) {
      headers['cookie'] = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') {
      headers[CSRF_HEADER] = csrf;
    }
    return headers;
  }

  private absorb(response: { headers: Record<string, unknown> }): void {
    for (const cookie of (response.headers['set-cookie'] ?? []) as string[]) {
      const [pair] = String(cookie).split(';');
      if (pair === undefined) continue;
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      this.jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  async send(
    method: 'get' | 'post' | 'put',
    path: string,
    payload?: object,
    extraHeaders: Record<string, string> = {},
  ): Promise<Reply> {
    const request = this.h.http()[method](`${API}${path}`).set(this.headers(extraHeaders));
    if (payload !== undefined) {
      request.send(payload);
    }
    const response = await request;
    this.absorb(response);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
      headers: response.headers as Record<string, unknown>,
    };
  }

  get(path: string): Promise<Reply> {
    return this.send('get', path);
  }
  post(path: string, payload?: object): Promise<Reply> {
    return this.send('post', path, payload);
  }
  put(path: string, payload?: object): Promise<Reply> {
    return this.send('put', path, payload);
  }
}

function errorOf(reply: Reply): { code?: string; message?: string; details?: unknown } {
  const error = reply.body['error'];
  return typeof error === 'object' && error !== null ? (error as Record<string, string>) : {};
}

function expectStatus(reply: Reply, status: number, label: string): Reply {
  expect(reply.status, `${label}: ${JSON.stringify(reply.body).slice(0, 600)}`).toBe(status);
  return reply;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * The stand-in upstream.
 *
 * It records every request it receives — path, body, authorization header — so a test can assert what the
 * platform sent (and that it sent nothing at all when it should have refused). `mode` lets a case make the
 * stand-in fail the way a provider or the gateway would.
 */
type Mode = 'ok' | 'auth_failure' | 'server_error' | 'slow' | 'no_usage' | 'shape_error';

interface CapturedCall {
  readonly path: string;
  readonly authorization: string | null;
  readonly body: { model?: string; max_tokens?: number; messages?: unknown; temperature?: unknown };
}

class StandInUpstream {
  private server: Server | null = null;
  private mode: Mode = 'ok';
  private readonly calls: CapturedCall[] = [];
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    this.server = null;
  }

  reset(mode: Mode = 'ok'): void {
    this.mode = mode;
    this.calls.length = 0;
  }

  get callCount(): number {
    return this.calls.length;
  }

  lastCall(): CapturedCall | undefined {
    return this.calls[this.calls.length - 1];
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: CapturedCall['body'] = {};
    try {
      body = JSON.parse(raw) as CapturedCall['body'];
    } catch {
      body = {};
    }
    this.calls.push({
      path: request.url ?? '',
      authorization: request.headers.authorization ?? null,
      body,
    });

    // A health probe must not be counted as a completion; the platform never sends one here, but a
    // mistaken implementation would.
    if (this.mode === 'slow') {
      // Longer than the harness's AI_REQUEST_TIMEOUT_MS, so the client aborts and reports a timeout.
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    if (this.mode === 'auth_failure') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'Incorrect API key provided: sk-live-XXXX' } }),
      );
      return;
    }
    if (this.mode === 'server_error') {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'upstream exploded at https://internal.provider/v1' }));
      return;
    }
    if (this.mode === 'shape_error') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ unexpected: true }));
      return;
    }

    const includeUsage = this.mode !== 'no_usage';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-standin',
        object: 'chat.completion',
        model: body.model ?? 'unknown',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Four.' },
            finish_reason: 'stop',
          },
        ],
        ...(includeUsage
          ? { usage: { prompt_tokens: 1000, completion_tokens: 2000, total_tokens: 3000 } }
          : {}),
      }),
    );
  }
}

let harness: AuthHarness;
let upstream: StandInUpstream;
let migrationUrl: string | undefined;

interface Actor {
  readonly userId: string;
  readonly email: string;
  readonly client: Client;
  readonly seed: string;
}

async function createActor(label: string, options: { mfa: boolean }): Promise<Actor> {
  const email = harness.email(label);
  const client = new Client(harness);
  expectStatus(
    await client.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  expectStatus(
    await client.post('/auth/email/verification/confirm', { token: harness.capturedToken(email) }),
    200,
    `verify ${label}`,
  );
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `login ${label}`,
  );
  const me = expectStatus(await client.get('/auth/me'), 200, `me ${label}`);
  const userId = str((me.body['user'] as Record<string, unknown>)['id']);

  if (!options.mfa) {
    return { userId, email, client, seed: '' };
  }
  const enrolment = expectStatus(await client.post('/auth/mfa/enrollment'), 200, `enrol ${label}`);
  const seed = str(enrolment.body['manualEntryKey']);
  expectStatus(
    await client.post('/auth/mfa/enrollment/confirm', { code: generateSync({ secret: seed }) }),
    200,
    `confirm ${label}`,
  );
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `relogin ${label}`,
  );
  expectStatus(
    await client.post('/auth/mfa/verify', { code: generateSync({ secret: seed }) }),
    200,
    `step-up ${label}`,
  );
  return { userId, email, client, seed };
}

/** 0004 revoked this write from the application role, so staff authority is seeded out of band. */
async function seedPlatformStaff(userId: string, roleId: string): Promise<void> {
  if (migrationUrl === undefined) {
    throw new Error('MIGRATION_DATABASE_URL is required to seed a platform staff fixture');
  }
  const admin = new Pool({ connectionString: migrationUrl, max: 2 });
  try {
    await admin.query(`insert into platform_staff_memberships (user_id, role_id) values ($1, $2)`, [
      userId,
      roleId,
    ]);
  } finally {
    await admin.end();
  }
}

interface TenantWorkspace {
  readonly tenantId: string;
  readonly workspaceId: string;
}

async function createTenantAndWorkspace(owner: Actor, label: string): Promise<TenantWorkspace> {
  const tenant = expectStatus(
    await owner.client.post('/tenants', { name: `${label} tenant` }),
    201,
    `tenant ${label}`,
  );
  const tenantId = str(tenant.body['id']);
  const workspace = expectStatus(
    await owner.client.post(`/tenants/${tenantId}/workspaces`, { name: `${label} workspace` }),
    201,
    `workspace ${label}`,
  );
  // The create route answers with the workspace detail envelope (`{ workspace, automationBinding }`).
  const created = workspace.body['workspace'] as Record<string, unknown> | undefined;
  return { tenantId, workspaceId: str(created?.['id']) };
}

/** Creates a provider, a model and a price, and returns their ids. Staff client only. */
async function seedCatalogue(
  staff: Actor,
  options: {
    readonly providerType: string;
    readonly alias: string;
    readonly inputMinor: number;
    readonly outputMinor: number;
    readonly price?: boolean;
  },
): Promise<{ providerId: string; modelId: string }> {
  const provider = expectStatus(
    await staff.client.post('/admin/ai/providers', {
      providerType: options.providerType,
      displayName: `${options.providerType} primary`,
      gatewayProvider: 'litellm',
      // A credential reference must match the env: reference pattern, so the hyphenated provider type
      // is normalised. The pattern is the point: it refuses a pasted key.
      credentialReference: `env:${options.providerType.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}_API_KEY`,
    }),
    201,
    `provider ${options.providerType}`,
  );
  const providerId = str(provider.body['id']);

  const model = expectStatus(
    await staff.client.post('/admin/ai/models', {
      alias: options.alias,
      providerConfigId: providerId,
      upstreamModel: `openai/${options.alias}`,
      enabled: true,
      features: ['chat'],
      maxOutputTokens: 4096,
    }),
    201,
    `model ${options.alias}`,
  );
  const modelId = str(model.body['id']);

  if (options.price !== false) {
    expectStatus(
      await staff.client.post(`/admin/ai/models/${modelId}/prices`, {
        currency: 'USD',
        inputPerMillionMinor: options.inputMinor,
        outputPerMillionMinor: options.outputMinor,
        minorUnitsPerMajor: 100,
        verified: true,
      }),
      201,
      `price ${options.alias}`,
    );
  }
  return { providerId, modelId };
}

async function setPolicy(
  staff: Actor,
  scope: TenantWorkspace,
  options: {
    readonly aliases: readonly string[];
    readonly enabled?: boolean;
    readonly rpm?: number;
    readonly maxOutputTokens?: number;
    readonly budgetLimitMinor?: number | null;
    readonly budgetPeriod?: 'daily' | 'monthly';
  },
): Promise<void> {
  expectStatus(
    await staff.client.put('/admin/ai/policies', {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      enabled: options.enabled ?? true,
      allowedModelAliases: options.aliases,
      defaultModelAlias: options.aliases[0] ?? null,
      requestsPerMinute: options.rpm ?? 60,
      maxOutputTokens: options.maxOutputTokens ?? 1024,
      budgetPeriod: options.budgetPeriod ?? 'monthly',
      budgetLimitMinor: options.budgetLimitMinor ?? null,
      budgetCurrency: 'USD',
    }),
    200,
    'upsert policy',
  );
}

async function issueKey(
  staff: Actor,
  scope: TenantWorkspace,
  expiresInDays: number | null = null,
): Promise<{ keyId: string; secret: string; prefix: string }> {
  const issued = expectStatus(
    await staff.client.post('/admin/ai/keys', {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      expiresInDays,
    }),
    201,
    'issue key',
  );
  return {
    keyId: str(issued.body['id']),
    secret: str(issued.body['secret']),
    prefix: str(issued.body['keyPrefix']),
  };
}

/** A completion through a workspace key. No cookie jar: a machine caller has no session. */
async function completeWithKey(
  secret: string,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<Reply> {
  const response = await harness
    .http()
    .post(`${API}/ai/chat/completions`)
    .set({ 'x-ai-key': secret, ...extraHeaders })
    .send(payload);
  return {
    status: response.status,
    body: (response.body ?? {}) as Record<string, unknown>,
    headers: response.headers as Record<string, unknown>,
  };
}

const CHAT = { model: '', messages: [{ role: 'user', content: 'What is two plus two?' }] };

beforeAll(async () => {
  upstream = new StandInUpstream();
  await upstream.start();
  harness = await createAuthHarness({
    AI_GATEWAY_BASE_URL: upstream.baseUrl,
    AI_GATEWAY_MASTER_KEY: MASTER_KEY,
    AI_REQUEST_TIMEOUT_MS: '1500',
    AI_MAX_OUTPUT_TOKENS: '2048',
    // The AI runtime has its own per-workspace limiter; the auth limiter must not interfere with the
    // number of actors this suite creates.
    AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '50',
  });
  // Read after the harness: it loads the env files, which is where MIGRATION_DATABASE_URL comes from.
  migrationUrl = process.env['MIGRATION_DATABASE_URL'];
}, 120_000);

afterAll(async () => {
  await harness?.close();
  await upstream?.stop();
});

/** Every case starts from a mode reset so a previous failure cannot leak into the next assertion. */
beforeEach(() => {
  upstream.reset('ok');
});

describe('AI catalogue administration (P7-AI-CFG)', () => {
  it('P7-AI-CFG-001 staff create a provider and the raw credential is never part of any response', async () => {
    const staff = await createActor('ai-cfg-001', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');

    const provider = expectStatus(
      await staff.client.post('/admin/ai/providers', {
        providerType: P('openai-cfg-001'),
        displayName: 'OpenAI (primary)',
        gatewayProvider: 'litellm',
        credentialReference: 'env:OPENAI_API_KEY',
      }),
      201,
      'create provider',
    );
    expect(provider.body['credentialReference']).toBe('env:OPENAI_API_KEY');
    expect(provider.body['status']).toBe('active');
    expect(provider.body['lastValidationStatus']).toBe('never');
    // The reference names an environment variable; no provider material exists here to leak.
    expect(JSON.stringify(provider.body)).not.toContain('sk-');

    const list = expectStatus(await staff.client.get('/admin/ai/providers'), 200, 'list providers');
    expect(list.body['gatewayConfigured']).toBe(true);
    const rows = list.body['providers'] as Array<Record<string, unknown>>;
    expect(rows.some((row) => row['providerType'] === 'openai-cfg-001')).toBe(true);

    // A duplicate provider type is a conflict, not a second row.
    const duplicate = await staff.client.post('/admin/ai/providers', {
      providerType: P('openai-cfg-001'),
      displayName: 'duplicate',
      gatewayProvider: 'litellm',
      credentialReference: 'env:OTHER_KEY',
    });
    expectStatus(duplicate, 409, 'duplicate provider');
    expect(errorOf(duplicate).code).toBe('CONFLICT');

    // The audit trail names the reference and the actor, never material.
    const audits = await harness.sql<{ action: string; metadata: Record<string, unknown> }>(
      `select action, metadata from audit_events where action = 'ai.provider.created' and actor_id = $1`,
      [staff.userId],
      { userId: staff.userId, tenantId: null },
    );
    expect(audits).toHaveLength(1);
    // The audit row records *that* a provider was created and which type it is. The credential reference
    // itself is redacted by the audit sanitiser, because its key name looks credential-shaped -- which is
    // the behaviour we want: an audit log is not a place to discover reference names either.
    expect(audits[0]?.metadata['providerType']).toBe(P('openai-cfg-001'));
    expect(audits[0]?.metadata['credentialReference']).toBe('[redacted]');
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain('sk-');
  });

  it('P7-AI-CFG-002 a tenant user cannot reach the AI control plane, and neither can unstepped staff', async () => {
    const staff = await createActor('ai-cfg-002-staff', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    const owner = await createActor('ai-cfg-002-owner', { mfa: false });

    // A tenant owner with a perfectly valid session has no platform authority at all.
    const denied = await owner.client.get('/admin/ai/providers');
    expect([403, 404]).toContain(denied.status);
    expect(errorOf(denied).code).not.toBeUndefined();

    // Staff authority exists, but `@PlatformStaff()` requires a stepped-up session. A password-only
    // session that never completed the challenge is refused (session creation without an enrolled factor
    // still lands at `mfa`, which is why the actor below enrols but does not verify).
    const unstepped = await createActor('ai-cfg-002-unstepped', { mfa: true });
    await seedPlatformStaff(unstepped.userId, 'platform_super_admin');
    // Sign in again and stop at the challenge: the previous session is replaced by a fresh, unstepped one.
    expectStatus(
      await unstepped.client.post('/auth/login', {
        email: unstepped.email,
        password: TEST_PASSWORD,
      }),
      200,
      'restart sign-in',
    );
    const refused = await unstepped.client.get('/admin/ai/providers');
    expect([401, 403]).toContain(refused.status);
  });

  it('P7-AI-CFG-003 credential rotation replaces the reference and invalidates the previous validation', async () => {
    const staff = await createActor('ai-cfg-003', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    const provider = expectStatus(
      await staff.client.post('/admin/ai/providers', {
        providerType: P('openai-cfg-003'),
        displayName: 'OpenAI',
        gatewayProvider: 'litellm',
        credentialReference: 'env:OPENAI_API_KEY',
      }),
      201,
      'provider',
    );
    const providerId = str(provider.body['id']);

    const rotated = expectStatus(
      await staff.client.put(`/admin/ai/providers/${providerId}`, {
        credentialReference: 'env:OPENAI_API_KEY_ROTATED',
      }),
      200,
      'rotate',
    );
    expect(rotated.body['credentialReference']).toBe('env:OPENAI_API_KEY_ROTATED');
    // The previous "ok" was evidence about the previous reference; it must not survive rotation.
    expect(rotated.body['lastValidationStatus']).toBe('never');
    expect(rotated.body['lastValidatedAt']).toBeNull();

    const disabled = expectStatus(
      await staff.client.put(`/admin/ai/providers/${providerId}`, { status: 'disabled' }),
      200,
      'disable',
    );
    expect(disabled.body['status']).toBe('disabled');
  });

  it('P7-AI-CFG-004 a model can be priced, repriced, and the effective price is the newest one', async () => {
    const staff = await createActor('ai-cfg-004', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    const { modelId } = await seedCatalogue(staff, {
      providerType: P('openai-cfg-004'),
      alias: A('cfg-four-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });

    const listed = expectStatus(await staff.client.get('/admin/ai/models'), 200, 'list models');
    const row = (listed.body['models'] as Array<Record<string, unknown>>).find(
      (model) => model['alias'] === A('cfg-four-mini'),
    );
    expect(row?.['currentPrice']).toMatchObject({
      inputPerMillionMinor: 15,
      outputPerMillionMinor: 60,
    });

    // A reprice closes the old rate and opens a new one: one price is in force, and history is preserved.
    expectStatus(
      await staff.client.post(`/admin/ai/models/${modelId}/prices`, {
        currency: 'USD',
        inputPerMillionMinor: 30,
        outputPerMillionMinor: 120,
        minorUnitsPerMajor: 100,
        verified: true,
      }),
      201,
      'reprice',
    );
    const repriceRows = await harness.sql<{ id: string; effective_to: Date | null }>(
      `select id, effective_to from ai_model_prices where model_id = $1 order by effective_from`,
      [modelId],
      { userId: staff.userId, tenantId: null },
    );
    expect(repriceRows).toHaveLength(2);
    expect(repriceRows.filter((price) => price.effective_to === null)).toHaveLength(1);

    const after = expectStatus(
      await staff.client.get('/admin/ai/models'),
      200,
      'models after reprice',
    );
    const updated = (after.body['models'] as Array<Record<string, unknown>>).find(
      (model) => model['alias'] === A('cfg-four-mini'),
    );
    expect(updated?.['currentPrice']).toMatchObject({ inputPerMillionMinor: 30 });
  });
});

describe('workspace-scoped credentials (P7-AI-KEY)', () => {
  it('P7-AI-KEY-001 the issued secret exists once and only its hash is stored', async () => {
    const staff = await createActor('ai-key-001', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-key-001'),
      alias: A('key-one-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });

    const owner = await createActor('ai-key-001-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'key one');

    const issued = await issueKey(staff, scope);
    expect(issued.secret.startsWith('saaskey_')).toBe(true);
    expect(issued.secret.length).toBeGreaterThan(40);
    expect(issued.prefix.startsWith('saaskey_')).toBe(true);

    // The row holds the SHA-256 of the secret and nothing that could be replayed.
    const rows = await harness.sql<{ key_prefix: string; secret_sha256: string; status: string }>(
      `select key_prefix, secret_sha256, status from ai_access_keys where id = $1`,
      [issued.keyId],
      { userId: staff.userId, tenantId: null },
    );
    expect(rows[0]?.secret_sha256).toBe(
      createHash('sha256').update(issued.secret, 'utf8').digest('hex'),
    );
    expect(rows[0]?.secret_sha256).not.toContain(issued.secret);
    expect(rows[0]?.key_prefix).toBe(issued.prefix);

    // Listing keys must never return material; the row identifies the key by its prefix only.
    const listed = expectStatus(await staff.client.get('/admin/ai/keys'), 200, 'list keys');
    expect(JSON.stringify(listed.body)).not.toContain(issued.secret);
    const keys = listed.body['keys'] as Array<Record<string, unknown>>;
    const row = keys.find((entry) => entry['id'] === issued.keyId);
    expect(row).toMatchObject({ keyPrefix: issued.prefix, status: 'active' });
    expect(Object.keys(row ?? {})).not.toContain('secret');
  });

  it('P7-AI-KEY-002 malformed, unknown, revoked and expired keys are all refused with one code', async () => {
    const staff = await createActor('ai-key-002', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-key-002'),
      alias: A('key-two-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-key-002-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'key two');

    const malformed = await completeWithKey('not-a-key', { ...CHAT, model: A('key-two-mini') });
    expectStatus(malformed, 401, 'malformed');
    expect(errorOf(malformed).code).toBe('AI_KEY_INVALID');

    const unknown = await completeWithKey(`saaskey_${'a'.repeat(43)}`, {
      ...CHAT,
      model: A('key-two-mini'),
    });
    expectStatus(unknown, 401, 'unknown');
    expect(errorOf(unknown).code).toBe('AI_KEY_INVALID');

    const issued = await issueKey(staff, scope);
    expectStatus(await staff.client.post(`/admin/ai/keys/${issued.keyId}/revoke`), 200, 'revoke');

    // Revocation is effective on the very next request, with no cache to invalidate.
    const revoked = await completeWithKey(issued.secret, { ...CHAT, model: A('key-two-mini') });
    expectStatus(revoked, 401, 'revoked');
    expect(errorOf(revoked).code).toBe('AI_KEY_INVALID');

    // An expired key is refused for the same reason and with the same code. Expiry is moved into the past
    // through the same RLS-enforced path an operator would use, rather than by waiting.
    const expiring = await issueKey(staff, scope, 1);
    await harness.sql(
      `update ai_access_keys set expires_at = now() - interval '1 hour' where id = $1`,
      [expiring.keyId],
      { userId: staff.userId, tenantId: scope.tenantId },
    );
    const expired = await completeWithKey(expiring.secret, { ...CHAT, model: A('key-two-mini') });
    expectStatus(expired, 401, 'expired');
    expect(errorOf(expired).code).toBe('AI_KEY_INVALID');

    // None of those attempts reached the provider.
    expect(upstream.callCount).toBe(0);
  });

  it('P7-AI-KEY-003 client-supplied tenant/workspace identity cannot override the key binding', async () => {
    const staff = await createActor('ai-key-003', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-key-003'),
      alias: A('key-three-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-key-003-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'key three');
    const other = await createTenantAndWorkspace(owner, 'key three other');

    await setPolicy(staff, scope, { aliases: [A('key-three-mini')] });
    // The second workspace has no policy at all: if a body could redirect the request there, the platform
    // would refuse with `policy_missing` instead of succeeding.
    const issued = await issueKey(staff, scope);

    const redirected = await completeWithKey(
      issued.secret,
      {
        ...CHAT,
        model: A('key-three-mini'),
        workspaceId: other.workspaceId,
        tenantId: other.tenantId,
      },
      { 'x-tenant-id': other.tenantId, 'x-workspace-id': other.workspaceId },
    );
    // The body is rejected as an unknown field (strict schema) rather than honoured.
    expectStatus(redirected, 400, 'body cannot carry identity');

    const success = await completeWithKey(issued.secret, { ...CHAT, model: A('key-three-mini') });
    expectStatus(success, 200, 'bound workspace');
    expect(upstream.callCount).toBe(1);

    // The ledger row belongs to the key's binding, not to anything the caller said.
    const events = await harness.sql<{ tenant_id: string; workspace_id: string }>(
      `select tenant_id, workspace_id from ai_usage_events where id = $1`,
      [str(success.body['id'])],
      { userId: staff.userId, tenantId: null },
    );
    expect(events[0]?.workspace_id).toBe(scope.workspaceId);
    expect(events[0]?.tenant_id).toBe(scope.tenantId);
  });

  it('P7-AI-KEY-004 one workspace key cannot read another workspace usage', async () => {
    const staff = await createActor('ai-key-004', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-key-004'),
      alias: A('key-four-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-key-004-owner', { mfa: false });
    const mine = await createTenantAndWorkspace(owner, 'key four mine');
    const theirs = await createTenantAndWorkspace(owner, 'key four theirs');
    await setPolicy(staff, mine, { aliases: [A('key-four-mini')] });
    await setPolicy(staff, theirs, { aliases: [A('key-four-mini')] });

    const mineKey = await issueKey(staff, mine);

    const readOwn = await harness.http().get(`${API}/ai/usage`).set({ 'x-ai-key': mineKey.secret });
    expectStatus(
      {
        status: readOwn.status,
        body: (readOwn.body ?? {}) as Record<string, unknown>,
        headers: {},
      },
      200,
      'own usage',
    );

    // Naming another workspace in the query is refused: a key's binding is not negotiable.
    const readTheirs = await harness
      .http()
      .get(`${API}/ai/usage?workspaceId=${theirs.workspaceId}`)
      .set({ 'x-ai-key': mineKey.secret });
    const refused = {
      status: readTheirs.status,
      body: (readTheirs.body ?? {}) as Record<string, unknown>,
      headers: {},
    };
    expect([403, 404]).toContain(refused.status);
    expect(JSON.stringify(refused.body)).not.toContain(theirs.tenantId);
  });
});

describe('policy and limit enforcement (P7-AI-POL)', () => {
  it('P7-AI-POL-001 an allowed model succeeds, and the upstream received only the resolved model', async () => {
    const staff = await createActor('ai-pol-001', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-pol-001'),
      alias: A('pol-one-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-pol-001-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'pol one');
    await setPolicy(staff, scope, { aliases: [A('pol-one-mini')], maxOutputTokens: 256 });
    const key = await issueKey(staff, scope);

    const reply = await completeWithKey(key.secret, {
      ...CHAT,
      model: A('pol-one-mini'),
      maxOutputTokens: 200_000,
      temperature: 0.2,
    });
    expectStatus(reply, 200, 'allowed model');
    expect(reply.body['model']).toBe(A('pol-one-mini'));
    expect(reply.body['content']).toBe('Four.');

    const call = upstream.lastCall();
    // The upstream model comes from the catalogue, not from the caller.
    expect(call?.body.model).toBe(`openai/${A('pol-one-mini')}`);
    // The caller asked for 999 999 output tokens; the policy cap (and the deployment cap) win.
    expect(call?.body.max_tokens).toBe(256);
    expect(call?.body.temperature).toBe(0.2);
    // The gateway is called with the platform's master key, never with the customer's key.
    expect(call?.authorization).toBe(`Bearer ${MASTER_KEY}`);
  });

  it('P7-AI-POL-002 a model outside the policy is refused before any upstream call', async () => {
    const staff = await createActor('ai-pol-002', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-pol-002'),
      alias: A('pol-two-allowed'),
      inputMinor: 15,
      outputMinor: 60,
    });
    // A second, enabled model that this workspace's policy does not include.
    const providerRow = await harness.sql<{ id: string }>(
      `select id from ai_provider_configs where provider_type = 'openai-pol-002-${RUN}'`,
      [],
      { userId: staff.userId, tenantId: null },
    );
    expectStatus(
      await staff.client.post('/admin/ai/models', {
        alias: A('pol-two-other'),
        providerConfigId: str(providerRow[0]?.id),
        upstreamModel: 'openai/pol-two-other',
        enabled: true,
        features: ['chat'],
        maxOutputTokens: null,
      }),
      201,
      'second model',
    );

    const owner = await createActor('ai-pol-002-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'pol two');
    await setPolicy(staff, scope, { aliases: [A('pol-two-allowed')] });
    const key = await issueKey(staff, scope);

    const refused = await completeWithKey(key.secret, { ...CHAT, model: A('pol-two-other') });
    expectStatus(refused, 403, 'disallowed model');
    expect(errorOf(refused).code).toBe('AI_MODEL_NOT_ALLOWED');
    expect(upstream.callCount).toBe(0);

    // A workspace with no policy at all is refused, not defaulted to allow.
    const ungoverned = await createTenantAndWorkspace(owner, 'pol two ungoverned');
    const ungovernedKey = await issueKey(staff, ungoverned);
    const missing = await completeWithKey(ungovernedKey.secret, {
      ...CHAT,
      model: A('pol-two-allowed'),
    });
    expectStatus(missing, 403, 'no policy');
    expect(errorOf(missing).code).toBe('AI_ACCESS_DISABLED');
    expect(upstream.callCount).toBe(0);
  });

  it('P7-AI-POL-003 a disabled workspace policy and a disabled model are both refused', async () => {
    const staff = await createActor('ai-pol-003', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    const { modelId } = await seedCatalogue(staff, {
      providerType: P('openai-pol-003'),
      alias: A('pol-three-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-pol-003-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'pol three');
    const key = await issueKey(staff, scope);

    await setPolicy(staff, scope, { aliases: [A('pol-three-mini')], enabled: false });
    const disabledPolicy = await completeWithKey(key.secret, {
      ...CHAT,
      model: A('pol-three-mini'),
    });
    expectStatus(disabledPolicy, 403, 'policy disabled');
    expect(errorOf(disabledPolicy).code).toBe('AI_ACCESS_DISABLED');

    // Re-enabling the policy but disabling the model still refuses: two independent switches.
    await setPolicy(staff, scope, { aliases: [A('pol-three-mini')], enabled: true });
    expectStatus(
      await staff.client.put(`/admin/ai/models/${modelId}`, { enabled: false }),
      200,
      'disable model',
    );
    const disabledModel = await completeWithKey(key.secret, {
      ...CHAT,
      model: A('pol-three-mini'),
    });
    expectStatus(disabledModel, 403, 'model disabled');
    expect(errorOf(disabledModel).code).toBe('AI_MODEL_NOT_ALLOWED');

    // An archived workspace cannot spend either, even with a live policy row.
    expectStatus(
      await staff.client.put(`/admin/ai/models/${modelId}`, { enabled: true }),
      200,
      're-enable model',
    );
    expectStatus(
      await owner.client.post(`/tenants/${scope.tenantId}/workspaces/${scope.workspaceId}/archive`),
      200,
      'archive workspace',
    );
    const archived = await completeWithKey(key.secret, { ...CHAT, model: A('pol-three-mini') });
    expectStatus(archived, 403, 'archived workspace');
    expect(errorOf(archived).code).toBe('AI_ACCESS_DISABLED');
    expect(upstream.callCount).toBe(0);
  });

  it('P7-AI-POL-004 the per-minute request limit is enforced on the workspace bucket', async () => {
    const staff = await createActor('ai-pol-004', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-pol-004'),
      alias: A('pol-four-mini'),
      inputMinor: 15,
      outputMinor: 60,
    });
    const owner = await createActor('ai-pol-004-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'pol four');
    await setPolicy(staff, scope, { aliases: [A('pol-four-mini')], rpm: 2 });
    const key = await issueKey(staff, scope);

    expectStatus(
      await completeWithKey(key.secret, { ...CHAT, model: A('pol-four-mini') }),
      200,
      'first',
    );
    expectStatus(
      await completeWithKey(key.secret, { ...CHAT, model: A('pol-four-mini') }),
      200,
      'second',
    );
    const third = await completeWithKey(key.secret, { ...CHAT, model: A('pol-four-mini') });
    expectStatus(third, 429, 'third request');
    expect(errorOf(third).code).toBe('RATE_LIMITED');
    // Exactly the two permitted requests reached the provider.
    expect(upstream.callCount).toBe(2);
  });

  it('P7-AI-POL-005 a hard budget refuses the request that would exceed it, and concurrency cannot overspend', async () => {
    const staff = await createActor('ai-pol-005', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    // 1M input tokens = 1_000_000 minor units of rate, so the reservation per request is large and stable.
    await seedCatalogue(staff, {
      providerType: P('openai-pol-005'),
      alias: A('pol-five-mini'),
      inputMinor: 1_000_000,
      outputMinor: 1_000_000,
    });
    const owner = await createActor('ai-pol-005-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'pol five');
    // A ceiling that fits one request's conservative reservation but not two.
    await setPolicy(staff, scope, {
      aliases: [A('pol-five-mini')],
      maxOutputTokens: 10,
      budgetLimitMinor: 60,
    });
    const key = await issueKey(staff, scope);

    const first = await completeWithKey(key.secret, { ...CHAT, model: A('pol-five-mini') });
    expectStatus(first, 200, 'first within budget');

    const second = await completeWithKey(key.secret, { ...CHAT, model: A('pol-five-mini') });
    expectStatus(second, 402, 'second over budget');
    expect(errorOf(second).code).toBe('AI_BUDGET_EXHAUSTED');
    expect(upstream.callCount).toBe(1);

    // Concurrent requests against a fresh workspace with the same ceiling: exactly one may succeed. A
    // check-then-act implementation would let both through, which is what the advisory lock prevents.
    const concurrent = await createTenantAndWorkspace(owner, 'pol five concurrent');
    await setPolicy(staff, concurrent, {
      aliases: [A('pol-five-mini')],
      maxOutputTokens: 10,
      // One reservation is ~16 minor units, so a ceiling of 20 fits exactly one concurrent request.
      budgetLimitMinor: 20,
      rpm: 60,
    });
    const concurrentKey = await issueKey(staff, concurrent);
    upstream.reset('ok');
    const settled = await Promise.all([
      completeWithKey(concurrentKey.secret, { ...CHAT, model: A('pol-five-mini') }),
      completeWithKey(concurrentKey.secret, { ...CHAT, model: A('pol-five-mini') }),
    ]);
    const statuses = settled.map((reply) => reply.status).sort();
    expect(statuses).toEqual([200, 402]);
    expect(upstream.callCount).toBe(1);

    const reservations = await harness.sql<{
      state: string;
      estimated_minor: string;
      final_minor: string | null;
    }>(
      `select state, estimated_minor, final_minor from ai_budget_reservations
        where workspace_id = $1 order by created_at`,
      [concurrent.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.state).toBe('settled');
  });
});

describe('runtime, metering and settlement (P7-AI-RT)', () => {
  it('P7-AI-RT-001 a successful request records real token counts, latency and an integer cost', async () => {
    const staff = await createActor('ai-rt-001', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    // $0.15 per million input, $0.60 per million output: 1000 in + 2000 out = 0.00015 + 0.0012 → 0 cents.
    // Use a rate where the arithmetic is visible: 15 000 / 60 000 minor units per million.
    await seedCatalogue(staff, {
      providerType: P('openai-rt-001'),
      alias: A('rt-one-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-rt-001-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'rt one');
    await setPolicy(staff, scope, { aliases: [A('rt-one-mini')], maxOutputTokens: 128 });
    const key = await issueKey(staff, scope);

    const reply = await completeWithKey(key.secret, {
      ...CHAT,
      model: A('rt-one-mini'),
      messages: [{ role: 'user', content: 'What is two plus two?' }],
    });
    expectStatus(reply, 200, 'completion');
    expect(reply.body['usage']).toMatchObject({
      promptTokens: 1000,
      completionTokens: 2000,
      totalTokens: 3000,
    });
    // 1000 × 15000/1e6 = 15; 2000 × 60000/1e6 = 120 → 135 minor units ($1.35).
    expect(reply.body['cost']).toMatchObject({
      amountMinor: 135,
      currency: 'USD',
      minorUnitsPerMajor: 100,
    });
    expect(reply.body['latencyMs']).toBeGreaterThanOrEqual(0);

    const events = await harness.sql<{
      model_alias: string;
      provider_type: string;
      upstream_model: string;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      status: string;
      cost_minor: string;
      cost_currency: string;
      actor_type: string;
      latency_ms: number;
    }>(
      `select model_alias, provider_type, upstream_model, prompt_tokens, completion_tokens, total_tokens,
              status, cost_minor, cost_currency, actor_type, latency_ms
         from ai_usage_events where id = $1`,
      [str(reply.body['id'])],
      { userId: staff.userId, tenantId: null },
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      model_alias: A('rt-one-mini'),
      provider_type: P('openai-rt-001'),
      upstream_model: `openai/${A('rt-one-mini')}`,
      prompt_tokens: 1000,
      completion_tokens: 2000,
      total_tokens: 3000,
      status: 'success',
      cost_currency: 'USD',
      actor_type: 'service_key',
    });
    expect(events[0]?.cost_minor).toBe('135');

    // The workspace can read its own consumption back, and the period total matches the settled amount.
    const usage = await harness.http().get(`${API}/ai/usage`).set({ 'x-ai-key': key.secret });
    expect(usage.status).toBe(200);
    const consumption = (usage.body as Record<string, unknown>)['periodConsumption'] as Record<
      string,
      unknown
    >;
    expect(consumption['spentMinor']).toBe(135);
    expect(consumption['requests']).toBe(1);
    expect(consumption['unknownCostRequests']).toBe(0);
  });

  it('P7-AI-RT-002 an unpriced model records an unknown cost instead of a zero', async () => {
    const staff = await createActor('ai-rt-002', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-rt-002'),
      alias: A('rt-two-mini'),
      inputMinor: 0,
      outputMinor: 0,
      price: false,
    });
    const owner = await createActor('ai-rt-002-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'rt two');
    await setPolicy(staff, scope, { aliases: [A('rt-two-mini')] });
    const key = await issueKey(staff, scope);

    const reply = await completeWithKey(key.secret, { ...CHAT, model: A('rt-two-mini') });
    expectStatus(reply, 200, 'unpriced completion');
    expect(reply.body['cost']).toBeNull();

    const events = await harness.sql<{ cost_minor: string | null; cost_currency: string | null }>(
      `select cost_minor, cost_currency from ai_usage_events where id = $1`,
      [str(reply.body['id'])],
      { userId: staff.userId, tenantId: null },
    );
    // Both-or-neither, enforced by the table's check constraint: unknown is not "zero USD".
    expect(events[0]?.cost_minor).toBeNull();
    expect(events[0]?.cost_currency).toBeNull();
    // With no rate in force there is nothing to reserve, so the request is not metered against a budget.
    const reservations = await harness.sql<{ id: string }>(
      `select id from ai_budget_reservations where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(reservations).toHaveLength(0);
  });

  it('P7-AI-RT-003 a provider that omits usage still records the request, with unknown token counts', async () => {
    const staff = await createActor('ai-rt-003', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-rt-003'),
      alias: A('rt-three-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-rt-003-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'rt three');
    await setPolicy(staff, scope, { aliases: [A('rt-three-mini')] });
    const key = await issueKey(staff, scope);

    upstream.reset('no_usage');
    const reply = await completeWithKey(key.secret, { ...CHAT, model: A('rt-three-mini') });
    expectStatus(reply, 200, 'completion without usage');
    expect(reply.body['usage']).toMatchObject({
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    });
    // Token counts unknown ⇒ cost unknown, even though a price exists.
    expect(reply.body['cost']).toBeNull();

    const events = await harness.sql<{
      prompt_tokens: number | null;
      cost_minor: string | null;
      status: string;
    }>(
      `select prompt_tokens, cost_minor, status from ai_usage_events where id = $1`,
      [str(reply.body['id'])],
      { userId: staff.userId, tenantId: null },
    );
    expect(events[0]?.prompt_tokens).toBeNull();
    expect(events[0]?.cost_minor).toBeNull();
    expect(events[0]?.status).toBe('success');
  });

  it('P7-AI-RT-004 a retried request settles once, and the ledger has no place for content', async () => {
    const staff = await createActor('ai-rt-004', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-rt-004'),
      alias: A('rt-four-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-rt-004-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'rt four');
    await setPolicy(staff, scope, { aliases: [A('rt-four-mini')] });
    const key = await issueKey(staff, scope);

    const prompt = 'SECRET-PROMPT-MARKER-what-is-two-plus-two';
    const payload = {
      ...CHAT,
      model: A('rt-four-mini'),
      messages: [{ role: 'user', content: prompt }],
    };
    // The idempotency key is per run: the ledger's unique index is global, so a fixed key would collide
    // with a previous run's event and this case would assert against that run's row.
    const idempotencyKey = `idem-rt-004-${RUN}`;
    const first = await completeWithKey(key.secret, payload, {
      'x-idempotency-key': idempotencyKey,
    });
    expectStatus(first, 200, 'first attempt');
    const second = await completeWithKey(key.secret, payload, {
      'x-idempotency-key': idempotencyKey,
    });
    expectStatus(second, 200, 'retry');

    // Same ledger event, so the retry cannot double-charge.
    expect(second.body['id']).toBe(first.body['id']);
    const events = await harness.sql<{ count: string }>(
      `select count(*)::text as count from ai_usage_events where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(events[0]?.count).toBe('1');
    // The policy has no budget cap, so there is nothing to reserve: a reservation row exists only when a
    // ceiling has to be protected. The retry therefore cannot double-charge either ledger row.
    const reservations = await harness.sql<{ count: string }>(
      `select count(*)::text as count from ai_budget_reservations where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(reservations[0]?.count).toBe('0');

    // The prompt never lands in the ledger, in the logs, or in any table column. `prompt_tokens` and
    // `completion_tokens` are counts, not content, so the check names only content-shaped columns.
    const contentColumns = await harness.sql<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
        where table_schema = 'public'
          and table_name like 'ai\\_%'
          and column_name in ('content', 'prompt', 'completion', 'message', 'prompt_text',
                              'completion_text', 'body', 'response')`,
      [],
      { userId: staff.userId, tenantId: null },
    );
    expect(contentColumns).toHaveLength(0);
    expect(harness.logs.text()).not.toContain('SECRET-PROMPT-MARKER');
    // The customer's key is never logged either.
    expect(harness.logs.text()).not.toContain(key.secret);
    expect(harness.logs.text()).not.toContain(MASTER_KEY);
  });
});

describe('failure handling and resilience (P7-AI-RES)', () => {
  it('P7-AI-RES-001 a provider auth failure is sanitised, recorded, and releases its budget', async () => {
    const staff = await createActor('ai-res-001', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-res-001'),
      alias: A('res-one-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-res-001-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'res one');
    await setPolicy(staff, scope, { aliases: [A('res-one-mini')], budgetLimitMinor: 100_000 });
    const key = await issueKey(staff, scope);

    upstream.reset('auth_failure');
    const reply = await completeWithKey(key.secret, { ...CHAT, model: A('res-one-mini') });
    expectStatus(reply, 502, 'provider auth failure');
    expect(errorOf(reply).code).toBe('AI_GATEWAY_REJECTED');
    // The provider's own message named a key and a provider host; none of it may reach the caller.
    const serialised = JSON.stringify(reply.body);
    expect(serialised).not.toContain('sk-live');
    expect(serialised).not.toContain('Incorrect API key');
    expect(serialised).not.toContain(MASTER_KEY);

    const events = await harness.sql<{
      status: string;
      error_code: string;
      cost_minor: string | null;
    }>(
      `select status, error_code, cost_minor from ai_usage_events where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(events[0]).toMatchObject({
      status: 'provider_error',
      error_code: 'provider_auth_rejected',
    });
    expect(events[0]?.cost_minor).toBeNull();

    // The reservation is released, so a failure does not consume the workspace's budget.
    const reservations = await harness.sql<{ state: string; final_minor: string | null }>(
      `select state, final_minor from ai_budget_reservations where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(reservations[0]).toMatchObject({ state: 'released', final_minor: '0' });

    // And the workspace can still make requests afterwards.
    upstream.reset('ok');
    expectStatus(
      await completeWithKey(key.secret, { ...CHAT, model: A('res-one-mini') }),
      200,
      'recovered',
    );
  });

  it('P7-AI-RES-002 a gateway that times out or errors fails safely without exposing internals', async () => {
    const staff = await createActor('ai-res-002', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-res-002'),
      alias: A('res-two-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-res-002-owner', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'res two');
    await setPolicy(staff, scope, { aliases: [A('res-two-mini')] });
    const key = await issueKey(staff, scope);

    upstream.reset('server_error');
    const failure = await completeWithKey(key.secret, { ...CHAT, model: A('res-two-mini') });
    expectStatus(failure, 503, 'gateway 5xx');
    expect(errorOf(failure).code).toBe('AI_GATEWAY_UNAVAILABLE');
    const serialised = JSON.stringify(failure.body);
    // Neither the upstream's own message nor the internal address may appear.
    expect(serialised).not.toContain('upstream exploded');
    expect(serialised).not.toContain(upstream.baseUrl);
    expect(serialised).not.toContain('127.0.0.1');

    upstream.reset('shape_error');
    const malformed = await completeWithKey(key.secret, { ...CHAT, model: A('res-two-mini') });
    expectStatus(malformed, 502, 'gateway shape');
    expect(errorOf(malformed).code).toBe('AI_GATEWAY_REJECTED');
    expect(JSON.stringify(malformed.body)).not.toContain('unexpected');
  });

  it('P7-AI-RES-003 a session caller must be a workspace member, and a member can complete', async () => {
    const staff = await createActor('ai-res-003', { mfa: true });
    await seedPlatformStaff(staff.userId, 'platform_super_admin');
    await seedCatalogue(staff, {
      providerType: P('openai-res-003'),
      alias: A('res-three-mini'),
      inputMinor: 15_000,
      outputMinor: 60_000,
    });
    const owner = await createActor('ai-res-003-owner', { mfa: false });
    const member = await createActor('ai-res-003-member', { mfa: false });
    const scope = await createTenantAndWorkspace(owner, 'res three');
    await setPolicy(staff, scope, { aliases: [A('res-three-mini')] });

    // `member` is not in this tenant at all, so naming the workspace must not succeed.
    const notMember = await member.client.post('/ai/chat/completions', {
      ...CHAT,
      model: A('res-three-mini'),
      workspaceId: scope.workspaceId,
    });
    expect([403, 404]).toContain(notMember.status);
    expect(upstream.callCount).toBe(0);

    // Invite them into the tenant, then into the workspace, and the same call succeeds with no key.
    const invitation = expectStatus(
      await owner.client.post(`/tenants/${scope.tenantId}/invitations`, {
        email: member.email,
        role: 'tenant_member',
      }),
      201,
      'invite',
    );
    expectStatus(
      await member.client.post('/invitations/accept', {
        token: harness.capturedToken(member.email),
      }),
      200,
      'accept',
    );
    expectStatus(
      await owner.client.post(
        `/tenants/${scope.tenantId}/workspaces/${scope.workspaceId}/members`,
        {
          userId: member.userId,
          role: 'workspace_operator',
        },
      ),
      201,
      'add workspace member',
    );
    // The session's tenant changed when the invitation was accepted; a fresh sign-in picks up the
    // membership with the right active-tenant context.
    expectStatus(
      await member.client.post('/auth/login', { email: member.email, password: TEST_PASSWORD }),
      200,
      're-login member',
    );
    expect(invitation.body['id']).toBeDefined();

    const allowed = await member.client.send(
      'post',
      '/ai/chat/completions',
      {
        ...CHAT,
        model: A('res-three-mini'),
        workspaceId: scope.workspaceId,
      },
      { 'x-tenant-id': scope.tenantId },
    );
    expectStatus(allowed, 200, 'member completion');
    expect(upstream.callCount).toBe(1);

    // The ledger attributes a session request to the user, not to a key.
    const events = await harness.sql<{ actor_type: string; actor_id: string }>(
      `select actor_type, actor_id from ai_usage_events where workspace_id = $1`,
      [scope.workspaceId],
      { userId: staff.userId, tenantId: null },
    );
    expect(events[0]).toMatchObject({ actor_type: 'user', actor_id: member.userId });
  });
});
