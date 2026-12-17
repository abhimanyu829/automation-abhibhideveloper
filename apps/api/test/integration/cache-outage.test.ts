import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../../src/config/config.module';
import { ROOT_LOGGER } from '../../src/common/logging/logging.module';
import {
  RateLimitService,
  type RateLimitDecision,
  type RateLimitStore,
} from '../../src/auth/rate-limit.service';
import type { AppConfig } from '../../src/config/parse-env';
import { createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * Redis availability and the authentication budget (OPS-226).
 *
 * Two distinct behaviours are required and both are asserted, because they fail in different
 * ways:
 *
 *  1. **At startup.** An instance that cannot reach Redis refuses to start at all. That is
 *     stronger than serving and refusing: there is no window in which the API is up while its
 *     abuse counters cannot run, so a half-configured deployment cannot be mistaken for a
 *     healthy one. The refusal is observed through the real boot path, not simulated.
 *  2. **While running.** If the store starts answering "unavailable" after boot, no decision
 *     may be `allowed`. The service is constructed with a store that always fails and asked for
 *     every bucket it serves; a future change that makes a failure mean "let them through"
 *     fails here.
 */

/** A port nothing listens on: connection refused on every Redis command. */
const UNREACHABLE_REDIS = 'redis://:unreachable@127.0.0.1:1';

let healthy: AuthHarness;
let config: AppConfig;
let logger: Logger;

beforeAll(async () => {
  healthy = await createAuthHarness();
  config = healthy.app.get<AppConfig>(APP_CONFIG);
  logger = healthy.app.get<Logger>(ROOT_LOGGER);
}, 180_000);

afterAll(async () => {
  await healthy.close();
});

/** Every command fails the way a dead store fails: no value, no write, no clear. */
const deadStore: RateLimitStore = {
  status: 'reconnecting',
  consume: async () => 'unavailable',
  read: async () => 'unavailable',
  clear: async () => 'unavailable',
};

describe('redis availability (OPS-226)', () => {
  it('OPS-226 an instance that cannot reach Redis refuses to start instead of serving unprotected', async () => {
    // The boot path awaits the cache's readiness, so the application never begins listening.
    // Nothing here is mocked: the URL below has no server behind it.
    const rejection = await createAuthHarness({ REDIS_URL: UNREACHABLE_REDIS }).then(
      async (instance) => {
        await instance.close();
        return null;
      },
      (error: unknown) => error,
    );

    expect(
      rejection,
      'the API started while its rate-limit store was unreachable, so every authentication endpoint would have run unmetered',
    ).not.toBeNull();
    expect(String(rejection)).toMatch(/redis/iu);
    // The refusal says what failed without printing the connection string.
    expect(String(rejection)).not.toContain('unreachable@');
  });

  it('OPS-226/P5-218 no bucket is allowed while the store reports unavailable', async () => {
    const limits = new RateLimitService(config, logger, { store: deadStore });

    // The buckets are built first, then each is consumed: the decision is the outcome of the
    // consume, which is where an unavailable store is noticed.
    const decisions: readonly { readonly what: string; readonly decision: RateLimitDecision }[] = [
      {
        what: 'login',
        decision: await limits.consume(
          limits.loginBucket('person@example.invalid', '203.0.113.7'),
        ),
      },
      {
        what: 'sensitive',
        decision: await limits.consume(
          limits.sensitiveBucket('password_reset', 'person@example.invalid', '203.0.113.7'),
        ),
      },
      {
        what: 'invitation',
        decision: await limits.consume(limits.invitationBucket('tenant', 'actor')),
      },
    ];

    for (const { what, decision } of decisions) {
      expect(decision.allowed, `the ${what} bucket allowed a request with no store`).toBe(false);
      expect(decision.basis, `the ${what} bucket did not report the store outage`).toBe(
        'store_unavailable',
      );
      // A caller needs a retry hint, but it must be the outage's, not a fiction of a window.
      expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }

    // And the store cannot be told "start clean": a clear that cannot be performed must not
    // report success, or a lockout would be silently dropped by the next request.
    expect(await deadStore.clear('anything')).toBe('unavailable');
    expect(await deadStore.read('anything')).toBe('unavailable');

    // Positive control: the same service on the real store allows a first attempt, so the
    // refusals above are the outage and not a service that refuses everything.
    const working = healthy.app.get(RateLimitService);
    const permitted = await working.consume(
      working.loginBucket(healthy.email('ops226-control'), '203.0.113.7'),
    );
    expect(permitted.basis).toBe('allowed');
    expect(permitted.allowed).toBe(true);
  });
});
