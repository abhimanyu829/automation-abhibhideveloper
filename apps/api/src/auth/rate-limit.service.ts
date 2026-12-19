import { Inject, Injectable, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import type { Logger } from 'pino';
import { CacheService } from '../cache/cache.service';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { withTimeout } from '../common/probe';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { AlertService } from '../observability/alert.service';
import { ThresholdWindow } from '../observability/event-window';
import { hashSecret, normaliseEmail } from './secret';

const AUTH_ABUSE_THRESHOLD = 10;
const AUTH_ABUSE_WINDOW_MS = 60_000;

function isAuthBucket(bucketKey: string): boolean {
  return (
    bucketKey.startsWith(`${KEY_NAMESPACE}login:`) ||
    (bucketKey.startsWith(`${KEY_NAMESPACE}sensitive:`) &&
      !bucketKey.startsWith(`${KEY_NAMESPACE}sensitive:invitation-create:`))
  );
}

/**
 * Fixed-window rate limiting for authentication and sensitive operations.
 *
 * Why Redis and not a counter in process memory: the API runs as several replicas
 * behind a load balancer, so an in-memory counter hands an attacker one budget per
 * replica. Why a fixed window rather than a sliding one: it admits up to twice the cap
 * around a boundary, but it costs one atomic command and keeps no per-caller state,
 * which is the right trade for login abuse protection.
 *
 * Fail closed. A limiter that fails open turns a store outage into an unlimited
 * credential-stuffing window, so an unanswered counter means "refused". The reason is
 * carried in `basis` so a caller can tell "too many attempts" from "store unavailable"
 * without guessing, and so a test can assert the difference.
 */

/**
 * Namespace for every key this module writes.
 *
 * The shared cache client additionally applies `REDIS_KEY_PREFIX` — ioredis prefixes the
 * KEYS of an `eval` call as well — so the stored key is `<REDIS_KEY_PREFIX>saas:rl:...`.
 * That is left alone: the bucket key is the single identity this module uses for consume,
 * peek and reset, and inheriting the deployment namespace is the client's job.
 */
const KEY_NAMESPACE = 'saas:rl:';

/**
 * Upper bound for one store round trip.
 *
 * Rate limiting sits on the authentication request path: a store that has stopped
 * answering must cost a bounded amount of latency before the attempt is refused.
 */
const STORE_TIMEOUT_MS = 1000;

/**
 * One atomic round trip: increment, and set the TTL only on the first increment.
 *
 * Both halves must happen inside Redis. Reading the counter in Node and writing it
 * back races with every other replica — a burst would all read the same value and all
 * be allowed. The TTL is written only when the key is created so a later increment
 * cannot extend a window that has already started.
 */
const INCREMENT_SCRIPT = `
local count = redis.call('incr', KEYS[1])
if count == 1 then
  redis.call('pexpire', KEYS[1], ARGV[1])
end
return count
`;

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Attempts still permitted in this window after this call. 0 when refused. */
  readonly remaining: number;
  /** Seconds until the window resets. */
  readonly retryAfterSeconds: number;
  /** Why the decision was made, for audit and tests. Never user-facing text. */
  readonly basis: 'allowed' | 'exceeded' | 'store_unavailable';
}

export interface RateLimitBucket {
  /** Stable, non-reversible bucket identity, e.g. `saas:rl:login:<sha256(email)>:<ip>`. */
  readonly key: string;
  /** `maxAttempts` and `windowSeconds` are supplied by the caller's policy. */
  readonly policy: { readonly maxAttempts: number; readonly windowSeconds: number };
}

/**
 * The whole of Redis this service needs.
 *
 * Narrow on purpose: a test can satisfy it with an in-memory counter, and the real
 * implementation is the only place that knows about ioredis, timeouts, and Lua. Every
 * method is a single synchronous-at-the-store operation so no method can be split into
 * a read-then-write by a later change without breaking the interface's promise.
 */
