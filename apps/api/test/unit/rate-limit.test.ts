import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  RateLimitService,
  type RateLimitBucket,
  type RateLimitDecision,
  type RateLimitStore,
} from '../../src/auth/rate-limit.service';
import { type CacheService } from '../../src/cache/cache.service';
import { createLogger } from '../../src/common/logging/create-logger';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { MINIMAL_ENV, envWith } from '../helpers/config-fixture';
import { captureLogs, type LogCapture } from '../helpers/log-capture';

/**
 * Authentication rate limiting (P4-RL).
 *
 * The limiter is the only thing standing between a password list and the login endpoint,
 * so these tests are written against observable behaviour — decisions, counters, keys,
 * log lines — rather than against the implementation. The two rules that matter most are
 * cheap to weaken by accident and are proved directly: a counter must move exactly once
 * per attempt no matter how many attempts arrive at once, and an unavailable store must
 * refuse instead of letting everything through.
 */

/** Small caps so a test can exhaust a bucket without 100 iterations. */
const POLICY_ENV: Readonly<Record<string, string>> = {
  AUTH_LOGIN_RATE_LIMIT_ATTEMPTS: '3',
  AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS: '60',
  AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '2',
  AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS: '120',
};

const LOGGING_CONFIG = {
  serviceName: 'saas-api',
  version: '0.1.0',
  environment: 'test' as const,
  logLevel: 'info' as const,
};

const SHA_EMAIL = sha256('user@example.com');

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * In-memory store with the same guarantee the Lua script gives: the increment and the
 * value it returns happen in one uninterruptible step, so concurrent callers cannot
 * observe the same count.
 */
class FakeStore implements RateLimitStore {
  status = 'ready';
  readonly counters = new Map<string, number>();
  /** Every key the service composed, in call order. */
  readonly keys: string[] = [];
  reads = 0;

  async consume(key: string, _windowSeconds: number): Promise<number | 'unavailable'> {
    this.keys.push(key);
    const next = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, next);
    return next;
  }

  async read(key: string): Promise<number | 'unavailable'> {
    this.reads += 1;
    this.keys.push(key);
    return this.counters.get(key) ?? 0;
  }

  async clear(key: string): Promise<'ok' | 'unavailable'> {
    this.counters.delete(key);
    return 'ok';
  }

  /** Total increments across every bucket, used to prove `peek` never spends one. */
  totalIncrements(): number {
    let total = 0;
    for (const count of this.counters.values()) {
      total += count;
    }
    return total;
  }
}

/** A store that is reachable but every call fails, like a Redis that died mid-request. */
function failingStore(): RateLimitStore {
  return {
    status: 'ready',
    consume: () => {
      throw new Error('redis is unreachable');
    },
    read: () => {
      throw new Error('redis is unreachable');
    },
    clear: () => {
      throw new Error('redis is unreachable');
    },
  };
}

interface BuiltService {
  readonly service: RateLimitService;
  readonly config: AppConfig;
  readonly logs: LogCapture;
}

function buildService(
  options: { store?: RateLimitStore; env?: Readonly<Record<string, string>> } = {},
): BuiltService {
  const logs = captureLogs();
  const logger = createLogger({
    config: LOGGING_CONFIG,
    destination: logs.destination,
    pretty: false,
  });
  const config = parseEnvironment(envWith(options.env ?? {}, MINIMAL_ENV));
  const store = options.store ?? new FakeStore();
  return { service: new RateLimitService(config, logger, { store }), config, logs };
}

function warns(logs: LogCapture): Record<string, unknown>[] {
  return logs.lines().filter((line) => line['level'] === 'warn');
}

