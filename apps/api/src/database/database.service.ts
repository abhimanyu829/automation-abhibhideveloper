import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { DEFAULT_PROBE_TIMEOUT_MS, measure, withTimeout, type ProbeResult } from '../common/probe';
import { failedProbe } from '../common/dependency-error';

/**
 * SaaS-owned PostgreSQL access point.
 *
 * Phase 1 responsibilities:
 *  - hold the pool with explicit connect/statement timeouts,
 *  - expose a probe used by the readiness endpoint,
 *  - close cleanly on shutdown.
 *
 * Deliberately NOT here: business tables, an ORM, or automatic migrations. The
 * runtime role has no DDL rights; schema changes are applied by the release
 * pipeline through the migration CLI.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly pool: Pool;
  private readonly logger: Logger;
  private closed = false;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Inject(ROOT_LOGGER) rootLogger: Logger) {
    this.logger = rootLogger.child({ component: 'database' });
    this.pool = new Pool({
      connectionString: config.database.url,
      max: config.database.poolMax,
      connectionTimeoutMillis: config.database.connectTimeoutMs,
      statement_timeout: config.database.statementTimeoutMs,
      query_timeout: config.database.statementTimeoutMs + 1000,
      idleTimeoutMillis: 30_000,
      allowExitOnIdle: false,
      application_name: `${config.serviceName}-api`,
      ssl: config.database.ssl ? { rejectUnauthorized: true } : undefined,
    });

    // An idle client error must not become an unhandled 'error' event that
    // crashes the process; it is logged and readiness re-probes on next call.
    this.pool.on('error', (error: unknown) => {
      this.logger.error(
        { err: error instanceof Error ? { name: error.name, message: error.message } : error },
        'Idle database client error',
      );
    });
  }

  /** Bounded readiness probe. Never throws. */
  async probe(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
    if (this.closed) {
      return { ok: false, latencyMs: null, message: 'connection pool closed' };
    }
    try {
      const { durationMs } = await measure(async () => {
        await withTimeout(this.pool.query('select 1'), timeoutMs, 'database probe timed out');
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
        'Database probe failed',
      );
      return failedProbe(error, null);
    }
  }

  /** Point-in-time pool occupancy. Zeros once the pool is closed. */
  poolStats(): { total: number; idle: number; waiting: number } {
    if (this.closed) {
      return { total: 0, idle: 0, waiting: 0 };
    }
    return {
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
    };
  }

  /**
   * Executes a parameterized query with duration logging.
   *
   * Parameter values are never logged: they will contain customer data once
   * business modules arrive.
   */
  async query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const startedAt = process.hrtime.bigint();
    try {
      const result = await this.pool.query<Row>(text, values as unknown[]);
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      this.logger.debug(
        {
          durationMs: Math.round(durationMs),
          rowCount: result.rowCount,
          statement: firstLine(text),
        },
        'Query executed',
      );
      return result;
    } catch (error) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      this.logger.error(
        {
          durationMs: Math.round(durationMs),
          statement: firstLine(text),
          err:
            error instanceof Error
              ? { name: error.name, code: (error as { code?: string }).code }
              : error,
        },
        'Query failed',
      );
      throw error;
    }
  }

  /**
   * Convenience wrapper returning only the rows of a parameterized query.
   *
   * Callers that need the row count or command tag use `query` instead.
   */
  async queryRows<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<Row[]> {
    const result = await this.query<Row>(text, values);
    return result.rows;
  }

  /** Acquires a dedicated client for transactional work. Caller must release. */
  async connect(): Promise<PoolClient> {
    return this.pool.connect();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.pool.end();
      this.logger.debug('Database pool closed');
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? { name: error.name } : error },
        'Database pool failed to close cleanly',
      );
    }
  }
}

function firstLine(text: string): string {
  const newlineIndex = text.indexOf('\n');
  const line = newlineIndex === -1 ? text : text.slice(0, newlineIndex);
  return line.trim().slice(0, 200);
}
