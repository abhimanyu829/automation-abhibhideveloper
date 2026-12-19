/* eslint-disable @typescript-eslint/no-non-null-assertion -- fixtures assert shape right after creating it */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PlatformContext } from '../../src/authorization/contexts';
import { PlanCatalogService } from '../../src/billing/catalog';
import type { PublishedPrice } from '../../src/billing/provider/payment-provider';
import { ProviderError } from '../../src/billing/provider/provider.errors';
import { RazorpayProvider } from '../../src/billing/provider/razorpay.provider';
import type { AppConfig } from '../../src/config/parse-env';
import { DatabaseService } from '../../src/database/database.service';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Razorpay provider adapter contract.
 *
 * FIXTURE tests, NOT provider sandbox proof. The adapter talks to a local loopback HTTP
 * server that imitates the documented Razorpay response shapes. Nothing here proves the real
 * Razorpay sandbox accepts these requests: sandbox verification stays OWNER_BLOCKED_CREDENTIALS
 * until the owner supplies sandbox keys.
 *
 * The adapter's own test seam is used (constructor base-URL override, loopback http allowed
 * when environment is "test"), so no source file is changed and global fetch is not stubbed.
 * The plan-mapping test uses the real database with unique ids.
 *
 * Requirements: 6.1, 6.6-6.10, 14.6.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');
const KEY_ID = 'rzp_test_FIXTUREKEYID01';
const KEY_SECRET = 'fixture-secret-never-leak-0123456789';
const WEBHOOK_SECRET = 'fixture-webhook-secret-0123456789';
const BASIC = `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`;

