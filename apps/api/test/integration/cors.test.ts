import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CSRF_HEADER_NAME } from '../../src/auth/csrf';
import { TENANT_ID_HEADER, WORKSPACE_ID_HEADER } from '../../src/authorization/selectors';
import { createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * The CORS preflight is a real gate, not a formality.
 *
 * A browser will not send a header the preflight response did not allow, so an omission
 * from `allowedHeaders` silently disables the feature that needs it. Two omissions were
 * live before this was written: `x-csrf-token` — which every cookie-authenticated
 * state-changing request must carry, making every POST and DELETE un-sendable from a
 * cross-origin client — and the tenant and workspace selectors, which made every
 * tenant-scoped request un-sendable.
 *
 * The point of these tests is the pair: the headers the application requires must be
 * allowed, and an untrusted origin must still receive no credentialed grant. Allowing a
 * header says the browser may offer it; it does not authorise the request, which is still
 * checked by the CSRF guard against the session-bound cookie and by the tenant guard
 * against current membership.
 */
describe('cross-origin policy (P4-SEC)', () => {
  let harness: AuthHarness;
  /** Taken from the harness so this suite cannot drift from the configured allowlist. */
  let trustedOrigin: string;
  const untrustedOrigin = 'https://attacker.example';

  beforeAll(async () => {
    harness = await createAuthHarness();
    trustedOrigin = harness.origin;
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  function preflight(origin: string): request.Test {
    return request(harness.app.getHttpServer())
      .options('/api/v1/auth/login')
      .set('Origin', origin)
      .set(
        'Access-Control-Request-Headers',
        `content-type,${CSRF_HEADER_NAME},${TENANT_ID_HEADER},${WORKSPACE_ID_HEADER}`,
      )
      .set('Access-Control-Request-Method', 'POST');
  }

  /** The response header as a lower-cased token list, so formatting cannot mask a miss. */
  function allowHeaders(response: request.Response): readonly string[] {
    const raw = response.headers['access-control-allow-headers'];
    return typeof raw === 'string'
      ? raw
          .toLowerCase()
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
      : [];
  }

  it('SEC-206 allows the CSRF header a trusted origin must send on a state-changing request', async () => {
    const response = await preflight(trustedOrigin).expect(204);

    expect(allowHeaders(response)).toContain(CSRF_HEADER_NAME);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('SEC-207 allows the tenant and workspace selector headers a trusted origin must send', async () => {
    const response = await preflight(trustedOrigin).expect(204);

    const allowed = allowHeaders(response);
    expect(allowed).toContain(TENANT_ID_HEADER);
    expect(allowed).toContain(WORKSPACE_ID_HEADER);
  });

  it('SEC-207 grants no credentialed access to an untrusted origin', async () => {
    const response = await preflight(untrustedOrigin);

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-origin']).not.toBe(untrustedOrigin);
    // A wildcard combined with credentials would be worse than either alone.
    expect(response.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('SEC-207 never reflects an arbitrary origin back as an allowlist entry', async () => {
    const response = await preflight(untrustedOrigin);

    for (const value of Object.values(response.headers)) {
      if (typeof value === 'string') {
        expect(value).not.toContain('attacker.example');
      }
    }
  });
});
