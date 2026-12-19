import { Inject, Injectable } from '@nestjs/common';
import {
  DEPENDENCY_NAMES,
  diagnosticsResponseSchema,
  livenessResponseSchema,
  readinessResponseSchema,
  type DependencyName,
  type DependencyStatus,
  type DiagnosticsResponse,
  type LivenessResponse,
  type ReadinessResponse,
} from '@saas/contracts';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { StorageService } from '../storage/storage.service';
import { ObservabilityService } from '../observability/observability.module';
import type { ProbeResult } from '../common/probe';

export interface ReadinessResult {
  readonly httpStatus: number;
  readonly response: ReadinessResponse;
}

/**
 * Assembles health, readiness, and diagnostics payloads.
 *
 * Contract:
 *  - `liveness` never touches a dependency, so a database outage cannot cause
 *    an orchestrator to kill an otherwise healthy process,
 *  - `readiness` reports per-dependency state with bounded probe timeouts,
 *  - `diagnostics` is sanitized: booleans and counts only, never hosts,
 *    connection strings, credentials, or driver output.
 *
 * Every payload is validated against the shared contract schema before it is
 * returned, so an accidental shape change fails loudly in tests instead of
 * silently breaking the browser.
 *
 * Dependencies are named with explicit `@Inject()` tokens rather than relying on
 * emitted `design:paramtypes` metadata. See ADR-0006.
 */
@Injectable()
export class HealthService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CacheService) private readonly cache: CacheService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(ObservabilityService) private readonly observability: ObservabilityService,
  ) {}

  /** Pool occupancy counts for readiness alerting and diagnostics. */
  poolStats(): { total: number; idle: number; waiting: number } {
    return this.database.poolStats();
  }

  liveness(): LivenessResponse {
    return livenessResponseSchema.parse({
      status: 'ok',
      service: this.config.serviceName,
      version: this.config.version,
      environment: this.config.environment,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }

  async readiness(names: readonly DependencyName[] = DEPENDENCY_NAMES): Promise<ReadinessResult> {
    const dependencies = await this.probeDependencies(names);
    const ready = dependencies.every((dependency) => dependency.status === 'ok');
    const response = readinessResponseSchema.parse({
      status: ready ? 'ready' : 'not_ready',
      service: this.config.serviceName,
      version: this.config.version,
      environment: this.config.environment,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      dependencies,
    });
    return { httpStatus: ready ? 200 : 503, response };
  }

  /** Probes the requested dependencies in parallel so total latency stays bounded. */
  async probeDependencies(names: readonly DependencyName[]): Promise<DependencyStatus[]> {
    const results = await Promise.all(
      names.map(async (name): Promise<DependencyStatus> => {
        const probe = await this.probeOne(name);
        return {
          name,
          status: probe.ok ? 'ok' : 'error',
          latencyMs: probe.latencyMs,
          message: probe.message,
        };
      }),
    );
    return results;
  }

  async diagnostics(): Promise<DiagnosticsResponse> {
    const dependencies = await this.probeDependencies(DEPENDENCY_NAMES);
    const metrics = this.observability.metrics.snapshot();
    return diagnosticsResponseSchema.parse({
      status: 'ok',
      service: this.config.serviceName,
      version: this.config.version,
      environment: this.config.environment,
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      config: {
        apiPort: this.config.api.port,
        logLevel: this.config.logLevel,
        databaseTls: this.config.database.ssl,
        databasePoolMax: this.config.database.poolMax,
        redisKeyPrefixPresent: this.config.redis.keyPrefix.length > 0,
        storageForcePathStyle: this.config.storage.forcePathStyle,
        storageBucketConfigured: this.config.storage.bucket.length > 0,
        bodyLimitBytes: this.config.http.bodyLimitBytes,
        requestTimeoutMs: this.config.http.requestTimeoutMs,
        allowedOriginCount: this.config.api.allowedOrigins.length,
      },
      dependencies,
      pool: this.database.poolStats(),
      // Whether a destination exists, never the URL itself.
      alerting: { configured: this.config.alerts.webhookUrl !== null },
      metrics,
    });
  }

  private async probeOne(name: DependencyName): Promise<ProbeResult> {
    switch (name) {
      case 'database':
        return this.database.probe();
      case 'redis':
        return this.cache.probe();
      case 'storage':
        return this.storage.probe();
      default: {
        const exhaustiveCheck: never = name;
        throw new Error(`Unhandled dependency probe: ${String(exhaustiveCheck)}`);
      }
    }
  }
}
