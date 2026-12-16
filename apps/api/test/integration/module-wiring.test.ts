import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * The Phase 4 route trees must be mounted by the *production* composition, not only by a test
 * that injects them through `bootstrap`'s `extraModules` seam.
 *
 * This suite deliberately passes NO `extraModules`. Before the fix, `TenancyModule` and
 * `InvitationsModule` were imported only by `tenancy.test.ts` / an invitations suite, so every
 * tenant, workspace and invitation route 404'd in a real server while the integration suite
 * stayed green — the tests were exercising a module graph production never built. A green suite
 * cannot detect that, which is exactly why this assertion exists.
 *
 * The status is not the point; *not 404* is. A 401/403 proves a handler matched and refused,
 * which is what a mounted-but-protected route does. A 404 proves nothing is mounted there.
 */
describe('production module wiring', () => {
  let application: TestApplication;

  beforeAll(async () => {
    application = await startTestApplication({});
  }, 180_000);

  afterAll(async () => {
    const app: INestApplication = application.app;
    await app.close();
  });

  /**
   * Both the bare and the prefixed path are tried so the assertion does not depend on knowing
   * the global prefix: whichever one is real must produce a non-404.
   */
  async function mounted(path: string): Promise<boolean> {
    const response = await request(application.app.getHttpServer()).get(path);
    return response.status !== 404;
  }

  it('mounts the tenant route tree without a test injecting it', async () => {
    const bare = await mounted('/tenants');
    const prefixed = await mounted('/api/v1/tenants');
    expect(bare || prefixed).toBe(true);
  });

  it('mounts the invitation acceptance route without a test injecting it', async () => {
    const response = await request(application.app.getHttpServer())
      .post('/api/v1/invitations/accept')
      .send({ token: 'x' });
    const bare = await request(application.app.getHttpServer())
      .post('/invitations/accept')
      .send({ token: 'x' });
    expect(response.status !== 404 || bare.status !== 404).toBe(true);
  });
});
