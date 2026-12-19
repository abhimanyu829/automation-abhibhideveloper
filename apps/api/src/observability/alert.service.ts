import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Logger } from 'pino';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';

/**
 * Raises a safe operational alert to one configured HTTPS webhook.
 *
 * Design rules:
 *  - The payload is built from a fixed allow-list. Extra fields on the input never reach the wire.
 *  - The destination URL is a credential-like value. It is never logged, returned, or placed in an
 *    error message.
 *  - `raise` never throws and never waits longer than the delivery timeout, so a broken destination
 *    cannot fail the request that noticed the problem.
 *  - With no destination the service says so (`unconfigured` plus a log line) and never claims delivery.
 */

export const ALERT_OPTIONS = Symbol('ALERT_OPTIONS');

export const ALERT_CODES = [
  'DEPENDENCY_DOWN',
  'DB_POOL_SATURATED',
  'API_ERROR_RATE',
  'AUTH_ABUSE',
] as const;
export type AlertCode = (typeof ALERT_CODES)[number];
export type AlertSeverity = 'warning' | 'critical';

export interface AlertInput {
  readonly code: AlertCode | (string & {});
  readonly severity: AlertSeverity;
  readonly component: string;
  readonly correlationId?: string | undefined;
}

export type AlertStatus = 'delivered' | 'suppressed' | 'unconfigured' | 'failed';

/** The only shape ever sent to the destination. */
export interface AlertPayload {
  readonly code: string;
  readonly severity: AlertSeverity;
  readonly component: string;
  readonly correlationId: string | null;
  readonly timestamp: string;
  readonly environment: string;
}

export interface AlertServiceOptions {
  /** Monotonic milliseconds. Injected by tests to control the cooldown. */
  readonly now?: () => number;
  /** Injected by tests; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

export const ALERT_DELIVERY_TIMEOUT_MS = 3000;
const MAX_COOLDOWN_ENTRIES = 1000;
const MAX_FIELD_LENGTH = 128;

@Injectable()
export class AlertService {
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly lastSentAt = new Map<string, number>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Optional() @Inject(ALERT_OPTIONS) options?: AlertServiceOptions,
  ) {
    this.logger = rootLogger.child({ component: 'alerts' });
    this.now = options?.now ?? (() => performance.now());
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** True when a destination is configured. Safe for diagnostics: it says nothing about the URL. */
  get configured(): boolean {
    return this.config.alerts.webhookUrl !== null;
  }

  async raise(input: AlertInput): Promise<AlertStatus> {
    try {
      return await this.deliver(input);
    } catch {
      // Defence in depth: nothing above should throw, and nothing may reach the caller.
      this.logger.error({ alertCode: safeText(input.code) }, 'Alert handling failed unexpectedly');
      return 'failed';
    }
  }

  private async deliver(input: AlertInput): Promise<AlertStatus> {
    const code = safeText(input.code);
    const component = safeText(input.component);
    const url = this.config.alerts.webhookUrl;

    if (url === null) {
      this.logger.warn(
        { event: 'ALERT_DESTINATION_UNCONFIGURED', alertCode: code, component },
        `ALERT_DESTINATION_UNCONFIGURED: alert ${code} was not delivered because no destination is configured`,
      );
      return 'unconfigured';
    }

    const key = `${code}:${component}`;
    const now = this.now();
    const cooldownMs = this.config.alerts.cooldownSeconds * 1000;
    const last = this.lastSentAt.get(key);
    if (last !== undefined && now - last < cooldownMs) {
      return 'suppressed';
    }
    // Recorded before the attempt so concurrent raises of one alert send once, and so a dead
    // destination is not hammered on every request.
    this.lastSentAt.set(key, now);
    this.pruneExpired(now, cooldownMs);

    const payload: AlertPayload = {
      code,
      severity: input.severity === 'critical' ? 'critical' : 'warning',
      component,
      correlationId:
        input.correlationId === undefined || input.correlationId === ''
          ? null
          : safeText(input.correlationId),
      timestamp: new Date().toISOString(),
      environment: this.config.environment,
    };

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(ALERT_DELIVERY_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.logger.warn(
          { alertCode: code, component, httpStatus: response.status },
          'Alert delivery was rejected by the destination',
        );
        return 'failed';
      }
      return 'delivered';
    } catch (error) {
      // Only the error class is logged: driver messages can embed the request URL.
      this.logger.warn(
        { alertCode: code, component, reason: error instanceof Error ? error.name : 'unknown' },
        'Alert delivery failed',
      );
      return 'failed';
    }
  }

  private pruneExpired(now: number, cooldownMs: number): void {
    if (this.lastSentAt.size <= MAX_COOLDOWN_ENTRIES) {
      return;
    }
    for (const [key, sentAt] of this.lastSentAt) {
      if (now - sentAt >= cooldownMs) {
        this.lastSentAt.delete(key);
      }
    }
  }
}

function safeText(value: string): string {
  return String(value).slice(0, MAX_FIELD_LENGTH);
}
