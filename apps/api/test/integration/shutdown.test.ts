import { describe, expect, it } from 'vitest';
import { CacheService } from '../../src/cache/cache.service';
import { DatabaseService } from '../../src/database/database.service';
import { startTestApplication } from '../helpers/test-app';

describe('graceful shutdown (P1-API, P1-RED, P1-DB)', () => {
  it('P1-API-014 closing the application releases every dependency connection', async () => {
    const app = await startTestApplication({ ENABLE_API_DOCS: 'false' });
    const database = app.app.get(DatabaseService);
    const cache = app.app.get(CacheService);

    expect((await database.probe()).ok).toBe(true);
    expect((await cache.probe()).ok).toBe(true);

    await app.close();

    // The pool is ended and the Redis socket is closed: an in-flight request
    // cannot silently keep using a connection the process has released.
    expect((await database.probe()).ok).toBe(false);
    expect(['end', 'close']).toContain(cache.getClient().status);
  });

  it('P1-API-014 shutdown is idempotent and does not throw when called twice', async () => {
    const app = await startTestApplication({ ENABLE_API_DOCS: 'false' });

    await app.close();
    await expect(app.close()).resolves.toBeUndefined();
  });
});
