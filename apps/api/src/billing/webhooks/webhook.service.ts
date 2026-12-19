import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Logger } from 'pino';
import { RateLimitService } from '../../auth/rate-limit.service';
import { ROOT_LOGGER } from '../../common/logging/logging.module';
import { DatabaseService } from '../../database/database.service';
import { SubscriptionService } from '../../subscriptions/subscription.service';
import {
  PAYMENT_PROVIDER,
  type MappedProviderEvent,
  type PaymentProvider,
} from '../provider/payment-provider';
import { ProviderError } from '../provider/provider.errors';
import { RAZORPAY_PROVIDER_NAME } from '../provider/razorpay.constants';
import { WebhookMappingError } from '../provider/webhook-mapper';

export type WebhookOutcome = 'processed' | 'quarantined' | 'duplicate';

const EVENT_TYPE_SHAPE = /^[A-Za-z0-9._:-]{1,100}$/u;
const EVENT_ID_HEADER = 'x-razorpay-event-id';
/** Event id used only to separate "bad signature" from "bad event id header". */
const PROBE_EVENT_ID = 'probe';

interface RecordedEvent {
  id: string;
  state: string;
  is_new: boolean;
}

function badRequest(reason: string, message: string): BadRequestException {
  return new BadRequestException({
    code: 'VALIDATION_ERROR',
    message,
    reason,
    details: [{ path: 'webhook', message: reason }],
  });
}

/**
 * Webhook ingestion (Requirement 7).
 *
 * Order: verify the signature over the raw bytes, then parse, then persist the event in the ledger,
 * then apply. Database access is detached (no tenant scope): the ledger is written only through the
 * two narrow SECURITY DEFINER functions, and tenant data is touched by `SubscriptionService` inside
 * its own tenant-scoped transaction. Logs carry the event id, type and outcome only.
 */
@Injectable()
export class WebhookService {
  private readonly logger: Logger;

  constructor(
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(SubscriptionService) private readonly subscriptions: SubscriptionService,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
  ) {
    this.logger = rootLogger.child({ component: 'billing-webhook' });
  }

  async handle(
    rawBody: Buffer,
    headers: IncomingHttpHeaders,
    sourceIp: string,
  ): Promise<WebhookOutcome> {
    const eventId = await this.verify(rawBody, headers, sourceIp);

    let mapped: MappedProviderEvent;
    try {
      mapped = this.provider.mapWebhookEvent(rawBody);
    } catch (error) {
      if (!(error instanceof WebhookMappingError)) throw this.unexpected(eventId, 'unknown', error);
      await this.quarantineMalformed(eventId, rawBody);
      this.logger.warn({ eventId, outcome: 'malformed' }, 'Webhook body rejected');
      throw badRequest('webhook_body_invalid', 'Webhook body is not a valid event');
    }
    mapped.eventId = eventId;
    const type = EVENT_TYPE_SHAPE.test(mapped.type) ? mapped.type : 'invalid_type';

    let recorded: RecordedEvent;
    try {
      recorded = await this.record(eventId, type, rawBody, mapped.createdAtEpochS);
    } catch (error) {
      throw this.unexpected(eventId, type, error);
    }
    if (recorded.state === 'processed' || recorded.state === 'quarantined') {
      this.logger.info({ eventId, type, outcome: 'duplicate' }, 'Webhook already handled');
      return 'duplicate';
    }

    try {
      const outcome = await this.subscriptions.applyVerifiedProviderEvent(mapped, recorded.id);
      this.logger.info({ eventId, type, outcome }, 'Webhook handled');
      return outcome;
    } catch (error) {
      await this.markFailed(recorded.id, eventId, type);
      throw this.unexpected(eventId, type, error);
    }
  }

  /** Returns the verified event id, or throws the HTTP error for the failure. */
  private async verify(
    rawBody: Buffer,
    headers: IncomingHttpHeaders,
    sourceIp: string,
  ): Promise<string> {
    try {
      return this.provider.verifyWebhook(rawBody, headers).eventId;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw this.unexpected(null, 'unknown', error);
      if (error.code === 'not_configured') {
        throw new ServiceUnavailableException({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Webhook receiver is not configured',
        });
      }
      if (error.code !== 'invalid_signature') throw this.unexpected(null, 'unknown', error);
    }

    // The adapter reports a bad signature and a bad event id header the same way. Re-check with a
    // known-good event id: when that passes, the signature was valid and only the header is wrong,
    // which is a plain 400 that must not consume the invalid-signature budget.
    if (this.signatureIsValid(rawBody, headers)) {
      throw badRequest('event_id_missing', 'Webhook event identifier header is missing or invalid');
    }

    const decision = await this.rateLimit.consume(
      this.rateLimit.sensitiveBucket('billing-webhook-invalid', 'razorpay', sourceIp),
    );
    this.logger.warn({ outcome: 'invalid_signature' }, 'Webhook signature rejected');
    if (!decision.allowed) {
      throw new HttpException(
        { code: 'RATE_LIMITED', message: 'Too many invalid webhook requests' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw badRequest('signature_invalid', 'Webhook signature is missing or invalid');
  }

  private signatureIsValid(rawBody: Buffer, headers: IncomingHttpHeaders): boolean {
    try {
      this.provider.verifyWebhook(rawBody, { ...headers, [EVENT_ID_HEADER]: PROBE_EVENT_ID });
      return true;
    } catch {
      return false;
    }
  }

  private async record(
    eventId: string,
    type: string,
    rawBody: Buffer,
    createdAtEpochS: number | null,
  ): Promise<RecordedEvent> {
    const result = await this.database.query<RecordedEvent>(
      `select id, state, is_new
         from billing_record_webhook_event($1, $2, $3, $4, to_timestamp($5::double precision))`,
      [
        RAZORPAY_PROVIDER_NAME,
        eventId,
        type,
        createHash('sha256').update(rawBody).digest('hex'),
        createdAtEpochS ?? Math.floor(Date.now() / 1000),
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('webhook ledger returned no row');
    return row;
  }

  /** A verified but unmappable body is stored `quarantined` only when an event id header exists. */
  private async quarantineMalformed(eventId: string, rawBody: Buffer): Promise<void> {
    try {
      const recorded = await this.record(eventId, 'invalid_type', rawBody, null);
      await this.database.query(`select billing_finish_webhook_event($1, 'quarantined', $2)`, [
        recorded.id,
        'malformed_body',
      ]);
    } catch (error) {
      throw this.unexpected(eventId, 'invalid_type', error);
    }
  }

  /** Separate connection and transaction from the failed attempt, which has already rolled back. */
  private async markFailed(id: string, eventId: string, type: string): Promise<void> {
    try {
      await this.database.query(`select billing_finish_webhook_event($1, 'failed', $2)`, [
        id,
        'processing_error',
      ]);
    } catch {
      this.logger.error({ eventId, type, outcome: 'mark_failed_error' }, 'Webhook mark failed');
    }
  }

  /** Logs the event id and type only, never the error message or payload, and returns a 500. */
  private unexpected(eventId: string | null, type: string, error: unknown): HttpException {
    if (error instanceof HttpException) return error;
    this.logger.error(
      {
        eventId,
        type,
        outcome: 'error',
        errorName: error instanceof Error ? error.name : 'unknown',
      },
      'Webhook processing failed',
    );
    return new InternalServerErrorException({
      code: 'INTERNAL_ERROR',
      message: 'Webhook processing failed',
    });
  }
}
