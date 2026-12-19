import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_ERROR_CODES, REQUEST_ID_HEADER, apiErrorEnvelopeSchema } from '@saas/contracts';
import {
  assertNoSecretsInText,
  startTestApplication,
  type TestApplication,
} from '../helpers/test-app';

let app: TestApplication;

beforeAll(async () => {
  app = await startTestApplication();
});

afterAll(async () => {
  await app.close();
});

describe('CORS allowlist (P1-API)', () => {
  it('P1-API-009 an allowed origin receives the expected CORS headers', async () => {
    const allowedOrigin = app.config.api.allowedOrigins[0];
    expect(allowedOrigin).toBeDefined();

    const response = await app
      .http()
      .get('/api/v1/health/live')
      .set('Origin', allowedOrigin ?? '')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBe(allowedOrigin);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toContain(REQUEST_ID_HEADER);
  });

  it('P1-API-009 a preflight from an allowed origin is answered', async () => {
    const allowedOrigin = app.config.api.allowedOrigins[0] ?? '';

    const response = await app
      .http()
      .options('/api/v1/health/live')
      .set('Origin', allowedOrigin)
      .set('Access-Control-Request-Method', 'GET')
      .expect(204);

    expect(response.headers['access-control-allow-origin']).toBe(allowedOrigin);
    expect(response.headers['access-control-allow-methods']).toContain('GET');
  });

  it('P1-API-010 an unapproved origin receives no permissive CORS access', async () => {
    const response = await app
      .http()
      .get('/api/v1/health/live')
      .set('Origin', 'https://evil.example')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('P1-API-010 an unapproved origin preflight is not granted access', async () => {
    const response = await app
      .http()
      .options('/api/v1/health/live')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'GET');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('request correlation (P1-API, P1-OBS)', () => {
  it('P1-API-011 generates a request id when the client supplies none', async () => {
    const response = await app.http().get('/api/v1/health/live').expect(200);

    const requestId = response.headers[REQUEST_ID_HEADER];
    expect(typeof requestId).toBe('string');
    expect(requestId?.length).toBeGreaterThan(8);
  });

  it('P1-API-012 propagates a valid request id to the response header and the logs', async () => {
    const inbound = 'integration-trace-0001';

    const response = await app
      .http()
      .get('/api/v1/health/live')
      .set(REQUEST_ID_HEADER, inbound)
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe(inbound);

    // Health probes are logged at `debug` so platform polling does not dominate
    // production logs, so success-path correlation is proven on a build that
    // enables debug logging.
    const verbose = await startTestApplication({ ENABLE_API_DOCS: 'false', LOG_LEVEL: 'debug' });
    let completed: Record<string, unknown> | undefined;
    try {
      const debugInbound = 'integration-trace-0002';
      await verbose
        .http()
        .get('/api/v1/health/live')
        .set(REQUEST_ID_HEADER, debugInbound)
        .expect(200);

      completed = verbose.logs
        .lines()
        .find((line) => line['requestId'] === debugInbound && line['msg'] === 'request completed');
    } finally {
      await verbose.close();
    }

    expect(completed, 'no completion log line carried the inbound request id').toBeDefined();
    expect(completed?.['statusCode']).toBe(200);
    expect(completed?.['method']).toBe('GET');

    // A rejected request must be correlated at the default level, where 4xx is
    // logged as a warning.
    const missing = 'integration-trace-0003';
    await app.http().get('/api/v1/does-not-exist').set(REQUEST_ID_HEADER, missing).expect(404);
    const correlated = app.logs.lines().filter((line) => line['requestId'] === missing);
    expect(correlated.length).toBeGreaterThan(0);
  });

  it('P1-API-013 replaces a malformed or oversized inbound request id', async () => {
    const malformed = await app
      .http()
      .get('/api/v1/health/live')
      .set(REQUEST_ID_HEADER, 'not a valid id')
      .expect(200);

    expect(malformed.headers[REQUEST_ID_HEADER]).not.toBe('not a valid id');

    const oversized = await app
      .http()
      .get('/api/v1/health/live')
      .set(REQUEST_ID_HEADER, 'a'.repeat(300))
      .expect(200);

    expect(oversized.headers[REQUEST_ID_HEADER]).not.toBe('a'.repeat(300));
    expect(String(oversized.headers[REQUEST_ID_HEADER]).length).toBeLessThanOrEqual(128);
  });

  it('P1-OBS-007 error responses still carry the request id, in the header and the envelope', async () => {
    const response = await app.http().get('/api/v1/health/ready?deps=nope').expect(400);

    const envelope = apiErrorEnvelopeSchema.parse(response.body);
    expect(envelope.error.requestId).toBe(response.headers[REQUEST_ID_HEADER]);
  });

  it('P1-OBS-006 log lines carry service and environment metadata', async () => {
    await app.http().get('/api/v1/health/live').expect(200);

    const line =
      app.logs.lines().find((entry) => entry['msg'] === 'API listening') ?? app.logs.lines()[0];
    expect(line).toBeDefined();
    expect(line?.['service']).toBe('saas-api');
    expect(line?.['environment']).toBe(app.config.environment);
    expect(typeof line?.['time']).toBe('string');
  });

  it('P1-OBS-008 no credential value ever reaches the log stream', () => {
    assertNoSecretsInText(app.logs.text());
  });

  it('P1-DB-015 database URL credentials never appear in logs', () => {
    const logs = app.logs.text();
    expect(logs).not.toContain('postgres://');
    expect(logs).not.toContain('redis://');
    expect(logs).not.toContain(':55832');
  });

  it('P1-RED-008 Redis errors never expose credentials or connection URLs', () => {
    const logs = app.logs.text();
    expect(logs).not.toContain('saas_redis_local_dev_pw');
    expect(logs).not.toContain('redis://:');
  });
});

describe('payload and error handling (P1-API)', () => {
  it('P1-API-006 rejects an oversized payload with 413 and a stable code', async () => {
    const oversized = 'x'.repeat(app.config.http.bodyLimitBytes + 1024);

    const response = await app
      .http()
      .post('/api/v1/health/live')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ payload: oversized }));

    expect(response.status).toBe(413);
    const envelope = apiErrorEnvelopeSchema.parse(response.body);
    expect(API_ERROR_CODES).toContain(envelope.error.code);
    expect(envelope.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('P1-API-005 rejects malformed JSON with a validation error instead of a crash', async () => {
    const response = await app
      .http()
      .post('/api/v1/health/live')
      .set('Content-Type', 'application/json')
      .send('{"unterminated": ');

    expect(response.status).toBe(400);
    const envelope = apiErrorEnvelopeSchema.parse(response.body);
    expect(envelope.error.code).toBe('VALIDATION_ERROR');
  });

  it('P1-API-008 error responses never include a stack trace', async () => {
    const response = await app.http().get('/api/v1/health/ready?deps=bogus').expect(400);
    const body = JSON.stringify(response.body);

    expect(body).not.toMatch(/at\s+\w+\s+\(/);
    expect(body).not.toContain('node_modules');
    expect(body).not.toContain('parse-env');
  });
});

describe('HTTP hardening headers (P1-API)', () => {
  it('P1-API-016 sends the baseline security headers', async () => {
    const response = await app.http().get('/api/v1/health/live').expect(200);

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('P1-API-016 omits HSTS on a plain-HTTP deployment', async () => {
    const response = await app.http().get('/api/v1/health/live').expect(200);

    // HSTS is only safe once the deployment is known to serve HTTPS.
    expect(response.headers['strict-transport-security']).toBeUndefined();
  });
});

describe('OpenAPI document (P1-API)', () => {
  it('P1-API-015 generates a document that matches the implemented endpoints', async () => {
    const response = await app.http().get('/api/v1/docs-json').expect(200);

    const paths = Object.keys(response.body.paths ?? {});
    expect(paths).toEqual(
      expect.arrayContaining([
        '/api/v1/health/live',
        '/api/v1/health/ready',
        '/api/v1/health/diagnostics',
      ]),
    );
    expect(response.body.info.title).toBe('SaaS Platform API');
    expect(response.body.info.version).toBe(app.config.version);
    // Only namespaces that are actually implemented may be advertised. Phase 1 shipped
    // `health`; Phase 4 adds customer identity under `auth` and the tenant, workspace and
    // invitation trees that identity authorizes. Anything else appearing here means a module
    // was mounted without being reviewed, which is what this check exists to catch — so the
    // allowlist is deliberately explicit rather than a "not empty" test.
    const advertisedNamespaces = [
      '/api/v1/health',
      '/api/v1/auth',
      '/api/v1/tenants',
      '/api/v1/workspaces',
      '/api/v1/invitations',
      '/api/v1/templates',
      '/api/v1/admin/templates',
      // Phase 7 mounts the AI control plane (`admin/ai`) and the one completion surface (`ai`).
      '/api/v1/ai',
      '/api/v1/admin/ai',
      // Phase 8 mounts billing: plans, checkout, subscription reads, webhooks and staff views.
      '/api/v1/billing',
      '/api/v1/admin/billing',
      // Phase 10 mounts usage summaries for customers and staff.
      '/api/v1/usage',
      '/api/v1/admin/usage',
    ];
    for (const path of paths) {
      expect(advertisedNamespaces.some((prefix) => path.startsWith(prefix))).toBe(true);
    }
  });

  it('P8-BILL no plan-change, upgrade, downgrade or proration route is advertised', async () => {
    const response = await app.http().get('/api/v1/docs-json').expect(200);
    const billingPaths = Object.keys(response.body.paths ?? {}).filter((path) =>
      path.includes('/billing'),
    );
    expect(billingPaths.length).toBeGreaterThan(0);
    for (const path of billingPaths) {
      expect(path).not.toMatch(/plan-change|change-plan|upgrade|downgrade|proration|prorate/i);
    }
  });

  it('P1-API-015 serves the documentation UI', async () => {
    const response = await app.http().get('/api/v1/docs').expect(200);

    expect(String(response.text)).toContain('swagger');
  });
});