function localEnv(name: string): string | undefined {
  if (process.env[name] !== undefined) return process.env[name];
  try {
    for (const line of readFileSync(join(REPO_ROOT, '.env'), 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#') || !trimmed.startsWith(`${name}=`)) continue;
      return trimmed
        .slice(name.length + 1)
        .trim()
        .replace(/^["']|["']$/gu, '');
    }
  } catch {
    // fall through
  }
  return undefined;
}

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}
type Handler = (req: Recorded, res: ServerResponse) => void | Promise<void>;

let server: Server;
let baseUrl: string;
let requests: Recorded[] = [];
let handler: Handler = (_req, res) => {
  res.statusCode = 500;
  res.end();
};

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

let testApp: TestApplication;
let database: DatabaseService;
let staff: PlatformContext;
let planId: string;
let price: PublishedPrice;
const suffix = String(Date.now()).slice(-9);

function configWith(overrides: {
  razorpay?: AppConfig['billing']['razorpay'];
  timeoutMs?: number;
}): AppConfig {
  const base = testApp.config;
  return {
    ...base,
    billing: {
      ...base.billing,
      razorpay:
        'razorpay' in overrides
          ? overrides.razorpay!
          : { keyId: KEY_ID, keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET },
      providerTimeoutMs: overrides.timeoutMs ?? 5000,
    },
  };
}

function makeProvider(config: AppConfig = configWith({})): RazorpayProvider {
  return new RazorpayProvider(config, database, baseUrl);
}

async function caught(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('expected a ProviderError but the call succeeded');
}

describe('Razorpay provider contract (fixtures, not sandbox proof)', () => {
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const recorded: Recorded = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: text === '' ? undefined : (JSON.parse(text) as unknown),
        };
        requests.push(recorded);
        void Promise.resolve(handler(recorded, res));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;

    const migrationUrl = localEnv('MIGRATION_DATABASE_URL');
    if (migrationUrl === undefined) {
      throw new Error('MIGRATION_DATABASE_URL is required to provision the staff fixture');
    }
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    const catalog = new PlanCatalogService(database, testApp.app.get(AuditService));

    const client = await database.connect();
    let staffUserId: string;
    try {
      const result = await client.query<{ id: string }>(
        `insert into users (email_normalized, email_display, status)
         values ($1, $1, 'active') returning id`,
        [`p8-provider-contract-${suffix}@example.test`],
      );
      staffUserId = result.rows[0]!.id;
    } finally {
      client.release();
    }
    const admin = new Pool({ connectionString: migrationUrl, max: 1 });
    try {
      await admin.query(
        `insert into platform_staff_memberships (user_id, role_id) values ($1, 'platform_super_admin')`,
        [staffUserId],
      );
    } finally {
      await admin.end();
    }
    staff = {
      kind: 'platform',
      userId: staffUserId,
      platformRole: 'platform_super_admin',
      permissions: new Set(),
    } as unknown as PlatformContext;

    const draft = await catalog.createDraft(staff, {
      slug: `p8-contract-${suffix}`,
      name: 'Contract Plan',
      prices: [{ interval: 'monthly', currency: 'INR', amountMinor: '49900' }],
      entitlements: { 'workspace.max_count': 3 },
    });
    planId = draft.id;
    const published = await catalog.publish(staff, planId, draft.versions[0]!.id);
    price = {
      priceId: published.versions[0]!.prices[0]!.id,
      planName: 'Contract Plan',
      interval: 'monthly',
      currency: 'INR',
      amountMinor: '49900',
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await new PlanCatalogService(database, testApp.app.get(AuditService)).archive(staff, planId);
    } catch {
      // best effort: the plan must not stay purchasable
    }
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    await testApp?.close();
  }, 120_000);

  beforeEach(() => {
    requests = [];
    handler = (_req, res) => reply(res, 500, {});
  });

  it('reports not_configured without credentials and makes no network call', async () => {
    const provider = makeProvider(configWith({ razorpay: null }));
    expect(provider.status).toBe('not_configured');
    expect((await caught(provider.ensureProviderPlan(price))).code).toBe('not_configured');
    expect((await caught(provider.fetchSubscription('sub_AAAAAA123456'))).code).toBe(
      'not_configured',
    );
    expect(requests).toHaveLength(0);
    expect(makeProvider().status).toBe('configured');
  });

  it('creates a plan with Basic auth and the documented request shape', async () => {
    handler = (_req, res) => reply(res, 200, { id: `plan_Fix${suffix}` });
    const unique: PublishedPrice = { ...price, priceId: price.priceId };
    // Use a fresh provider-side price only if none is mapped yet; otherwise the mapping is reused.
    const result = await makeProvider().ensureProviderPlan(unique);
    expect(result.providerPlanId).toMatch(/^plan_[A-Za-z0-9]{6,40}$/u);
    const [call] = requests;
    expect(call).toBeDefined();
    expect(call!.method).toBe('POST');
    expect(call!.url).toBe('/v1/plans');
    expect(call!.headers.authorization).toBe(BASIC);
    expect(call!.headers['content-type']).toBe('application/json');
    expect(call!.body).toEqual({
      period: 'monthly',
      interval: 1,
      item: { name: 'Contract Plan', amount: 49900, currency: 'INR' },
      notes: { price_id: price.priceId },
    });
  });

  it('creates a subscription with notes.checkout_id, plan_id and total_count', async () => {
    handler = (_req, res) =>
      reply(res, 200, { id: 'sub_FixtureSub0001', short_url: 'https://rzp.io/i/fixture' });
    const checkoutId = `checkout-${suffix}`;
    const monthly = await makeProvider().createCheckout({
      providerPlanId: 'plan_FixtureCreate01',
      checkoutId,
      interval: 'monthly',
    });
    expect(monthly).toEqual({
      providerSubscriptionId: 'sub_FixtureSub0001',
      hostedUrl: 'https://rzp.io/i/fixture',
    });
    await makeProvider().createCheckout({
      providerPlanId: 'plan_FixtureCreate01',
      checkoutId,
      interval: 'annual',
    });
    expect(requests.map((r) => [r.method, r.url, r.headers.authorization])).toEqual([
      ['POST', '/v1/subscriptions', BASIC],
      ['POST', '/v1/subscriptions', BASIC],
    ]);
    expect(requests[0]!.body).toEqual({
      plan_id: 'plan_FixtureCreate01',
      total_count: 1200,
      quantity: 1,
      customer_notify: true,
      notes: { checkout_id: checkoutId },
    });
    expect((requests[1]!.body as { total_count: number }).total_count).toBe(100);
  });

  it('rejects a non-https hosted URL from the provider', async () => {
    handler = (_req, res) =>
      reply(res, 200, { id: 'sub_FixtureSub0001', short_url: 'http://rzp.io/i/x' });
    const error = await caught(
      makeProvider().createCheckout({
        providerPlanId: 'plan_FixtureCreate01',
        checkoutId: 'c1',
        interval: 'monthly',
      }),
    );
    expect(error.code).toBe('unexpected_response');
  });

  it.each([
    [true, 'cancelled'],
    [false, 'cancelled'],
  ] as const)('cancels with cancel_at_cycle_end=%s', async (atCycleEnd, status) => {
    handler = (_req, res) =>
      reply(res, 200, {
        id: 'sub_FixtureSub0001',
        status,
        paid_count: 2,
        current_start: 1,
        current_end: 2,
      });
    const snapshot = await makeProvider().cancelSubscription('sub_FixtureSub0001', atCycleEnd);
    expect(snapshot.status).toBe('cancelled');
    const [call] = requests;
    expect(call!.method).toBe('POST');
    expect(call!.url).toBe('/v1/subscriptions/sub_FixtureSub0001/cancel');
    expect(call!.headers.authorization).toBe(BASIC);
    expect(call!.body).toEqual({ cancel_at_cycle_end: atCycleEnd });
  });

  it('maps a fetched subscription to a snapshot', async () => {
    handler = (_req, res) =>
      reply(res, 200, {
        id: 'sub_FixtureSub0001',
        status: 'active',
        current_start: 1_700_000_000,
        current_end: 1_702_592_000,
        paid_count: 3,
        ignored_field: 'x',
      });
    const snapshot = await makeProvider().fetchSubscription('sub_FixtureSub0001');
    expect(snapshot).toEqual({
      providerSubscriptionId: 'sub_FixtureSub0001',
      status: 'active',
      currentStartEpochS: 1_700_000_000,
      currentEndEpochS: 1_702_592_000,
      paidCount: 3,
    });
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('/v1/subscriptions/sub_FixtureSub0001');
    expect(requests[0]!.headers.authorization).toBe(BASIC);
    expect(requests[0]!.body).toBeUndefined();

    handler = (_req, res) => reply(res, 200, { id: 'sub_FixtureSub0001', status: 'created' });
    expect(await makeProvider().fetchSubscription('sub_FixtureSub0001')).toMatchObject({
      status: 'created',
      currentStartEpochS: null,
      currentEndEpochS: null,
      paidCount: 0,
    });

    handler = (_req, res) => reply(res, 200, { id: 'sub_FixtureSub0001', status: 'bogus' });
    expect((await caught(makeProvider().fetchSubscription('sub_FixtureSub0001'))).code).toBe(
      'unexpected_response',
    );
  });

  it('refuses a malformed subscription id before any request (no path injection)', async () => {
    const error = await caught(makeProvider().fetchSubscription('sub_x/../../plans'));
    expect(error.code).toBe('request_rejected');
    expect(requests).toHaveLength(0);
  });

  it('maps a request that exceeds the timeout to ProviderError timeout', async () => {
    handler = () => {
      // never respond
    };
    const provider = makeProvider(configWith({ timeoutMs: 150 }));
    const error = await caught(provider.fetchSubscription('sub_FixtureSub0001'));
    expect(error.code).toBe('timeout');
    expect(error.message).not.toContain(KEY_SECRET);
    server.closeAllConnections();
  });

  it('maps 401 to credentials_rejected with no credential in any rendering', async () => {
    handler = (_req, res) =>
      reply(res, 401, { error: { description: `bad key ${KEY_ID}:${KEY_SECRET}` } });
    const error = await caught(makeProvider().fetchSubscription('sub_FixtureSub0001'));
    expect(error.code).toBe('credentials_rejected');
    expect(error.httpStatus).toBe(401);
    const rendered = [
      error.message,
      error.stack ?? '',
      String(error),
      JSON.stringify(error),
      inspect(error, { depth: 5 }),
    ].join('\n');
    for (const secret of [
      KEY_SECRET,
      KEY_ID,
      BASIC,
      Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64'),
    ]) {
      expect(rendered).not.toContain(secret);
    }
    expect(error.cause).toBeUndefined();
  });

  it.each([
    [403, 'credentials_rejected'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [400, 'request_rejected'],
    [502, 'unavailable'],
  ] as const)('maps HTTP %i to %s', async (status, code) => {
    handler = (_req, res) => reply(res, status, { error: 'x' });
    expect((await caught(makeProvider().fetchSubscription('sub_FixtureSub0001'))).code).toBe(code);
  });

  it('concurrent ensureProviderPlan creates exactly one provider plan and one mapping row', async () => {
    // A fresh published price so the mapping is empty at the start of this test.
    const catalog = new PlanCatalogService(database, testApp.app.get(AuditService));
    const draft = await catalog.createDraft(staff, {
      slug: `p8-contract-conc-${suffix}`,
      name: 'Concurrent Plan',
      prices: [{ interval: 'annual', currency: 'INR', amountMinor: '499000' }],
      entitlements: { 'workspace.max_count': 1 },
    });
    try {
      const published = await catalog.publish(staff, draft.id, draft.versions[0]!.id);
      const concurrentPrice: PublishedPrice = {
        priceId: published.versions[0]!.prices[0]!.id,
        planName: 'Concurrent Plan',
        interval: 'annual',
        currency: 'INR',
        amountMinor: '499000',
      };
      let planCreates = 0;
      handler = async (req, res) => {
        if (req.method === 'POST' && req.url === '/v1/plans') {
          planCreates += 1;
          await new Promise((ok) => setTimeout(ok, 200));
          reply(res, 200, { id: `plan_Conc${suffix}` });
          return;
        }
        reply(res, 404, {});
      };

      const provider = makeProvider();
      const results = await Promise.all(
        Array.from({ length: 6 }, () => provider.ensureProviderPlan(concurrentPrice)),
      );

      expect(new Set(results.map((r) => r.providerPlanId))).toEqual(
        new Set([`plan_Conc${suffix}`]),
      );
      expect(planCreates).toBe(1);
      expect(requests.filter((r) => r.url === '/v1/plans')).toHaveLength(1);
      expect(requests[0]!.body).toMatchObject({ period: 'yearly', item: { amount: 499000 } });

      const client = await database.connect();
      try {
        const rows = await client.query<{ provider: string; provider_plan_id: string }>(
          `select provider, provider_plan_id from billing_provider_plans where price_id = $1`,
          [concurrentPrice.priceId],
        );
        expect(rows.rows).toEqual([
          { provider: 'razorpay', provider_plan_id: `plan_Conc${suffix}` },
        ]);
      } finally {
        client.release();
      }

      // A later call reuses the mapping without calling the provider.
      requests = [];
      await provider.ensureProviderPlan(concurrentPrice);
      expect(requests).toHaveLength(0);
    } finally {
      await catalog.archive(staff, draft.id).catch(() => undefined);
    }
  });
});
