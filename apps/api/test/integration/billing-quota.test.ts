/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fc from 'fast-check';
import { Pool } from 'pg';
import { generateSync } from 'otplib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import { DatabaseService } from '../../src/database/database.service';
import { runScoped } from '../../src/tenancy/scoped-transaction';
import { QuotaExceededError } from '../../src/usage/quota.errors';
import { QuotaService } from '../../src/usage/quota.service';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * Plan token quota against the real database, and through the real AI runtime path.
 *
 * The upstream provider is a local stand-in reached through AI_GATEWAY_BASE_URL (same approach as
 * ai-gateway.test.ts). It proves the platform's ordering (quota refusal happens before any gateway call)
 * and says nothing about a live provider. Plans and subscriptions are created the way
 * billing-entitlements.test.ts does it. Reservation and usage rows have no delete path, so every case
 * uses fresh tenants and (for the direct service tests) a fresh historical period.
 */

const API = API_V1_PREFIX;
const MASTER_KEY = 'test-quota-master-key-0123456789';
const DAY = 86_400_000;
const RUN = Math.random().toString(36).slice(2, 6);
const ALIAS = `quota-mini-${RUN}`;
const PROVIDER = `openai-quota-${RUN}`;
const STAND_IN_TOTAL_TOKENS = 3000;

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

class Client {
  private readonly jar = new Map<string, string>();
  constructor(private readonly h: AuthHarness) {}

  async send(method: 'get' | 'post' | 'put', path: string, payload?: object): Promise<Reply> {
    const headers: Record<string, string> = { origin: this.h.origin };
    if (this.jar.size > 0) {
      headers['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') headers['x-csrf-token'] = csrf;
    const request = this.h.http()[method](`${API}${path}`).set(headers);
    if (payload !== undefined) request.send(payload);
    const response = await request;
    for (const cookie of (response.headers['set-cookie'] ?? []) as string[]) {
      const [pair] = String(cookie).split(';');
      const i = pair?.indexOf('=') ?? -1;
      if (pair !== undefined && i > 0) this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: response.status, body: (response.body ?? {}) as Record<string, unknown> };
  }
  get = (path: string) => this.send('get', path);
  post = (path: string, payload?: object) => this.send('post', path, payload);
  put = (path: string, payload?: object) => this.send('put', path, payload);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
function expectStatus(reply: Reply, status: number, label: string): Reply {
  expect(reply.status, `${label}: ${JSON.stringify(reply.body).slice(0, 600)}`).toBe(status);
  return reply;
}
function errorCodeOf(reply: Reply): string {
  const error = reply.body['error'];
  return typeof error === 'object' && error !== null ? str((error as { code?: unknown }).code) : '';
}

class StandInUpstream {
  private server: Server | null = null;
  private failing = false;
  private calls = 0;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', () => resolve()));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    const server = this.server;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  reset(failing = false): void {
    this.failing = failing;
    this.calls = 0;
  }
  get callCount(): number {
    return this.calls;
  }
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for await (const chunk of request) void chunk;
    this.calls += 1;
    if (this.failing) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'upstream exploded' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-standin',
        object: 'chat.completion',
        model: 'standin',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Four.' }, finish_reason: 'stop' },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 2000,
          total_tokens: STAND_IN_TOTAL_TOKENS,
        },
      }),
    );
  }
}

let upstream: StandInUpstream;
let on: AuthHarness;
let off: AuthHarness;
let migrationUrl: string;
let database: DatabaseService;
let catalog: PlanCatalogService;
let quota: QuotaService;
let staffOn: { client: Client; userId: string };
let staffOff: { client: Client; userId: string };
let staffContext: PlatformContext;
const planIds: string[] = [];
let planCounter = 0;
let periodSeq = 0;

