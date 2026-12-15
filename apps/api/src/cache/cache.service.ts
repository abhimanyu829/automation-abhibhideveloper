import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { DEFAULT_PROBE_TIMEOUT_MS, measure, withTimeout, type ProbeResult } from '../common/probe';

/** Upper bound for the socket teardown during shutdown. */
const CLOSE_TIMEOUT_MS = 2_000;
import { failedProbe } from '../common/dependency-error';

/**
 * SaaS-owned Redis connection.
 *
 * Phase 1 uses Redis only to prove connectivity and configuration correctness;
 * it is NOT a system of record and holds no durable business state. Background
 * job infrastructure arrives in a later phase.
 *
 * Bounded-retry policy: a dependency outage must never turn into an infinite
 * reconnect storm that saturates CPU or floods logs. `retryStrategy` returns
 * `null` once the budget is spent, which stops reconnection attempts entirely
 * until the process restarts or the probe forces a fresh attempt.
 */
@Injectable()
export class CacheService implements OnModuleDestroy {
  private readonly client: Redis;
  private readonly logger: Logger;
  private closed = false;
  /**
   * Resolves when the socket first becomes usable. `lazyConnect: false` starts a
   * background connection, but nothing blocks commands until `ready`, and with
   * `enableOfflineQueue: false` a command issued during the handshake throws
   * ("Stream isn't writeable"). Callers must await {@link ready} first — this is
   * the difference between "connected usually" and "connected before first use".
   */
  private readonly readySignal: Promise<void>;
  /** Resolves when the socket has actually closed, not merely been asked to. */
  private readonly endedSignal: Promise<void>;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Inject(ROOT_LOGGER) rootLogger: Logger) {
    this.logger = rootLogger.child({ component: 'cache' });

    this.client = new Redis(config.redis.url, {
      connectTimeout: config.redis.connectTimeoutMs,
      keyPrefix: config.redis.keyPrefix,
      connectionName: `${config.serviceName}-cache`,
      // Fail fast instead of queueing commands while disconnected.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      lazyConnect: false,
      enableReadyCheck: true,
      retryStrategy: (attempt) =>
        attempt > config.redis.maxRetries ? null : Math.min(attempt * 200, 2000),
      reconnectOnError: () => false,
    });

    this.endedSignal = new Promise<void>((resolve) => {
      this.client.once('end', () => {
        resolve();
      });
    });

    this.readySignal = new Promise<void>((resolve, reject) => {
      this.client.once('ready', () => {
        resolve();
      });
      // 'end' means the retry budget is spent (retryStrategy returned null) or
      // the client was closed. Either way it will never become ready.
      this.client.once('end', () => {
        reject(new Error('redis connection ended before it became ready'));
      });
    });
    // An unobserved rejection would crash the process with an unhandled
    // rejection warning whenever Redis is down; `ready()` surfaces the same
    // information to whoever actually needs it.
    this.readySignal.catch(() => undefined);

    // Without an 'error' listener ioredis would emit an unhandled error event
    // and crash the process on a transient outage.
    this.client.on('error', (error: Error) => {
      this.logger.warn(
        { err: { name: error.name, code: (error as { code?: string }).code } },
        'Redis client error',
      );
    });
  }

  /**
   * Resolves once the client can accept commands, or rejects when the connection
   * cannot be established within `timeoutMs`.
   */
  async ready(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<void> {
    if (this.closed) {
      throw new Error('redis client is closed');
    }
    if (this.client.status === 'ready') {
      return;
    }
    await withTimeout(this.readySignal, timeoutMs, 'redis client did not become ready in time');
  }

  /** Exposes the raw client for future queue/cache modules. */
  getClient(): Redis {
    return this.client;
  }

  /** Bounded readiness probe. Never throws. */
  async probe(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
    if (this.closed) {
      return { ok: false, latencyMs: null, message: 'client closed' };
    }
    try {
      const { durationMs } = await measure(async () => {
        await this.ready(timeoutMs);
        await withTimeout(this.client.ping(), timeoutMs, 'redis probe timed out');
      });
      return { ok: true, latencyMs: durationMs, message: null };
    } catch (error) {
      this.logger.warn(
        {
          err:
            error instanceof Error
              ? { name: error.name, code: (error as { code?: string }).code }
              : error,
        },
        'Redis probe failed',
      );
      return failedProbe(error, null);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      if (this.client.status === 'ready') {
        // `quit()` resolves when Redis acknowledges the QUIT command, which is
        // before ioredis has finished tearing the socket down. Waiting for the
        // 'end' event is what makes "shutdown completed" mean "socket closed",
        // so nothing can keep talking to Redis after the process released it.
        await this.client.quit();
      } else {
        // quit() would wait for a connection that does not exist.
        this.client.disconnect();
      }
      await withTimeout(this.endedSignal, CLOSE_TIMEOUT_MS, 'redis socket did not close in time');
      this.logger.debug('Redis connection closed');
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? { name: error.name } : error },
        'Redis connection failed to close cleanly',
      );
    }
  }
}
