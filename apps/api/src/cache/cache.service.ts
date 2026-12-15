import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { DEFAULT_PROBE_TIMEOUT_MS, measure, withTimeout, type ProbeResult } from '../common/probe';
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

    // Without an 'error' listener ioredis would emit an unhandled error event
    // and crash the process on a transient outage.
    this.client.on('error', (error: Error) => {
      this.logger.warn(
        { err: { name: error.name, code: (error as { code?: string }).code } },
        'Redis client error',
      );
    });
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
        await this.client.quit();
      } else {
        // quit() would wait for a connection that does not exist.
        this.client.disconnect();
      }
      this.logger.debug('Redis connection closed');
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? { name: error.name } : error },
        'Redis connection failed to close cleanly',
      );
    }
  }
}
