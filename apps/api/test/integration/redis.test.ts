import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CacheService } from '../../src/cache/cache.service';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

let app: TestApplication;
let cache: CacheService;

beforeAll(async () => {
  app = await startTestApplication();
  cache = app.app.get(CacheService);
});

afterAll(async () => {
  await app.close();
});

describe('Redis connectivity (P1-RED)', () => {
  it('P1-RED-001 connects to the configured SaaS Redis instance', async () => {
    const probe = await cache.probe();

    expect(probe.ok).toBe(true);
    expect(probe.message).toBeNull();
    expect(typeof probe.latencyMs).toBe('number');
  });

  it('P1-RED-005 the SaaS key prefix is applied to every key', async () => {
    expect(app.config.redis.keyPrefix).toBe('saas:');
    expect(cache.getClient().options.keyPrefix).toBe('saas:');
  });

  it('P1-RED-005 keys written through the client live under the SaaS namespace', async () => {
    const logicalKey = `integration:${Date.now()}`;
    const client = cache.getClient();
    // The client fails fast instead of queueing, so direct use must wait for the
    // handshake — the same contract a future queue module has to honour.
    await cache.ready();

    await client.set(logicalKey, 'value-from-integration-test', 'EX', 30);
    expect(await client.get(logicalKey)).toBe('value-from-integration-test');

    // A second client WITHOUT the prefix proves the physical key is namespaced.
    const raw = new Redis(app.config.redis.url, { lazyConnect: true, maxRetriesPerRequest: 1 });
    try {
      await raw.connect();
      const exists = await raw.exists(`saas:${logicalKey}`);
      expect(exists).toBe(1);
      const prefixedKeys = await raw.keys('saas:integration:*');
      expect(prefixedKeys.length).toBeGreaterThan(0);
    } finally {
      raw.disconnect();
    }

    await client.del(logicalKey);
  });

  it('P1-RED-005 the instance is configured as a cache, not a durable store', async () => {
    const client = cache.getClient();
    await cache.ready();

    // CONFIG GET replies with a flat [name, value] pair, so the value is index 1.
    const [, appendOnly] = (await client.config('GET', 'appendonly')) as string[];
    const [, policy] = (await client.config('GET', 'maxmemory-policy')) as string[];

    expect(appendOnly).toBe('no');
    expect(policy).toBe('noeviction');
  });
});

describe('Redis failure modes (P1-RED)', () => {
  it('P1-RED-002 invalid credentials fail safely without exposing the secret', async () => {
    const broken = await startTestApplication({
      REDIS_URL: 'redis://:definitely-wrong-password@127.0.0.1:56379',
      REDIS_MAX_RETRIES: '0',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const brokenCache = broken.app.get(CacheService);
      const probe = await brokenCache.probe();

      expect(probe.ok).toBe(false);
      expect(typeof probe.message).toBe('string');
      expect(probe.message).not.toContain('definitely-wrong-password');
      expect(broken.logs.text()).not.toContain('definitely-wrong-password');
      expect(broken.logs.text()).not.toContain('redis://');
    } finally {
      await broken.close();
    }
  });

  it('P1-RED-003 an unavailable Redis is reflected in readiness', async () => {
    const broken = await startTestApplication({
      REDIS_URL: 'redis://127.0.0.1:1',
      REDIS_MAX_RETRIES: '0',
      REDIS_CONNECT_TIMEOUT_MS: '500',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const response = await broken.http().get('/api/v1/health/ready?deps=redis').expect(503);

      expect(response.body.status).toBe('not_ready');
      expect(response.body.dependencies[0].name).toBe('redis');
      expect(response.body.dependencies[0].status).toBe('error');
      expect(JSON.stringify(response.body)).not.toContain('127.0.0.1');
    } finally {
      await broken.close();
    }
  });

  it('P1-RED-004 connection attempts honour the timeout and bounded retry budget', async () => {
    const startedAt = Date.now();
    const broken = await startTestApplication({
      REDIS_URL: 'redis://127.0.0.1:1',
      REDIS_MAX_RETRIES: '1',
      REDIS_CONNECT_TIMEOUT_MS: '500',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const brokenCache = broken.app.get(CacheService);
      const probe = await brokenCache.probe(2_000);
      expect(probe.ok).toBe(false);

      // A bounded retry policy plus a probe timeout keeps the failure fast
      // instead of retrying forever.
      expect(Date.now() - startedAt).toBeLessThan(20_000);

      const retryAttempts = broken.logs
        .lines()
        .filter((line) => line['msg'] === 'Redis client error');
      expect(retryAttempts.length).toBeLessThan(12);
    } finally {
      await broken.close();
    }
  });
});

describe('Redis lifecycle (P1-RED)', () => {
  it('P1-RED-007 graceful shutdown closes the Redis connection', async () => {
    const disposable = await startTestApplication({ ENABLE_API_DOCS: 'false' });
    const disposableCache = disposable.app.get(CacheService);

    expect((await disposableCache.probe()).ok).toBe(true);
    await disposable.close();

    expect(['end', 'close']).toContain(disposableCache.getClient().status);
    expect((await disposableCache.probe()).ok).toBe(false);
  });
});
