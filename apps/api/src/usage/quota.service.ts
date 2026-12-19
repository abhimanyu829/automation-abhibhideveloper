import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import { resolvePeriod, type UsagePeriod } from './period';
import { QuotaExceededError, QuotaUnavailableError } from './quota.errors';

/**
 * Token quota reservations for the AI runtime.
 *
 * Reservation is made against the output cap only. Input tokens are known only after the provider
 * answers, so the cap may be exceeded by the input tokens of requests that are in flight at the time.
 *
 * Serialisation: every reservation for one tenant and period takes the same transaction-scoped advisory
 * lock, so concurrent requests cannot both read a stale total. Settled usage is read from
 * `ai_usage_events`; reservations in `reserved` state count only while younger than the stale window.
 *
 * Failure posture: any store failure surfaces as `QuotaUnavailableError` (fail closed).
 */

/** A `reserved` row older than this is ignored in the active sum (crash between usage write and settle). */
const STALE_WINDOW = '15 minutes';

export interface QuotaReserveParams {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly limit: bigint;
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly quantity: bigint;
}

@Injectable()
export class QuotaService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** The metering period for the tenant: subscription period when present, else the UTC calendar month. */
  async currentPeriod(
    tenantId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<UsagePeriod> {
    try {
      return await runScoped(this.database, { userId, tenantId }, async (tx) => {
        const sub = await tx.query<{ s: Date; e: Date }>(
          `select current_period_start as s, current_period_end as e
             from billing_subscriptions
            where tenant_id = $1 and status in ('active', 'past_due')
              and current_period_start is not null and current_period_end is not null
            order by created_at desc, id desc
            limit 1`,
          [tenantId],
        );
        const row = sub.rows[0];
        return resolvePeriod(row === undefined ? null : { start: row.s, end: row.e }, now);
      });
    } catch {
      throw new QuotaUnavailableError();
    }
  }

  async reserve(
    params: QuotaReserveParams,
  ): Promise<{ readonly reservationId: string; readonly reused: boolean }> {
    try {
      return await runScoped(
        this.database,
        { userId: params.userId, tenantId: params.tenantId },
        async (tx) => {
          await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
            `usage-quota:${params.tenantId}:ai_tokens:${params.periodStart.toISOString()}`,
          ]);

          const existing = await tx.query<{ id: string }>(
            `select id from usage_quota_reservations where request_id = $1`,
            [params.requestId],
          );
          if (existing.rows[0] !== undefined) {
            return { reservationId: existing.rows[0].id, reused: true };
          }

          const used = await tx.query<{ total: string }>(
            `select coalesce(sum(coalesce(prompt_tokens, 0) + coalesce(completion_tokens, 0)), 0)::text
                      as total
               from ai_usage_events
              where tenant_id = $1 and created_at >= $2 and created_at < $3`,
            [params.tenantId, params.periodStart, params.periodEnd],
          );
          const active = await tx.query<{ total: string }>(
            `select coalesce(sum(reserved_qty), 0)::text as total
               from usage_quota_reservations
              where tenant_id = $1 and resource = 'ai_tokens' and state = 'reserved'
                and period_start = $2 and period_end = $3
                and created_at > now() - interval '${STALE_WINDOW}'`,
            [params.tenantId, params.periodStart, params.periodEnd],
          );
          const usedQty = BigInt(used.rows[0]?.total ?? '0');
          const activeQty = BigInt(active.rows[0]?.total ?? '0');
          if (usedQty + activeQty + params.quantity > params.limit) {
            throw new QuotaExceededError();
          }

          const id = randomUUID();
          const inserted = await tx.query(
            `insert into usage_quota_reservations
               (id, tenant_id, workspace_id, request_id, resource, period_start, period_end,
                reserved_qty, state, created_by_user_id)
             values ($1, $2, $3, $4, 'ai_tokens', $5, $6, $7, 'reserved', $8)
             on conflict (request_id) do nothing`,
            [
              id,
              params.tenantId,
              params.workspaceId,
              params.requestId,
              params.periodStart,
              params.periodEnd,
              params.quantity.toString(),
              params.userId,
            ],
          );
          if (inserted.rowCount !== 1) {
            throw new QuotaUnavailableError();
          }
          return { reservationId: id, reused: false };
        },
      );
    } catch (error) {
      if (error instanceof QuotaExceededError || error instanceof QuotaUnavailableError) {
        throw error;
      }
      throw new QuotaUnavailableError();
    }
  }

  /** `reserved` to `settled`. A reservation that is already final is left alone. */
  async settle(
    tenantId: string,
    userId: string,
    reservationId: string,
    actualTokens: bigint,
  ): Promise<void> {
    try {
      await runScoped(this.database, { userId, tenantId }, async (tx) => {
        await tx.query(
          `update usage_quota_reservations
              set state = 'settled', final_qty = greatest($2::bigint, 0), settled_at = now()
            where id = $1 and state = 'reserved'`,
          [reservationId, actualTokens.toString()],
        );
      });
    } catch {
      throw new QuotaUnavailableError();
    }
  }

  /**
   * `reserved` to `released`. A reservation that is already final is left alone.
   * `reason` is accepted for call-site clarity; the table has no column for it.
   */
  async release(
    tenantId: string,
    userId: string,
    reservationId: string,
    _reason: string,
  ): Promise<void> {
    try {
      await runScoped(this.database, { userId, tenantId }, async (tx) => {
        await tx.query(
          `update usage_quota_reservations
              set state = 'released', final_qty = 0, settled_at = now()
            where id = $1 and state = 'reserved'`,
          [reservationId],
        );
      });
    } catch {
      throw new QuotaUnavailableError();
    }
  }
}