export interface RateLimitStore {
  /** Connection state, mirroring ioredis. Anything but `ready` is refused up front. */
  readonly status: string;
  /** One atomic increment of the window counter, returning the value after it. */
  consume(key: string, windowSeconds: number): Promise<number | 'unavailable'>;
  /** The counter without incrementing it. */
  read(key: string): Promise<number | 'unavailable'>;
  /** Drops the counter for the window in progress. */
  clear(key: string): Promise<'ok' | 'unavailable'>;
}

export interface RateLimitOptions {
  /** Injected in tests and in callers that own their own store. */
  readonly store?: RateLimitStore;
}

interface RateLimitWindow {
  readonly windowSeconds: number;
  readonly startSeconds: number;
}

@Injectable()
export class RateLimitService {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly store: RateLimitStore;
  private readonly refusals = new ThresholdWindow(AUTH_ABUSE_THRESHOLD, AUTH_ABUSE_WINDOW_MS);

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Optional() options: RateLimitOptions = {},
    @Optional() @Inject(CacheService) cache?: CacheService,
    @Optional() @Inject(AlertService) private readonly alerts?: AlertService,
  ) {
    this.config = config;
    this.logger = rootLogger.child({ component: 'rate-limit' });
    const store =
      options.store ??
      (cache === undefined ? undefined : new RedisRateLimitStore(cache.getClient()));
    if (store === undefined) {
      // Without a store every decision would be "store unavailable", which locks every
      // user out and is indistinguishable from a live outage. A misconfigured graph has
      // to fail at startup where an operator can see it.
      throw new Error(
        'RateLimitService has no store: inject CacheService or pass { store } explicitly',
      );
    }
    this.store = store;
  }

  /**
   * Consumes one attempt and reports the decision. Never throws: a throw here would be
   * a code path that skips the limiter, so every failure becomes a refusal.
   */
  async consume(bucket: RateLimitBucket): Promise<RateLimitDecision> {
    const window = windowOf(bucket.policy);
    const key = windowKey(bucket.key, window);
    const count = await this.query(bucket, () => this.store.consume(key, window.windowSeconds));
    if (count === 'unavailable') {
      return unavailableDecision(window.windowSeconds);
    }
    // The attempt that brings the counter to the cap is still permitted; the next one
    // is the one that finds the budget spent.
    const allowed = count <= bucket.policy.maxAttempts;
    if (!allowed) {
      this.noteRefusal(bucket.key);
    }
    return {
      allowed,
      remaining: allowed ? Math.max(0, bucket.policy.maxAttempts - count) : 0,
      retryAfterSeconds: retryAfter(window),
      basis: allowed ? 'allowed' : 'exceeded',
    };
  }

  /**
   * Reports the bucket without spending an attempt, for rendering "too many attempts"
   * before the user submits again. Answers whether the *next* attempt would be allowed.
   */
  async peek(bucket: RateLimitBucket): Promise<RateLimitDecision> {
    const window = windowOf(bucket.policy);
    const key = windowKey(bucket.key, window);
    const count = await this.query(bucket, () => this.store.read(key));
    if (count === 'unavailable') {
      return unavailableDecision(window.windowSeconds);
    }
    const allowed = count < bucket.policy.maxAttempts;
    return {
      allowed,
      remaining: Math.max(0, bucket.policy.maxAttempts - count),
      retryAfterSeconds: retryAfter(window),
      basis: allowed ? 'allowed' : 'exceeded',
    };
  }

  /**
   * Clears the bucket after a successful authentication, so an honest user is not
   * punished for earlier typos. A failing store is logged, not thrown: the login itself
   * already succeeded, and failing it over bookkeeping would be a worse outcome.
   */
  async reset(bucket: RateLimitBucket): Promise<void> {
    const window = windowOf(bucket.policy);
    const key = windowKey(bucket.key, window);
    await this.query(bucket, () => this.store.clear(key));
  }

  /**
   * Bucket for a login attempt, keyed by normalised email and client IP.
   *
   * Hashing the email keeps personal data out of Redis keys (and out of any key listing
   * an operator runs). Keying on the pair keeps a stranger from locking a known account
   * out by hammering it from elsewhere, and keeps one host from spreading attempts over
   * many addresses. The email is re-normalised because forgetting it in one caller would
   * silently hand out two budgets for one mailbox.
   */
  loginBucket(emailNormalised: string, ip: string): RateLimitBucket {
    return {
      key: `${KEY_NAMESPACE}login:${hashSecret(normaliseEmail(emailNormalised))}:${ipSegment(ip)}`,
      policy: this.config.auth.loginRateLimit,
    };
  }

  /**
   * Bucket for a sensitive operation (password change, MFA reset, invitation accept).
   *
   * The operation name is part of the key so two operations cannot share one budget, and
   * is restricted to a slug alphabet so caller text cannot invent key separators.
   */
  sensitiveBucket(operation: string, subject: string, ip: string): RateLimitBucket {
    return {
      key: `${KEY_NAMESPACE}sensitive:${operationSegment(operation)}:${hashSecret(subject)}:${ipSegment(ip)}`,
      policy: this.config.auth.sensitiveRateLimit,
    };
  }

  /**
   * Bucket for invitation mail, keyed by tenant and the administrator who asked.
   *
   * Keyed by actor rather than by client IP because creating an invitation is an authenticated
   * action taken by a known member: the abuse this bounds is one administrator turning the
   * tenant into a mail relay, and an attacker with that session can change IP freely. The
   * tenant is part of the key so one busy tenant cannot exhaust another's budget, and both
   * identifiers are hashed so no address or account id reaches a Redis key listing.
   */
  invitationBucket(tenantId: string, actorUserId: string): RateLimitBucket {
    return {
      key: `${KEY_NAMESPACE}sensitive:invitation-create:${hashSecret(tenantId)}:${hashSecret(actorUserId)}`,
      policy: this.config.auth.invitationRateLimit,
    };
  }

  /**
   * Runs a store call, turning every failure into the `unavailable` marker plus exactly
   * one warning. A store that is not ready is not even asked: waiting on a dead socket
   * would spend the request budget on a connection that cannot answer.
   */
  private async query<T>(
    bucket: RateLimitBucket,
    run: () => Promise<T | 'unavailable'>,
  ): Promise<T | 'unavailable'> {
    if (this.store.status !== 'ready') {
      this.warnUnavailable(bucket);
      return 'unavailable';
    }
    try {
      const result = await run();
      if (result === 'unavailable') {
        this.warnUnavailable(bucket);
      }
      return result;
    } catch {
      // Deliberately no error detail: the interesting part for an operator is that the
      // store refused to answer, and the driver logs its own socket errors.
      this.warnUnavailable(bucket);
      return 'unavailable';
    }
  }

  /**
   * Counts refusals on authentication buckets (login and credential-sensitive operations) and
   * raises `AUTH_ABUSE` at 10 within 60 seconds. Invitation mail has its own budget and is not
   * an authentication signal. Counters are per process.
   */
  private noteRefusal(bucketKey: string): void {
    if (this.alerts === undefined || !isAuthBucket(bucketKey)) {
      return;
    }
    if (this.refusals.record(Date.now())) {
      void this.alerts.raise({ code: 'AUTH_ABUSE', severity: 'warning', component: 'auth' });
    }
  }

  private warnUnavailable(bucket: RateLimitBucket): void {
    // Only the operation and the decision leave this process. The key ends with a
    // hashed subject and an IP address and must never reach a log sink.
    this.logger.warn(
      {
        operation: operationLabel(bucket.key),
        basis: 'store_unavailable',
        storeStatus: this.store.status,
      },
      'Rate limit store unavailable, refusing the attempt',
    );
  }
}