describe('rate limiting decisions (P4-RL)', () => {
  it('P4-RL-001 allows the first maxAttempts consumes and refuses the next one', async () => {
    const { service } = buildService({ env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    const decisions: RateLimitDecision[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      decisions.push(await service.consume(bucket));
    }

    expect(decisions.map((decision) => decision.allowed)).toEqual([true, true, true]);
    expect(decisions.map((decision) => decision.remaining)).toEqual([2, 1, 0]);
    expect(decisions.every((decision) => decision.basis === 'allowed')).toBe(true);

    const refused = await service.consume(bucket);
    expect(refused.allowed).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.basis).toBe('exceeded');
  });

  it('P4-RL-002 reports a retry-after inside the window, never zero when refused', async () => {
    const { service } = buildService({ env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');
    const windowSeconds = bucket.policy.windowSeconds;

    const first = await service.consume(bucket);
    expect(first.retryAfterSeconds).toBeGreaterThan(0);
    expect(first.retryAfterSeconds).toBeLessThanOrEqual(windowSeconds);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const decision = await service.consume(bucket);
      expect(decision.retryAfterSeconds).toBeGreaterThan(0);
      expect(decision.retryAfterSeconds).toBeLessThanOrEqual(windowSeconds);
    }
  });

  it('P4-RL-003 peek never increments, so it cannot spend a user budget', async () => {
    const store = new FakeStore();
    const { service } = buildService({ store, env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    for (let read = 0; read < 100; read += 1) {
      const decision = await service.peek(bucket);
      expect(decision.allowed).toBe(true);
      expect(decision.remaining).toBe(bucket.policy.maxAttempts);
    }

    expect(store.reads).toBe(100);
    expect(store.totalIncrements()).toBe(0);

    const consumed = await service.consume(bucket);
    expect(consumed.allowed).toBe(true);
    expect(consumed.remaining).toBe(bucket.policy.maxAttempts - 1);
    expect(store.totalIncrements()).toBe(1);
  });

  it('P4-RL-004 peek reports the refused state once the budget is spent', async () => {
    const { service } = buildService({ env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await service.consume(bucket);
    }

    const peeked = await service.peek(bucket);
    expect(peeked.allowed).toBe(false);
    expect(peeked.remaining).toBe(0);
    expect(peeked.basis).toBe('exceeded');
  });

  it('P4-RL-005 reset frees the bucket after a successful authentication', async () => {
    const { service } = buildService({ env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await service.consume(bucket);
    }
    expect((await service.consume(bucket)).allowed).toBe(false);

    await service.reset(bucket);

    const afterReset = await service.consume(bucket);
    expect(afterReset.allowed).toBe(true);
    expect(afterReset.remaining).toBe(bucket.policy.maxAttempts - 1);
    expect(afterReset.basis).toBe('allowed');
  });

  it('P4-RL-006 a refused attempt never extends the budget', async () => {
    const { service } = buildService({ env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await service.consume(bucket);
    }

    // Only a successful authentication resets a bucket; a refusal must stay refused.
    expect((await service.peek(bucket)).remaining).toBe(0);
    expect((await service.consume(bucket)).basis).toBe('exceeded');
  });

  it('P4-RL-007 a store that throws refuses the attempt instead of allowing it', async () => {
    const { service, config, logs } = buildService({ store: failingStore(), env: POLICY_ENV });

    const decision = await service.consume(service.loginBucket('user@example.com', '203.0.113.7'));

    // The fail-closed proof: an unanswered counter is never "unlimited".
    expect(decision).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: config.auth.loginRateLimit.windowSeconds,
      basis: 'store_unavailable',
    });
    expect(warns(logs)).toHaveLength(1);
  });

  it('P4-RL-008 a store that is not connected refuses without waiting on it', async () => {
    const store = new FakeStore();
    store.status = 'connecting';
    const { service, config, logs } = buildService({ store, env: POLICY_ENV });

    const decision = await service.consume(service.loginBucket('user@example.com', '203.0.113.7'));

    expect(decision.basis).toBe('store_unavailable');
    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterSeconds).toBe(config.auth.loginRateLimit.windowSeconds);
    expect(store.keys).toHaveLength(0);
    expect(store.totalIncrements()).toBe(0);
    expect(warns(logs)).toHaveLength(1);
  });

  it('P4-RL-009 peek and reset fail closed too, and reset never throws', async () => {
    const { service, config } = buildService({ store: failingStore(), env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    expect((await service.peek(bucket)).basis).toBe('store_unavailable');
    await expect(service.reset(bucket)).resolves.toBeUndefined();
    expect((await service.peek(bucket)).retryAfterSeconds).toBe(
      config.auth.loginRateLimit.windowSeconds,
    );
  });

  it('P4-RL-010 fifty concurrent attempts are counted exactly once each', async () => {
    const store = new FakeStore();
    const { service } = buildService({ store, env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    const decisions = await Promise.all(Array.from({ length: 50 }, () => service.consume(bucket)));

    const allowed = decisions.filter((decision) => decision.allowed);
    const exceeded = decisions.filter((decision) => decision.basis === 'exceeded');
    expect(allowed).toHaveLength(bucket.policy.maxAttempts);
    expect(exceeded).toHaveLength(50 - bucket.policy.maxAttempts);
    expect(store.totalIncrements()).toBe(50);
  });
});

describe('rate limit buckets and keys (P4-RL)', () => {
  it('P4-RL-011 the login key is stable for one email and IP', () => {
    const { service } = buildService({ env: POLICY_ENV });

    const first = service.loginBucket('user@example.com', '203.0.113.7');
    const second = service.loginBucket('user@example.com', '203.0.113.7');

    expect(first.key).toBe(second.key);
    expect(first.key).toBe(`saas:rl:login:${SHA_EMAIL}:203.0.113.7`);
  });

  it('P4-RL-012 different emails, IPs and casings get different budgets', () => {
    const { service } = buildService({ env: POLICY_ENV });

    const base = service.loginBucket('user@example.com', '203.0.113.7').key;
    expect(service.loginBucket('other@example.com', '203.0.113.7').key).not.toBe(base);
    expect(service.loginBucket('user@example.com', '203.0.113.8').key).not.toBe(base);
    // A caller that forgets to normalise must not hand out a second budget.
    expect(service.loginBucket('  USER@Example.COM ', '203.0.113.7').key).toBe(base);
  });

  it('P4-RL-013 the key carries no plaintext address and is namespaced', () => {
    const { service } = buildService({ env: POLICY_ENV });

    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    expect(bucket.key.startsWith('saas:rl:')).toBe(true);
    expect(bucket.key).not.toContain('user@example.com');
    expect(bucket.key).not.toContain('example');
    expect(bucket.key).toContain(SHA_EMAIL);
    // The hash is one segment: no key separator smuggled into the subject.
    expect(bucket.key.split(':')).toHaveLength(5);
  });

  it('P4-RL-014 IPv6 literals cannot impersonate key separators', () => {
    const { service } = buildService({ env: POLICY_ENV });

    const bucket = service.loginBucket('user@example.com', '2001:db8::1');

    expect(bucket.key).toBe(`saas:rl:login:${SHA_EMAIL}:2001%3Adb8%3A%3A1`);
    // Still exactly five segments: the literal's own colons were encoded away.
    expect(bucket.key.split(':')).toHaveLength(5);
  });

  it('P4-RL-015 the login and sensitive policies are independent budgets', async () => {
    const { service, config } = buildService({ env: POLICY_ENV });
    const login = service.loginBucket('user@example.com', '203.0.113.7');
    const sensitive = service.sensitiveBucket('password_reset', 'user@example.com', '203.0.113.7');

    expect(login.policy).toEqual(config.auth.loginRateLimit);
    expect(sensitive.policy).toEqual(config.auth.sensitiveRateLimit);
    expect(sensitive.key).not.toBe(login.key);
    expect(sensitive.key.startsWith('saas:rl:sensitive:password_reset:')).toBe(true);
    expect(sensitive.key).not.toContain('user@example.com');

    for (let attempt = 0; attempt <= sensitive.policy.maxAttempts; attempt += 1) {
      await service.consume(sensitive);
    }

    expect((await service.peek(sensitive)).basis).toBe('exceeded');
    expect((await service.peek(login)).allowed).toBe(true);
  });

  it('P4-RL-016 the composed key ends with the window start of its own policy', async () => {
    const store = new FakeStore();
    const { service } = buildService({ store, env: POLICY_ENV });
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    await service.consume(bucket);

    const key = store.keys[0];
    expect(key).toBeDefined();
    if (key === undefined) {
      return;
    }
    const prefix = `${bucket.key}:`;
    expect(key.startsWith(prefix)).toBe(true);
    const startSeconds = Number(key.slice(prefix.length));
    expect(Number.isInteger(startSeconds)).toBe(true);
    expect(startSeconds % bucket.policy.windowSeconds).toBe(0);
    const ageSeconds = Math.floor(Date.now() / 1000) - startSeconds;
    expect(ageSeconds).toBeGreaterThanOrEqual(0);
    expect(ageSeconds).toBeLessThan(bucket.policy.windowSeconds);
  });

  it('P4-RL-017 one bucket never spends another bucket’s budget', async () => {
    const store = new FakeStore();
    const { service } = buildService({ store, env: POLICY_ENV });
    const exhausted: RateLimitBucket = service.loginBucket('user@example.com', '203.0.113.7');
    const untouched: RateLimitBucket = service.loginBucket('other@example.com', '203.0.113.7');
    const sensitive: RateLimitBucket = service.sensitiveBucket(
      'password_reset',
      'user@example.com',
      '203.0.113.7',
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await service.consume(exhausted);
    }

    expect((await service.peek(exhausted)).basis).toBe('exceeded');
    expect((await service.peek(untouched)).remaining).toBe(untouched.policy.maxAttempts);
    expect((await service.peek(sensitive)).remaining).toBe(sensitive.policy.maxAttempts);
    // Each bucket addressed its own key, so nothing could have been shared.
    expect(new Set(store.keys).size).toBe(3);
  });
});

describe('rate limit logging (P4-RL)', () => {
  it('P4-RL-018 the refusal warning names the operation but no key material', async () => {
    const { service, logs } = buildService({ store: failingStore(), env: POLICY_ENV });

    await service.consume(
      service.sensitiveBucket('password_reset', 'user@example.com', '198.51.100.4'),
    );

    const text = logs.text();
    expect(warns(logs)).toHaveLength(1);
    expect(text).toContain('sensitive:password_reset');
    expect(text).not.toContain(sha256('user@example.com'));
    expect(text).not.toContain('user@example.com');
    expect(text).not.toContain('198.51.100.4');
    expect(text).not.toContain('saas:rl:');
  });

  it('P4-RL-019 an allowed attempt logs nothing', async () => {
    const { service, logs } = buildService({ env: POLICY_ENV });

    await service.consume(service.loginBucket('user@example.com', '203.0.113.7'));

    expect(logs.lines()).toHaveLength(0);
  });
});

/**
 * An ioredis-shaped client that records commands instead of talking to a server.
 *
 * Only `status` and `eval` are ever reached, which is exactly the surface the store
 * class was written against.
 */
class FakeRedisClient {
  status = 'ready';
  readonly calls: { script: string; key: string; windowMs: string }[] = [];

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    this.calls.push({
      script,
      key: String(args[0] ?? ''),
      windowMs: String(args[1] ?? ''),
    });
    expect(numKeys).toBe(1);
    return 1;
  }
}

describe('rate limit wiring (P4-RL)', () => {
  it('P4-RL-020 the default store wraps the shared cache client in one atomic call', async () => {
    const logs = captureLogs();
    const logger = createLogger({
      config: LOGGING_CONFIG,
      destination: logs.destination,
      pretty: false,
    });
    const client = new FakeRedisClient();
    const config = parseEnvironment(envWith(POLICY_ENV, MINIMAL_ENV));

    // The DI graph hands the service the global CacheService; only `getClient` is used,
    // so this stand-in keeps the test off the network while proving the default path.
    const cache = { getClient: () => client } as unknown as CacheService;
    const service = new RateLimitService(config, logger, {}, cache);
    const bucket = service.loginBucket('user@example.com', '203.0.113.7');

    const decision = await service.consume(bucket);

    expect(decision.allowed).toBe(true);
    expect(decision.remaining).toBe(bucket.policy.maxAttempts - 1);
    // One command per attempt: a read followed by a write would be two.
    expect(client.calls).toHaveLength(1);
    const call = client.calls[0];
    expect(call).toBeDefined();
    if (call === undefined) {
      return;
    }
    expect(call.key.startsWith(`saas:rl:login:${SHA_EMAIL}:`)).toBe(true);
    expect(call.windowMs).toBe(String(bucket.policy.windowSeconds * 1000));
    expect(call.script).toContain('incr');
    expect(call.script).toContain('pexpire');
    expect(warns(logs)).toHaveLength(0);
  });

  it('P4-RL-021 refuses to construct without a store rather than locking everyone out', () => {
    const logs = captureLogs();
    const logger = createLogger({
      config: LOGGING_CONFIG,
      destination: logs.destination,
      pretty: false,
    });
    const config = parseEnvironment(envWith(POLICY_ENV, MINIMAL_ENV));

    expect(() => new RateLimitService(config, logger)).toThrow(/store/u);
  });
});