async function actor(
  h: AuthHarness,
  label: string,
  mfa: boolean,
): Promise<{ client: Client; userId: string }> {
  const email = h.email(`quota-${label}-${RUN}`);
  const client = new Client(h);
  expectStatus(
    await client.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  expectStatus(
    await client.post('/auth/email/verification/confirm', { token: h.capturedToken(email) }),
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
  if (mfa) {
    const seed = str(
      expectStatus(await client.post('/auth/mfa/enrollment'), 200, 'enrol').body['manualEntryKey'],
    );
    expectStatus(
      await client.post('/auth/mfa/enrollment/confirm', { code: generateSync({ secret: seed }) }),
      200,
      'confirm',
    );
    expectStatus(
      await client.post('/auth/login', { email, password: TEST_PASSWORD }),
      200,
      'relogin',
    );
    expectStatus(
      await client.post('/auth/mfa/verify', { code: generateSync({ secret: seed }) }),
      200,
      'step-up',
    );
  }
  return { client, userId };
}

async function seedStaff(userId: string): Promise<void> {
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  try {
    await pool.query(
      `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
      [userId],
    );
  } finally {
    await pool.end();
  }
}

async function publishedPlan(
  entitlements: Record<string, unknown>,
): Promise<{ versionId: string; priceId: string }> {
  planCounter += 1;
  const plan = await catalog.createDraft(staffContext, {
    slug: `quota-${RUN}-${planCounter}`,
    name: `Quota plan ${planCounter}`,
    prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
    entitlements,
  });
  planIds.push(plan.id);
  const version = plan.versions[0]!;
  await catalog.publish(staffContext, plan.id, version.id);
  return { versionId: version.id, priceId: version.prices[0]!.id };
}

async function subscribe(
  tenantId: string,
  plan: { versionId: string; priceId: string },
): Promise<void> {
  const attemptId = randomUUID();
  const subscriptionId = randomUUID();
  await runScoped(database, { userId: '', tenantId }, async (tx) => {
    await tx.query(`select set_config('app.billing_event_id', 'test-fixture', true)`);
    await tx.query(
      `insert into billing_checkout_attempts (id, tenant_id, idempotency_key, price_id, state)
       values ($1, $2, $3, $4, 'created')`,
      [attemptId, tenantId, `key-${attemptId}`, plan.priceId],
    );
    await tx.query(
      `insert into billing_subscriptions
         (id, tenant_id, price_id, plan_version_id, checkout_attempt_id, provider_subscription_id,
          status, cancel_at_period_end, current_period_start, current_period_end)
       values ($1, $2, $3, $4, $5, $6, 'active', false, $7, $8)`,
      [
        subscriptionId,
        tenantId,
        plan.priceId,
        plan.versionId,
        attemptId,
        `sub_${subscriptionId}`,
        new Date(Date.now() - 10 * DAY),
        new Date(Date.now() + 20 * DAY),
      ],
    );
  });
}

interface Provisioned {
  readonly h: AuthHarness;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly key: string;
}

/** Tenant, optional subscription, workspace, policy (256 output tokens) and a workspace key. */
async function provision(
  h: AuthHarness,
  staff: { client: Client; userId: string },
  label: string,
  plan: { versionId: string; priceId: string } | null,
): Promise<Provisioned> {
  const owner = await actor(h, `${label}-owner`, false);
  const tenantId = str(
    expectStatus(
      await owner.client.post('/tenants', { name: `Quota ${label} ${RUN}` }),
      201,
      'tenant',
    ).body['id'],
  );
  // Enforcement on refuses workspace creation for a tenant with no subscription, so subscribe first.
  if (plan !== null) await subscribe(tenantId, plan);
  const created = expectStatus(
    await owner.client.post(`/tenants/${tenantId}/workspaces`, { name: `${label} workspace` }),
    201,
    'workspace',
  );
  const workspaceId = str((created.body['workspace'] as Record<string, unknown>)['id']);
  expectStatus(
    await staff.client.put('/admin/ai/policies', {
      tenantId,
      workspaceId,
      enabled: true,
      allowedModelAliases: [ALIAS],
      defaultModelAlias: ALIAS,
      requestsPerMinute: 600,
      maxOutputTokens: 256,
      budgetPeriod: 'monthly',
      budgetLimitMinor: null,
      budgetCurrency: 'USD',
    }),
    200,
    'policy',
  );
  const issued = expectStatus(
    await staff.client.post('/admin/ai/keys', { tenantId, workspaceId, expiresInDays: null }),
    201,
    'key',
  );
  return { h, tenantId, workspaceId, userId: owner.userId, key: str(issued.body['secret']) };
}

async function complete(p: Provisioned, requestId: string): Promise<Reply> {
  const response = await p.h
    .http()
    .post(`${API}/ai/chat/completions`)
    .set({ 'x-ai-key': p.key, 'x-idempotency-key': requestId })
    .send({ model: ALIAS, messages: [{ role: 'user', content: 'What is two plus two?' }] });
  return { status: response.status, body: (response.body ?? {}) as Record<string, unknown> };
}

interface ReservationRow extends Record<string, unknown> {
  id: string;
  request_id: string;
  state: string;
  reserved_qty: string;
  final_qty: string | null;
  settled_at: Date | null;
}

async function reservations(
  p: Provisioned,
  where = 'true',
  params: unknown[] = [],
): Promise<ReservationRow[]> {
  return await p.h.sql<ReservationRow>(
    `select id, request_id, state, reserved_qty::text, final_qty::text, settled_at
       from usage_quota_reservations where tenant_id = $1 and ${where} order by created_at, id`,
    [p.tenantId, ...params],
    { userId: p.userId, tenantId: p.tenantId },
  );
}

/** A fresh one-day period in the year 2000s: no other row of any run can share it. */
function freshPeriod(): { start: Date; end: Date } {
  periodSeq += 2;
  const start = new Date(Date.UTC(2000, 0, 1) + periodSeq * DAY);
  return { start, end: new Date(start.getTime() + DAY) };
}

async function addUsage(p: Provisioned, at: Date, tokens: number): Promise<void> {
  if (tokens === 0) return;
  await runScoped(database, { userId: p.userId, tenantId: p.tenantId }, async (tx) => {
    await tx.query(
      `insert into ai_usage_events
         (request_id, tenant_id, workspace_id, actor_type, actor_id, model_alias, provider_type,
          upstream_model, prompt_tokens, completion_tokens, total_tokens, status, created_at)
       values ($1, $2, $3, 'user', $4, 'm', 'p', 'u', $5, 0, $5, 'success', $6)`,
      [`seed-${randomUUID()}`, p.tenantId, p.workspaceId, p.userId, tokens, at],
    );
  });
}

beforeAll(async () => {
  upstream = new StandInUpstream();
  await upstream.start();
  const common = {
    AI_GATEWAY_BASE_URL: upstream.baseUrl,
    AI_GATEWAY_MASTER_KEY: MASTER_KEY,
    AI_REQUEST_TIMEOUT_MS: '3000',
    AI_MAX_OUTPUT_TOKENS: '2048',
    AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '50',
  };
  on = await createAuthHarness({ ...common, BILLING_ENFORCEMENT: 'on' });
  off = await createAuthHarness({ ...common, BILLING_ENFORCEMENT: 'off' });
  migrationUrl = process.env['MIGRATION_DATABASE_URL'] ?? '';
  if (migrationUrl === '') throw new Error('MIGRATION_DATABASE_URL is required');

  database = on.app.get(DatabaseService);
  catalog = new PlanCatalogService(database, on.app.get(AuditService));
  quota = on.app.get(QuotaService, { strict: false });

  staffOn = await actor(on, 'staff-on', true);
  await seedStaff(staffOn.userId);
  staffOff = await actor(off, 'staff-off', true);
  await seedStaff(staffOff.userId);
  staffContext = {
    kind: 'platform',
    userId: staffOn.userId,
    platformRole: 'platform_super_admin',
    permissions: new Set(),
  } as unknown as PlatformContext;

  const provider = expectStatus(
    await staffOn.client.post('/admin/ai/providers', {
      providerType: PROVIDER,
      displayName: 'quota provider',
      gatewayProvider: 'litellm',
      credentialReference: 'env:QUOTA_API_KEY',
    }),
    201,
    'provider',
  );
  const model = expectStatus(
    await staffOn.client.post('/admin/ai/models', {
      alias: ALIAS,
      providerConfigId: str(provider.body['id']),
      upstreamModel: `openai/${ALIAS}`,
      enabled: true,
      features: ['chat'],
      maxOutputTokens: 4096,
    }),
    201,
    'model',
  );
  expectStatus(
    await staffOn.client.post(`/admin/ai/models/${str(model.body['id'])}/prices`, {
      currency: 'USD',
      inputPerMillionMinor: 15,
      outputPerMillionMinor: 60,
      minorUnitsPerMajor: 100,
      verified: true,
    }),
    201,
    'price',
  );
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
  upstream.reset(false);
});

afterAll(async () => {
  for (const id of planIds) {
    try {
      await catalog.archive(staffContext, id);
    } catch {
      // already archived
    }
  }
  await on?.close();
  await off?.close();
  await upstream?.stop();
}, 120_000);

const modelEntitlements = {
  'ai.enabled': true,
  'ai.allowed_models': [ALIAS],
  'workspace.max_count': 5,
};

describe('quota reservations (direct service)', () => {
  let direct: Provisioned;
  beforeAll(async () => {
    direct = await provision(
      on,
      staffOn,
      'direct',
      await publishedPlan({ ...modelEntitlements, 'ai.period_tokens': 1000 }),
    );
  }, 120_000);

  const base = () => ({
    tenantId: direct.tenantId,
    workspaceId: direct.workspaceId,
    userId: direct.userId,
  });

  it('Property 3: concurrent reservations never take usage past the limit', async () => {
    // **Property 3: Reservations never exceed the limit**
    // **Validates: Requirements 6.2, 6.3**
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          limit: fc.integer({ min: 1, max: 2000 }),
          existing: fc.integer({ min: 0, max: 2500 }),
          quantities: fc.array(fc.integer({ min: 1, max: 600 }), { minLength: 2, maxLength: 8 }),
        }),
        async ({ limit, existing, quantities }) => {
          const period = freshPeriod();
          await addUsage(direct, new Date(period.start.getTime() + 3_600_000), existing);
          const run = randomUUID();
          const outcomes = await Promise.allSettled(
            quantities.map((qty, i) =>
              quota.reserve({
                ...base(),
                requestId: `p3-${run}-${i}`,
                limit: BigInt(limit),
                periodStart: period.start,
                periodEnd: period.end,
                quantity: BigInt(qty),
              }),
            ),
          );
          let accepted = 0;
          outcomes.forEach((outcome, i) => {
            if (outcome.status === 'fulfilled') {
              accepted += quantities[i]!;
            } else {
              expect(outcome.reason).toBeInstanceOf(QuotaExceededError);
            }
          });
          expect(accepted + existing <= limit || accepted === 0).toBe(true);
          const stored = await reservations(direct, `period_start = $2 and period_end = $3`, [
            period.start,
            period.end,
          ]);
          expect(stored.reduce((sum, row) => sum + Number(row.reserved_qty), 0)).toBe(accepted);
        },
      ),
      { numRuns: 20 },
    );
  }, 180_000);

  it('Property 4: repeated reserve, settle and release for one request id are idempotent', async () => {
    // **Property 4: Reserve, settle and release are idempotent**
    // **Validates: Requirements 6.4, 6.6**
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('reserve', 'settle', 'release'), { minLength: 2, maxLength: 8 }),
        fc.integer({ min: 0, max: 5000 }),
        async (ops, actual) => {
          const period = freshPeriod();
          const requestId = `p4-${randomUUID()}`;
          let reservationId: string | null = null;
          const apply = async (op: string, amount: number = actual): Promise<void> => {
            if (op === 'reserve') {
              const result = await quota.reserve({
                ...base(),
                requestId,
                limit: 1_000_000n,
                periodStart: period.start,
                periodEnd: period.end,
                quantity: 100n,
              });
              if (reservationId !== null) expect(result.reservationId).toBe(reservationId);
              reservationId = result.reservationId;
              return;
            }
            const id = reservationId ?? randomUUID();
            if (op === 'settle')
              await quota.settle(direct.tenantId, direct.userId, id, BigInt(amount));
            else await quota.release(direct.tenantId, direct.userId, id, 'test');
          };
          const snapshot = async () => reservations(direct, 'request_id = $2', [requestId]);

          for (const op of ops) await apply(op);
          const first = await snapshot();
          expect(first.length).toBe(reservationId === null ? 0 : 1);

          // Model: the first settle or release issued after the reserve decides the final state.
          let expected = 'reserved';
          let seen = false;
          for (const op of ops) {
            if (op === 'reserve') seen = true;
            else if (seen && expected === 'reserved')
              expected = op === 'settle' ? 'settled' : 'released';
          }
          if (reservationId !== null) {
            expect(first[0]!.state).toBe(expected);
            if (expected === 'settled') expect(first[0]!.final_qty).toBe(String(actual));
            if (expected === 'released') expect(first[0]!.final_qty).toBe('0');
          }

          // Repeat the calls. A reservation still in `reserved` only gets repeated reserves (a repeated
          // settle would legitimately finish it); a final one gets every call, with a different amount.
          const replay = first[0]?.state === 'reserved' ? ['reserve', 'reserve'] : ops;
          for (const op of replay) await apply(op, actual + 1);
          expect(await snapshot()).toEqual(first);
        },
      ),
      { numRuns: 20 },
    );
  }, 180_000);

  it('a settled reservation cannot be changed or deleted by the runtime role', async () => {
    const period = freshPeriod();
    const requestId = `imm-${randomUUID()}`;
    const { reservationId } = await quota.reserve({
      ...base(),
      requestId,
      limit: 1_000_000n,
      periodStart: period.start,
      periodEnd: period.end,
      quantity: 50n,
    });
    await quota.settle(direct.tenantId, direct.userId, reservationId, 40n);
    const before = await reservations(direct, 'id = $2', [reservationId]);
    expect(before[0]).toMatchObject({ state: 'settled', final_qty: '40' });

    const scope = { userId: direct.userId, tenantId: direct.tenantId };
    const updated = await direct.h.sql(
      `update usage_quota_reservations
          set state = 'reserved', final_qty = 1, settled_at = null, reserved_qty = 1
        where id = $1 returning id`,
      [reservationId],
      scope,
    );
    expect(updated).toHaveLength(0);
    // 0017 revokes DELETE from the runtime role, so the statement is refused outright rather than
    // matching zero rows. Either way no row can be removed.
    await expect(
      direct.h.sql(
        `delete from usage_quota_reservations where id = $1 returning id`,
        [reservationId],
        scope,
      ),
    ).rejects.toThrow(/permission denied/u);
    expect(await reservations(direct, 'id = $2', [reservationId])).toEqual(before);
  });
});

describe('quota through the AI runtime', () => {
  it('refuses with QUOTA_EXCEEDED before any gateway call', async () => {
    // The policy caps output at 256, which is what is reserved; the plan allows only 100.
    const tenant = await provision(
      on,
      staffOn,
      'exceed',
      await publishedPlan({ ...modelEntitlements, 'ai.period_tokens': 100 }),
    );
    upstream.reset(false);
    const reply = await complete(tenant, `exceed-${randomUUID()}`);
    expect(reply.status).toBe(403);
    expect(errorCodeOf(reply)).toBe('QUOTA_EXCEEDED');
    expect(upstream.callCount).toBe(0);
    expect(await reservations(tenant)).toHaveLength(0);
  }, 120_000);

  it('releases the reservation when the provider fails, freeing the quota, and settles on success', async () => {
    // 300 holds one 256-token reservation but not two, so a leaked reservation would block the retry.
    const tenant = await provision(
      on,
      staffOn,
      'release',
      await publishedPlan({ ...modelEntitlements, 'ai.period_tokens': 300 }),
    );
    const failedId = `fail-${randomUUID()}`;
    upstream.reset(true);
    const failed = await complete(tenant, failedId);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(upstream.callCount).toBe(1);
    expect(await reservations(tenant, 'request_id = $2', [failedId])).toMatchObject([
      { state: 'released', final_qty: '0' },
    ]);

    upstream.reset(false);
    const okId = `ok-${randomUUID()}`;
    expectStatus(await complete(tenant, okId), 200, 'retry after failure');
    expect(await reservations(tenant, 'request_id = $2', [okId])).toMatchObject([
      { state: 'settled', final_qty: String(STAND_IN_TOTAL_TOKENS) },
    ]);
  }, 120_000);

  it('answers QUOTA_UNAVAILABLE without a gateway call when the quota store fails', async () => {
    const tenant = await provision(
      on,
      staffOn,
      'store',
      await publishedPlan({ ...modelEntitlements, 'ai.period_tokens': 5000 }),
    );
    // A real QuotaService over a database that cannot connect: its own error translation is what runs.
    const broken = new QuotaService({
      connect: () => Promise.reject(new Error('quota store down')),
    } as unknown as DatabaseService);
    vi.spyOn(quota, 'currentPeriod').mockImplementation((...args) => broken.currentPeriod(...args));
    vi.spyOn(quota, 'reserve').mockImplementation((params) => broken.reserve(params));

    upstream.reset(false);
    const reply = await complete(tenant, `store-${randomUUID()}`);
    expect(reply.status).toBe(503);
    expect(errorCodeOf(reply)).toBe('QUOTA_UNAVAILABLE');
    expect(upstream.callCount).toBe(0);
    expect(await reservations(tenant)).toHaveLength(0);
  }, 120_000);

  it('creates no reservation when enforcement is off or the plan has no token limit', async () => {
    const unlimited = await provision(
      on,
      staffOn,
      'nolimit',
      await publishedPlan(modelEntitlements),
    );
    expectStatus(await complete(unlimited, `nolimit-${randomUUID()}`), 200, 'plan without limit');
    expect(await reservations(unlimited)).toHaveLength(0);

    // Enforcement off: the plan limit is ignored entirely, even one far below the reservation.
    const flagOff = await provision(off, staffOff, 'flagoff', null);
    expectStatus(await complete(flagOff, `flagoff-${randomUUID()}`), 200, 'enforcement off');
    expect(await reservations(flagOff)).toHaveLength(0);
    expect(upstream.callCount).toBe(2);
  }, 120_000);
});
