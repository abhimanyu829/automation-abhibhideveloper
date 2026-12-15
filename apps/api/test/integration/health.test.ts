import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEPENDENCY_NAMES,
  apiErrorEnvelopeSchema,
  livenessResponseSchema,
  readinessResponseSchema,
} from '@saas/contracts';
import { ConfigurationError, parseEnvironment } from '../../src/config/parse-env';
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

describe('backend startup (P1-API)', () => {
  it('P1-API-001 starts with a valid configuration and serves liveness', async () => {
    const response = await app.http().get('/api/v1/health/live').expect(200);

    const parsed = livenessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('ok');
    expect(parsed.service).toBe('saas-api');
    expect(parsed.environment).toBe(app.config.environment);
    expect(parsed.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('P1-API-002 refuses to start when mandatory configuration is invalid', async () => {
    expect(() => parseEnvironment({})).toThrow(ConfigurationError);

    try {
      parseEnvironment({});
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).not.toMatch(/postgres:\/\//);
    }
  });

  it('P1-API-003 applies the /api/v1 prefix consistently', async () => {
    await app.http().get('/api/v1/health/live').expect(200);
    // The same route without the version prefix must not exist.
    await app.http().get('/health/live').expect(404);
  });

  it('P1-API-004 returns the documented not-found envelope for an unknown route', async () => {
    const response = await app.http().get('/api/v1/definitely-not-a-route').expect(404);

    const envelope = apiErrorEnvelopeSchema.parse(response.body);
    expect(envelope.error.code).toBe('NOT_FOUND');
    expect(envelope.error.requestId).toBe(response.headers['x-request-id']);
  });

  it('P1-API-005 returns a safe validation error with field detail', async () => {
    const response = await app.http().get('/api/v1/health/ready?deps=mysql').expect(400);

    const envelope = apiErrorEnvelopeSchema.parse(response.body);
    expect(envelope.error.code).toBe('VALIDATION_ERROR');
    expect(envelope.error.details?.[0]?.path).toBe('deps');
    expect(envelope.error.message).not.toMatch(/at .*\.ts:\d+/);
  });
});

describe('health and readiness semantics (P1-OBS)', () => {
  it('P1-OBS-001 liveness succeeds while the process is healthy', async () => {
    const response = await app.http().get('/api/v1/health/live').expect(200);

    expect(response.body.status).toBe('ok');
    expect(Array.isArray(response.body.dependencies)).toBe(false);
  });

  it('P1-OBS-003 readiness succeeds when every required dependency is reachable', async () => {
    const response = await app.http().get('/api/v1/health/ready').expect(200);

    const parsed = readinessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('ready');
    expect(parsed.dependencies.map((dependency) => dependency.name)).toEqual([...DEPENDENCY_NAMES]);
    for (const dependency of parsed.dependencies) {
      expect(dependency.status, `${dependency.name} should be healthy`).toBe('ok');
      expect(typeof dependency.latencyMs).toBe('number');
    }
  });

  it('P1-OBS-005 dependency probes report a bounded latency and no error detail on success', async () => {
    const startedAt = Date.now();
    const response = await app.http().get('/api/v1/health/ready').expect(200);
    const elapsed = Date.now() - startedAt;

    // The whole readiness call must stay well inside the probe timeout budget.
    expect(elapsed).toBeLessThan(10_000);
    for (const dependency of response.body.dependencies as { message: unknown }[]) {
      expect(dependency.message).toBeNull();
    }
  });

  it('P1-OBS-009 public responses never disclose topology or credentials', async () => {
    const live = await app.http().get('/api/v1/health/live').expect(200);
    const ready = await app.http().get('/api/v1/health/ready').expect(200);
    const combined = JSON.stringify([live.body, ready.body]);

    expect(combined).not.toContain('55832');
    expect(combined).not.toContain('56379');
    expect(combined).not.toContain('127.0.0.1');
    expect(combined).not.toContain('redis://');
    expect(combined).not.toContain('postgres');
    assertNoSecretsInText(combined);
  });

  it('P1-API-007 the readiness subset filter probes only the requested dependency', async () => {
    const response = await app.http().get('/api/v1/health/ready?deps=redis').expect(200);

    expect(response.body.dependencies).toHaveLength(1);
    expect(response.body.dependencies[0].name).toBe('redis');
  });
});

describe('dependency outage behaviour (P1-OBS, P1-DB, P1-RED, P1-STO)', () => {
  let degraded: TestApplication;

  beforeAll(async () => {
    // Point object storage at a closed port and disable bucket auto-creation so
    // startup itself succeeds while the dependency is genuinely unreachable.
    degraded = await startTestApplication({
      STORAGE_ENDPOINT: 'http://127.0.0.1:1',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
  });

  afterAll(async () => {
    await degraded.close();
  });

  it('P1-OBS-002 liveness still succeeds while a dependency is unavailable', async () => {
    const response = await degraded.http().get('/api/v1/health/live').expect(200);

    expect(response.body.status).toBe('ok');
  });

  it('P1-OBS-004 readiness fails (503) when a required dependency is unavailable', async () => {
    const response = await degraded.http().get('/api/v1/health/ready').expect(503);

    const parsed = readinessResponseSchema.parse(response.body);
    expect(parsed.status).toBe('not_ready');
    const storage = parsed.dependencies.find((dependency) => dependency.name === 'storage');
    expect(storage?.status).toBe('error');
    // The reason is a sanitized code, never a host, port, or credential.
    expect(typeof storage?.message).toBe('string');
    expect(storage?.message).not.toContain('127.0.0.1');
    assertNoSecretsInText(JSON.stringify(response.body));
  });

  it('P1-DB-003 a single dependency can be probed in isolation through the readiness contract', async () => {
    const response = await degraded.http().get('/api/v1/health/ready?deps=database').expect(200);

    // The database is healthy here; the point of this case is that a single
    // dependency can be probed in isolation and reports its own latency.
    expect(response.body.dependencies).toHaveLength(1);
    expect(response.body.dependencies[0].status).toBe('ok');
  });
});

describe('diagnostics endpoint (P1-OBS, P1-API)', () => {
  it('P1-API-006 diagnostics are not advertised when disabled', async () => {
    const disabled = await startTestApplication({
      ENABLE_DIAGNOSTICS: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const response = await disabled.http().get('/api/v1/health/diagnostics').expect(404);
      const envelope = apiErrorEnvelopeSchema.parse(response.body);
      expect(envelope.error.code).toBe('NOT_FOUND');
    } finally {
      await disabled.close();
    }
  });

  it('P1-OBS-009 diagnostics stay sanitized when explicitly enabled', async () => {
    const enabled = await startTestApplication({
      ENABLE_DIAGNOSTICS: 'true',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const response = await enabled.http().get('/api/v1/health/diagnostics').expect(200);
      const body = JSON.stringify(response.body);

      expect(response.body.config.databaseTls).toBe(false);
      expect(response.body.config.storageBucketConfigured).toBe(true);
      expect(typeof response.body.metrics.httpRequestsTotal).toBe('number');

      // No hosts, ports, URLs, credentials, or bucket names.
      expect(body).not.toContain('55832');
      expect(body).not.toContain('127.0.0.1');
      expect(body).not.toContain('saas-local-private');
      assertNoSecretsInText(body);
    } finally {
      await enabled.close();
    }
  });
});