/**
 * ioredis-backed store.
 *
 * The script is sent with every call rather than loaded once and invoked by SHA: it is
 * a few hundred bytes, and a script cache would add a NOSCRIPT retry path whose failure
 * mode (a refused attempt that looks like a store outage) is worse than the bytes.
 */
class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly client: Redis) {}

  get status(): string {
    return this.client.status;
  }

  async consume(key: string, windowSeconds: number): Promise<number | 'unavailable'> {
    const result = await this.run(() =>
      this.client.eval(INCREMENT_SCRIPT, 1, key, String(toMilliseconds(windowSeconds))),
    );
    return toCount(result);
  }

  async read(key: string): Promise<number | 'unavailable'> {
    return toCount(await this.run(() => this.client.get(key)));
  }

  async clear(key: string): Promise<'ok' | 'unavailable'> {
    const result = await this.run(() => this.client.del(key));
    return result === 'unavailable' ? 'unavailable' : 'ok';
  }

  /**
   * One command under a deadline. The underlying command is not cancelled (ioredis
   * applies its own socket timeouts); the caller simply stops waiting for it.
   */
  private async run<T>(call: () => Promise<T>): Promise<T | 'unavailable'> {
    if (this.client.status !== 'ready') {
      return 'unavailable';
    }
    try {
      return await withTimeout(call(), STORE_TIMEOUT_MS, 'rate limit store timed out');
    } catch {
      return 'unavailable';
    }
  }
}

