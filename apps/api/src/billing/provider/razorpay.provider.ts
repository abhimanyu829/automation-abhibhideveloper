import type { IncomingHttpHeaders } from 'node:http';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { BillingInterval } from '@saas/contracts';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/parse-env';
import { DatabaseService } from '../../database/database.service';
import { withTransaction } from '../../database/transaction';
import type {
  MappedProviderEvent,
  PaymentProvider,
  ProviderSubscriptionSnapshot,
  ProviderSubscriptionStatus,
  PublishedPrice,
} from './payment-provider';
import {
  ProviderError,
  providerErrorFromFailure,
  providerErrorFromTransport,
} from './provider.errors';
import {
  RAZORPAY_API_BASE_URL,
  RAZORPAY_BASE_URL_OVERRIDE,
  RAZORPAY_CANCEL_BODY_FLAG,
  RAZORPAY_PLAN_ID_PATTERN,
  RAZORPAY_PLAN_INTERVAL,
  RAZORPAY_PLAN_PERIOD,
  RAZORPAY_PROVIDER_NAME,
  RAZORPAY_SUBSCRIPTION_ID_PATTERN,
  RAZORPAY_SUBSCRIPTION_STATUSES,
  RAZORPAY_TOTAL_COUNT,
} from './razorpay.constants';
import { verifyRazorpaySignature } from './signature';
import { mapWebhookEvent } from './webhook-mapper';

type JsonObject = Record<string, unknown>;

const PLAN_NAME_MAX_LENGTH = 100;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/u;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Razorpay Subscriptions over Node `fetch` (no SDK). Credentials come from configuration
 * only. No credential, header or provider body is ever copied into an error or a log.
 */
