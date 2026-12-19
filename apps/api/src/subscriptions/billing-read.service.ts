import { Inject, Injectable } from '@nestjs/common';
import {
  CAPABILITIES,
  entitlementValuesSchema,
  type AdminSubscriptionListResponse,
  type AdminSubscriptionQuery,
  type BillingInterval,
  type BillingPageQuery,
  type Capability,
  type CurrentSubscriptionDto,
  type PaymentListResponse,
  type SubscriptionStatus,
  type SupportedCurrency,
  type WebhookEventListResponse,
  type WebhookEventState,
} from '@saas/contracts';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import { toSubscriptionDto, type CancelTargetRow } from './subscription.service';

/**
 * Read models for the customer and staff billing views (Requirement 14.1).
 *
 * Every tenant query filters on `tenant_id` explicitly as well as relying on RLS: a platform staff
 * member's session satisfies the staff select policies, so RLS alone would not confine a staff user
 * who happens to be scoped to a tenant. Lists use keyset pagination on `(created_at desc, id desc)`
 * with an opaque cursor that carries the full-precision timestamp as text.
 */

const TIMESTAMP_TEXT = `to_char(%C at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const CURSOR_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f-]{36})$/u;

export interface Cursor {
  readonly at: string;
  readonly id: string;
}

export function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

/** Returns null for anything that is not a cursor this service issued. */
export function decodeCursor(value: string | undefined): Cursor | null | 'absent' {
  if (value === undefined) return 'absent';
  const match = CURSOR_PATTERN.exec(Buffer.from(value, 'base64url').toString('utf8'));
  return match === null ? null : { at: match[1] as string, id: match[2] as string };
}

interface PagedRows<T> {
  readonly rows: T[];
  readonly next: string | null;
}

function page<T extends { cursor_at: string; id: string }>(rows: T[], limit: number): PagedRows<T> {
  const more = rows.length > limit;
  const visible = more ? rows.slice(0, limit) : rows;
  const last = visible[visible.length - 1];
  return {
    rows: visible,
    next: more && last !== undefined ? encodeCursor(last.cursor_at, last.id) : null,
  };
}

/** A malformed cursor reads as "no more pages" rather than an error oracle. */
function emptyPage(): { items: never[]; nextCursor: null } {
  return { items: [], nextCursor: null };
}

interface CurrentRow extends CancelTargetRow {
  plan_name: string;
  interval: BillingInterval;
  currency: string;
  amount_minor: string;
}

interface PaymentRow {
  id: string;
  subscription_id: string;
  amount_minor: string;
  currency: string;
  status: string;
  provider_created_at: Date;
  receipt_url: string | null;
  mismatch: boolean;
  cursor_at: string;
}

@Injectable()
export class BillingReadService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** The newest live subscription, else the newest overall, else null. */
  async getCurrentSubscription(
    tenantId: string,
    userId: string,
  ): Promise<CurrentSubscriptionDto | null> {
    return runScoped(this.database, { userId, tenantId }, async (tx) => {
      const result = await tx.query<CurrentRow>(
        `select s.id, s.tenant_id, s.price_id, s.plan_version_id, s.provider_subscription_id, s.status,
                s.cancel_at_period_end, s.current_period_start, s.current_period_end, s.past_due_since,
                s.created_at, v.name as plan_name, p.interval, p.currency::text as currency,
                p.amount_minor::text as amount_minor
           from billing_subscriptions s
           join billing_plan_versions v on v.id = s.plan_version_id
           join billing_plan_prices p on p.id = s.price_id
          where s.tenant_id = $1
          order by (s.status in ('pending', 'active', 'past_due')) desc, s.created_at desc, s.id desc
          limit 1`,
        [tenantId],
      );
      const row = result.rows[0];
      if (row === undefined) return null;

      const entitlementRows = await tx.query<{ capability: Capability; value_json: unknown }>(
        `select capability, value_json from billing_plan_entitlements where plan_version_id = $1`,
        [row.plan_version_id],
      );
      const known = new Set<string>(CAPABILITIES);
      const entitlements = entitlementValuesSchema.parse(
        Object.fromEntries(
          entitlementRows.rows
            .filter((entry) => known.has(entry.capability))
            .map((entry) => [entry.capability, entry.value_json]),
        ),
      );
      return {
        ...toSubscriptionDto(row),
        planName: row.plan_name,
        interval: row.interval,
        currency: row.currency.trim() as SupportedCurrency,
        amountMinor: row.amount_minor,
        entitlements,
      };
    });
  }

  async listPayments(
    tenantId: string,
    userId: string,
    query: Pick<BillingPageQuery, 'cursor' | 'limit'>,
  ): Promise<PaymentListResponse> {
    const cursor = decodeCursor(query.cursor);
    if (cursor === null) return emptyPage();
    return runScoped(this.database, { userId, tenantId }, async (tx) => {
      const params: unknown[] = [tenantId, query.limit + 1];
      let keyset = '';
      if (cursor !== 'absent') {
        params.push(cursor.at, cursor.id);
        keyset = `and (created_at, id) < ($3::timestamptz, $4::uuid)`;
      }
      const result = await tx.query<PaymentRow>(
        `select id, subscription_id, amount_minor::text as amount_minor, currency::text as currency,
                status, coalesce(provider_created_at, created_at) as provider_created_at, receipt_url,
                mismatch, ${TIMESTAMP_TEXT.replace('%C', 'created_at')} as cursor_at
           from billing_payments
          where tenant_id = $1 ${keyset}
          order by created_at desc, id desc
          limit $2`,
        params,
      );
      const { rows, next } = page(result.rows, query.limit);
      return {
        items: rows.map((row) => ({
          id: row.id,
          subscriptionId: row.subscription_id,
          amountMinor: row.amount_minor,
          currency: row.currency.trim(),
          status: row.status,
          providerCreatedAt: row.provider_created_at.toISOString(),
          receiptUrl: row.receipt_url,
          mismatch: row.mismatch,
        })),
        nextCursor: next,
      };
    });
  }
}

interface AdminSubscriptionRow extends CancelTargetRow {
  cursor_at: string;
}

interface WebhookRow {
  id: string;
  provider: string;
  provider_event_id: string;
  event_type: string;
  state: WebhookEventState;
  signature_verified: boolean;
  failure_reason: string | null;
  received_at: Date;
  processed_at: Date | null;
  cursor_at: string;
}

/** Staff-only lists. The staff select policies (0014) decide visibility; the route decides who may call. */
@Injectable()
export class BillingAdminReadService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async listSubscriptions(
    staffUserId: string,
    query: Pick<AdminSubscriptionQuery, 'cursor' | 'limit' | 'tenantId' | 'status'>,
  ): Promise<AdminSubscriptionListResponse> {
    const cursor = decodeCursor(query.cursor);
    if (cursor === null) return emptyPage();
    return runScoped(this.database, { userId: staffUserId, tenantId: null }, async (tx) => {
      const params: unknown[] = [query.limit + 1];
      const conditions: string[] = [];
      if (query.tenantId !== undefined) {
        params.push(query.tenantId);
        conditions.push(`tenant_id = $${params.length}::uuid`);
      }
      if (query.status !== undefined) {
        params.push(query.status satisfies SubscriptionStatus);
        conditions.push(`status = $${params.length}`);
      }
      if (cursor !== 'absent') {
        params.push(cursor.at, cursor.id);
        conditions.push(
          `(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
        );
      }
      const result = await tx.query<AdminSubscriptionRow>(
        `select id, tenant_id, price_id, plan_version_id, provider_subscription_id, status,
                cancel_at_period_end, current_period_start, current_period_end, past_due_since,
                created_at, ${TIMESTAMP_TEXT.replace('%C', 'created_at')} as cursor_at
           from billing_subscriptions
          ${conditions.length === 0 ? '' : `where ${conditions.join(' and ')}`}
          order by created_at desc, id desc
          limit $1`,
        params,
      );
      const { rows, next } = page(result.rows, query.limit);
      return { items: rows.map((row) => toSubscriptionDto(row)), nextCursor: next };
    });
  }

  /** Ledger rows only: the table stores no payload, and none is selected here. */
  async listWebhookEvents(
    staffUserId: string,
    query: Pick<BillingPageQuery, 'cursor' | 'limit'>,
  ): Promise<WebhookEventListResponse> {
    const cursor = decodeCursor(query.cursor);
    if (cursor === null) return emptyPage();
    return runScoped(this.database, { userId: staffUserId, tenantId: null }, async (tx) => {
      const params: unknown[] = [query.limit + 1];
      let keyset = '';
      if (cursor !== 'absent') {
        params.push(cursor.at, cursor.id);
        keyset = `where (received_at, id) < ($2::timestamptz, $3::uuid)`;
      }
      const result = await tx.query<WebhookRow>(
        `select id, provider, provider_event_id, event_type, state, signature_verified, failure_reason,
                received_at, processed_at, ${TIMESTAMP_TEXT.replace('%C', 'received_at')} as cursor_at
           from billing_webhook_events
          ${keyset}
          order by received_at desc, id desc
          limit $1`,
        params,
      );
      const { rows, next } = page(result.rows, query.limit);
      return {
        items: rows.map((row) => ({
          id: row.id,
          provider: row.provider,
          providerEventId: row.provider_event_id,
          eventType: row.event_type,
          state: row.state,
          signatureVerified: row.signature_verified,
          failureReason: row.failure_reason,
          receivedAt: row.received_at.toISOString(),
          processedAt: row.processed_at === null ? null : row.processed_at.toISOString(),
        })),
        nextCursor: next,
      };
    });
  }
}