/** Redis replies arrive as a number or a string depending on the client's reply mode. */
function toCount(result: unknown): number | 'unavailable' {
  const count = Number(result ?? 0);
  return Number.isFinite(count) && count >= 0 ? count : 'unavailable';
}

function toMilliseconds(windowSeconds: number): number {
  return Math.round(Math.max(1, windowSeconds) * 1000);
}

/**
 * The window in progress. The start is aligned to the window length, which is what lets
 * the window start be part of the key.
 */
function windowOf(policy: RateLimitBucket['policy']): RateLimitWindow {
  // Validated configuration cannot produce a non-positive window, but a divide by zero
  // here would silently disable the limiter, so the floor is enforced locally.
  const windowSeconds = Math.max(1, Math.floor(policy.windowSeconds));
  const nowSeconds = Math.floor(Date.now() / 1000);
  return { windowSeconds, startSeconds: nowSeconds - (nowSeconds % windowSeconds) };
}

/**
 * Bucket key plus its window start, so a key written under one window can never be read
 * back under another and the TTL is a safety net rather than the only bound.
 */
function windowKey(bucketKey: string, window: RateLimitWindow): string {
  return `${bucketKey}:${window.startSeconds}`;
}

/** Whole seconds until the window resets, never zero and never past the window. */
function retryAfter(window: RateLimitWindow): number {
  const secondsLeft = Math.ceil(window.startSeconds + window.windowSeconds - Date.now() / 1000);
  return Math.min(window.windowSeconds, Math.max(1, secondsLeft));
}

function unavailableDecision(windowSeconds: number): RateLimitDecision {
  return {
    allowed: false,
    remaining: 0,
    retryAfterSeconds: Math.max(1, Math.floor(windowSeconds)),
    basis: 'store_unavailable',
  };
}

/** A safe, comparable label for an operation name inside a key. */
function operationSegment(operation: string): string {
  const slug = operation
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/gu, '-')
    .slice(0, 48);
  return slug === '' ? 'unknown' : slug;
}

/**
 * The IP goes into the key as given, percent-encoded so a colon inside an IPv6 literal
 * cannot impersonate a key separator.
 */
function ipSegment(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  return encodeURIComponent(trimmed === '' ? 'unknown' : trimmed);
}

/**
 * Operation label for logging: everything between the namespace and the trailing
 * `<subject-hash>:<ip>` pair. Keys not built by this module yield `custom`, because an
 * arbitrary caller string could be anything and must not be echoed into a log.
 */
function operationLabel(bucketKey: string): string {
  if (!bucketKey.startsWith(KEY_NAMESPACE)) {
    return 'custom';
  }
  const segments = bucketKey.slice(KEY_NAMESPACE.length).split(':');
  const head = segments.slice(0, Math.max(1, segments.length - 2)).join(':');
  return head === '' ? 'custom' : head;
}