@Injectable()
export class RazorpayProvider implements PaymentProvider {
  private readonly baseUrl: string;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Optional() @Inject(RAZORPAY_BASE_URL_OVERRIDE) baseUrlOverride?: string,
  ) {
    this.baseUrl = RazorpayProvider.resolveBaseUrl(config, baseUrlOverride);
  }

  /** Default is the pinned https URL. A loopback http override is allowed outside production only. */
  private static resolveBaseUrl(config: AppConfig, override: string | undefined): string {
    if (override === undefined) return RAZORPAY_API_BASE_URL;
    const url = new URL(override);
    const loopbackHttp = url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(loopbackHttp && config.environment === 'test')) {
      throw new Error('Razorpay base URL override must be https (loopback http only in test)');
    }
    return override.replace(/\/+$/u, '');
  }

  get status(): 'configured' | 'not_configured' {
    return this.config.billing.razorpay === null ? 'not_configured' : 'configured';
  }

  async ensureProviderPlan(price: PublishedPrice): Promise<{ providerPlanId: string }> {
    this.requireConfigured();
    const client = await this.database.connect();
    try {
      // A transaction-scoped advisory lock keyed by price serialises concurrent callers, so
      // the second caller sees the committed mapping and never creates a second plan.
      return await withTransaction(client, null, async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `billing_provider_plan:${RAZORPAY_PROVIDER_NAME}:${price.priceId}`,
        ]);
        const existing = await tx.query<{ provider_plan_id: string }>(
          `select provider_plan_id from billing_provider_plans
            where price_id = $1 and provider = $2`,
          [price.priceId, RAZORPAY_PROVIDER_NAME],
        );
        const found = existing.rows[0];
        if (found !== undefined) {
          return { providerPlanId: found.provider_plan_id };
        }
        const created = await this.request('POST', '/plans', {
          period: RAZORPAY_PLAN_PERIOD[price.interval],
          interval: RAZORPAY_PLAN_INTERVAL,
          item: {
            name: price.planName.slice(0, PLAN_NAME_MAX_LENGTH),
            amount: this.toMinorUnits(price.amountMinor),
            currency: price.currency,
          },
          notes: { price_id: price.priceId },
        });
        const providerPlanId = created['id'];
        if (typeof providerPlanId !== 'string' || !RAZORPAY_PLAN_ID_PATTERN.test(providerPlanId)) {
          throw new ProviderError('unexpected_response');
        }
        // Insert-only mapping. The lock makes a conflict impossible; do-nothing keeps an
        // unexpected duplicate from overwriting an existing row.
        await tx.query(
          `insert into billing_provider_plans (price_id, provider, provider_plan_id)
           values ($1, $2, $3) on conflict (price_id) do nothing`,
          [price.priceId, RAZORPAY_PROVIDER_NAME, providerPlanId],
        );
        return { providerPlanId };
      });
    } finally {
      client.release();
    }
  }

  async createCheckout(input: {
    providerPlanId: string;
    checkoutId: string;
    interval: BillingInterval;
  }): Promise<{ providerSubscriptionId: string; hostedUrl: string }> {
    this.requireConfigured();
    if (!RAZORPAY_PLAN_ID_PATTERN.test(input.providerPlanId)) {
      throw new ProviderError('request_rejected');
    }
    const body = await this.request('POST', '/subscriptions', {
      plan_id: input.providerPlanId,
      total_count: RAZORPAY_TOTAL_COUNT[input.interval],
      quantity: 1,
      customer_notify: true,
      notes: { checkout_id: input.checkoutId },
    });
    const id = body['id'];
    const shortUrl = body['short_url'];
    if (
      typeof id !== 'string' ||
      !RAZORPAY_SUBSCRIPTION_ID_PATTERN.test(id) ||
      typeof shortUrl !== 'string' ||
      !this.isHttpsUrl(shortUrl)
    ) {
      throw new ProviderError('unexpected_response');
    }
    return { providerSubscriptionId: id, hostedUrl: shortUrl };
  }

  async fetchSubscription(providerSubscriptionId: string): Promise<ProviderSubscriptionSnapshot> {
    this.requireConfigured();
    this.assertSubscriptionId(providerSubscriptionId);
    const body = await this.request('GET', `/subscriptions/${providerSubscriptionId}`);
    return this.toSnapshot(body);
  }

  async cancelSubscription(
    providerSubscriptionId: string,
    atCycleEnd: boolean,
  ): Promise<ProviderSubscriptionSnapshot> {
    this.requireConfigured();
    this.assertSubscriptionId(providerSubscriptionId);
    const body = await this.request('POST', `/subscriptions/${providerSubscriptionId}/cancel`, {
      [RAZORPAY_CANCEL_BODY_FLAG]: atCycleEnd,
    });
    return this.toSnapshot(body);
  }

  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): { eventId: string } {
    const credentials = this.config.billing.razorpay;
    if (credentials === null) {
      throw new ProviderError('not_configured');
    }
    const signature = headerValue(headers, 'x-razorpay-signature');
    if (!verifyRazorpaySignature(rawBody, signature, credentials.webhookSecret)) {
      throw new ProviderError('invalid_signature');
    }
    const eventId = headerValue(headers, 'x-razorpay-event-id');
    if (eventId === undefined || !EVENT_ID_PATTERN.test(eventId)) {
      throw new ProviderError('invalid_signature');
    }
    return { eventId };
  }

  mapWebhookEvent(rawBody: Buffer): MappedProviderEvent {
    return mapWebhookEvent(rawBody);
  }

  // â”€â”€ internals â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  private requireConfigured(): void {
    if (this.config.billing.razorpay === null) {
      throw new ProviderError('not_configured');
    }
  }

  private assertSubscriptionId(id: string): void {
    // Also prevents path injection into the request URL.
    if (!RAZORPAY_SUBSCRIPTION_ID_PATTERN.test(id)) {
      throw new ProviderError('request_rejected');
    }
  }

  private isHttpsUrl(value: string): boolean {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }

  private toMinorUnits(amountMinor: string): number {
    const amount = Number(amountMinor);
    if (!/^[1-9][0-9]{0,18}$/u.test(amountMinor) || !Number.isSafeInteger(amount)) {
      throw new ProviderError('request_rejected');
    }
    return amount;
  }

  private toSnapshot(body: JsonObject): ProviderSubscriptionSnapshot {
    const id = body['id'];
    const status = body['status'];
    if (
      typeof id !== 'string' ||
      !RAZORPAY_SUBSCRIPTION_ID_PATTERN.test(id) ||
      typeof status !== 'string' ||
      !(RAZORPAY_SUBSCRIPTION_STATUSES as readonly string[]).includes(status)
    ) {
      throw new ProviderError('unexpected_response');
    }
    const paidCount = body['paid_count'];
    return {
      providerSubscriptionId: id,
      status: status as ProviderSubscriptionStatus,
      currentStartEpochS: this.optionalEpoch(body['current_start']),
      currentEndEpochS: this.optionalEpoch(body['current_end']),
      paidCount:
        typeof paidCount === 'number' && Number.isSafeInteger(paidCount) && paidCount >= 0
          ? paidCount
          : 0,
    };
  }

  private optionalEpoch(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
    throw new ProviderError('unexpected_response');
  }

  /** One bounded HTTPS call. Errors are mapped to a closed code set; nothing is echoed. */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    payload?: JsonObject,
  ): Promise<JsonObject> {
    const credentials = this.config.billing.razorpay;
    if (credentials === null) {
      throw new ProviderError('not_configured');
    }
    const authorization = `Basic ${Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString('base64')}`;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization,
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.billing.providerTimeoutMs),
      });
    } catch (error) {
      throw providerErrorFromTransport(error);
    }

    const status = response.status;
    if (status < 200 || status >= 300) {
      // Body and headers are never passed on.
      throw providerErrorFromFailure({ status });
    }

    try {
      const parsed: unknown = JSON.parse(await response.text());
      if (!isObject(parsed)) throw new ProviderError('unexpected_response', status);
      return parsed;
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError('unexpected_response', status);
    }
  }
}
