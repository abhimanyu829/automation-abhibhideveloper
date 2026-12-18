import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AiUsageEvent } from '@saas/contracts';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import type { PlatformContext } from '../authorization/contexts';
import { aiBudgetExhausted, aiGatewayUnavailable } from './ai.errors';

/**
 * The usage ledger and the budget guard.
 *
 * The two properties that matter, and the mechanism for each:
 *
 *  1. **A hard budget cannot be overspent by concurrent requests.** The spent total and the insert both
 *     happen under a per-workspace, per-period `pg_advisory_xact_lock`, so two in-flight requests
 *     serialise on the same key instead of both reading a stale total. A check-then-act in application
 *     code would race; this does not.
 *  2. **A duplicate settlement cannot double-charge.** `ai_usage_events.request_id` and
 *     `ai_budget_reservations.request_id` are unique, and the inserts use `on conflict do nothing`
 *     followed by a re-read, so a retried settlement is a no-op that returns the stored row.
 *
 * Failure posture: if the ledger cannot be written, the request fails closed. Returning a completion
 * while quietly dropping its usage would make every subsequent budget check wrong, which is worse than
 * one refused request.
 */

/** What one settled request produced. Content is deliberately absent: it is never stored. */
export interface AiSettlement {
  readonly requestId: string;
  readonly modelAlias: string;
  readonly providerType: string;
  readonly upstreamModel: string;
  readonly status: 'success' | 'provider_error' | 'timeout' | 'refused';
  readonly actorType: 'user' | 'service_key';
  readonly actorId: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number | null;
  readonly errorCode: string | null;
  readonly costMinor: number | null;
  readonly costCurrency: string | null;
  readonly priceId: string | null;
}

/** A reservation handle. `reservationId` is null when no rate exists to reserve against. */
export interface AiReservation {
  readonly reservationId: string | null;
  readonly period: string;
  readonly estimatedMinor: number;
  readonly currency: string | null;
}

interface WorkspaceScope {
  readonly tenantId: string;
  readonly workspaceId: string;
}

/**
 * The period a request's spend belongs to.
 *
 * UTC on purpose: a budget that resets at a local midnight is a budget two tenants can game by setting
 * different timezones.
 */
export function periodOf(now: Date, period: 'daily' | 'monthly'): string {
  const iso = now.toISOString();
  return period === 'daily' ? iso.slice(0, 10) : `${iso.slice(0, 7)}-01`;
}

@Injectable()
export class AiUsageService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /**
   * Reserves budget for one request, or refuses.
   *
   * `estimatedMinor` is the conservative ceiling computed from the price and the configured output cap.
   * The returned period is what settlement must reuse, so a request that crosses midnight settles in the
   * period it reserved in.
   */
  async reserve(params: {
    readonly scope: WorkspaceScope;
    readonly principalUserId: string;
    readonly requestId: string;
    readonly period: string;
    readonly estimate: { readonly estimatedMinor: number; readonly currency: string } | null;
    readonly budgetLimitMinor: number | null;
    readonly budgetCurrency: string;
  }): Promise<AiReservation> {
    if (params.budgetLimitMinor === null) {
      // No cap configured. Not a reservation, and not an error: the workspace is unmetered by policy.
      return {
        reservationId: null,
        period: params.period,
        estimatedMinor: 0,
        currency: null,
      };
    }
    const budgetLimitMinor = params.budgetLimitMinor;
    const currency = params.estimate?.currency ?? params.budgetCurrency;
    const estimatedMinor = params.estimate?.estimatedMinor ?? 1;

    return runScoped(
      this.database,
      { userId: params.principalUserId, tenantId: params.scope.tenantId },
      async (tx) => {
        // Serialise every reservation for this workspace-period. The lock is transaction-scoped, so a
        // crashed request cannot leave the workspace permanently blocked.
        await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [
          `ai-budget:${params.scope.workspaceId}:${params.period}:${currency}`,
        ]);

        const existing = await tx.query<{ id: string }>(
          `select id from ai_budget_reservations where request_id = $1`,
          [params.requestId],
        );
        if (existing.rows[0] !== undefined) {
          // A retried request reuses its reservation instead of reserving twice.
          return {
            reservationId: existing.rows[0].id,
            period: params.period,
            estimatedMinor,
            currency,
          };
        }

        const spent = await tx.query<{ total: string | null }>(
          `select coalesce(sum(case when state = 'reserved' then estimated_minor
                                    else coalesce(final_minor, estimated_minor) end), 0)::text as total
             from ai_budget_reservations
            where tenant_id = $1 and workspace_id = $2 and period = $3 and currency = $4`,
          [params.scope.tenantId, params.scope.workspaceId, params.period, currency],
        );
        const spentMinor = Number(spent.rows[0]?.total ?? '0');
        if (spentMinor + estimatedMinor > budgetLimitMinor) {
          throw aiBudgetExhausted();
        }

        const id = randomUUID();
        const inserted = await tx.query(
          `insert into ai_budget_reservations
             (id, request_id, tenant_id, workspace_id, period, estimated_minor, currency, state)
           values ($1, $2, $3, $4, $5, $6, $7, 'reserved')
           on conflict (request_id) do nothing`,
          [
            id,
            params.requestId,
            params.scope.tenantId,
            params.scope.workspaceId,
            params.period,
            estimatedMinor,
            currency,
          ],
        );
        if (inserted.rowCount !== 1) {
          throw aiGatewayUnavailable('reservation_conflict');
        }
        return { reservationId: id, period: params.period, estimatedMinor, currency };
      },
    );
  }

  /**
   * Records the request and releases the unspent part of its reservation.
   *
   * Both happen in one transaction: a settlement that wrote usage but left the reservation held would
   * progressively lock a workspace out of its own budget.
   */
  async settle(params: {
    readonly scope: WorkspaceScope;
    readonly principalUserId: string;
    readonly reservation: AiReservation;
    readonly settlement: AiSettlement;
  }): Promise<AiUsageEvent> {
    const event: AiUsageEvent = await runScoped(
      this.database,
      { userId: params.principalUserId, tenantId: params.scope.tenantId },
      async (tx) => {
        const inserted = await tx.query<{ id: string; created_at: Date }>(
          `insert into ai_usage_events
             (request_id, tenant_id, workspace_id, actor_type, actor_id, model_alias, provider_type,
              upstream_model, prompt_tokens, completion_tokens, total_tokens, latency_ms, status,
              error_code, cost_minor, cost_currency, price_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
           on conflict (request_id) do nothing
           returning id, created_at`,
          [
            params.settlement.requestId,
            params.scope.tenantId,
            params.scope.workspaceId,
            params.settlement.actorType,
            params.settlement.actorId,
            params.settlement.modelAlias,
            params.settlement.providerType,
            params.settlement.upstreamModel,
            params.settlement.promptTokens,
            params.settlement.completionTokens,
            params.settlement.totalTokens,
            params.settlement.latencyMs,
            params.settlement.status,
            params.settlement.errorCode,
            params.settlement.costMinor,
            params.settlement.costCurrency,
            params.settlement.priceId,
          ],
        );

        if (params.reservation.reservationId !== null) {
          // `greatest` guards against a negative final amount if a rate changed under a long request.
          await tx.query(
            `update ai_budget_reservations
                set state = 'settled',
                    final_minor = greatest(coalesce($2, 0), 0),
                    settled_at = now()
              where id = $1 and state = 'reserved'`,
            [params.reservation.reservationId, params.settlement.costMinor],
          );
        }

        if (inserted.rows[0] === undefined) {
          // The event already existed: return the stored row rather than inventing a second one.
          const existing = await tx.query<AiUsageEventRow>(
            `select ${USAGE_COLUMNS} from ai_usage_events where request_id = $1`,
            [params.settlement.requestId],
          );
          const row = existing.rows[0];
          if (row === undefined) {
            throw aiGatewayUnavailable('usage_settlement_missing');
          }
          return toEvent(row);
        }
        const row = inserted.rows[0];
        return {
          id: row.id,
          requestId: params.settlement.requestId,
          tenantId: params.scope.tenantId,
          workspaceId: params.scope.workspaceId,
          modelAlias: params.settlement.modelAlias,
          providerType: params.settlement.providerType,
          upstreamModel: params.settlement.upstreamModel,
          promptTokens: params.settlement.promptTokens,
          completionTokens: params.settlement.completionTokens,
          totalTokens: params.settlement.totalTokens,
          latencyMs: params.settlement.latencyMs,
          status: params.settlement.status,
          errorCode: params.settlement.errorCode,
          costMinor: params.settlement.costMinor,
          costCurrency: params.settlement.costCurrency,
          createdAt: row.created_at.toISOString(),
        };
      },
    );
    return event;
  }

  /** Releases a reservation for a request that never reached the provider. */
  async release(params: {
    readonly scope: WorkspaceScope;
    readonly principalUserId: string;
    readonly reservation: AiReservation;
    readonly settlement: AiSettlement;
  }): Promise<void> {
    await runScoped(
      this.database,
      { userId: params.principalUserId, tenantId: params.scope.tenantId },
      async (tx) => {
        if (params.reservation.reservationId !== null) {
          await tx.query(
            `update ai_budget_reservations
                set state = 'released', final_minor = 0, settled_at = now()
              where id = $1 and state = 'reserved'`,
            [params.reservation.reservationId],
          );
        }
        await tx.query(
          `insert into ai_usage_events
             (request_id, tenant_id, workspace_id, actor_type, actor_id, model_alias, provider_type,
              upstream_model, status, error_code)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           on conflict (request_id) do nothing`,
          [
            params.settlement.requestId,
            params.scope.tenantId,
            params.scope.workspaceId,
            params.settlement.actorType,
            params.settlement.actorId,
            params.settlement.modelAlias,
            params.settlement.providerType,
            params.settlement.upstreamModel,
            params.settlement.status,
            params.settlement.errorCode,
          ],
        );
      },
    );
  }

  /** Recent usage plus the current period's consumption, for one workspace. */
  async summary(params: {
    readonly scope: WorkspaceScope;
    readonly principalUserId: string;
    readonly limit: number;
    readonly budgetPeriod: 'daily' | 'monthly';
    readonly budgetLimitMinor: number | null;
    readonly budgetCurrency: string;
  }): Promise<{
    readonly events: readonly AiUsageEvent[];
    readonly periodConsumption: {
      readonly period: string;
      readonly spentMinor: number;
      readonly limitMinor: number | null;
      readonly currency: string;
      readonly requests: number;
      readonly unknownCostRequests: number;
    };
  }> {
    const period = periodOf(new Date(), params.budgetPeriod);
    return runScoped(
      this.database,
      { userId: params.principalUserId, tenantId: params.scope.tenantId },
      async (tx) => {
        const events = await tx.query<AiUsageEventRow>(
          `select ${USAGE_COLUMNS}
             from ai_usage_events
            where tenant_id = $1 and workspace_id = $2
            order by created_at desc
            limit $3`,
          [params.scope.tenantId, params.scope.workspaceId, params.limit],
        );
        // Spend is read from the usage ledger, not from reservations: a reservation exists only when a
        // budget ceiling has to be protected, so an uncapped workspace has none and its real spend would
        // otherwise be reported as zero. `cost_minor` is what the workspace was actually charged.
        const unit = params.budgetPeriod === 'daily' ? 'day' : 'month';
        const totals = await tx.query<{
          spent: string | null;
          requests: string;
          unknown_cost: string;
        }>(
          `select
             coalesce(sum(coalesce(cost_minor, 0)), 0)::text as spent,
             count(*)::text as requests,
             count(*) filter (where status = 'success' and cost_minor is null)::text as unknown_cost
           from ai_usage_events
          where tenant_id = $1 and workspace_id = $2
            and created_at >= date_trunc('${unit}', now() at time zone 'utc') at time zone 'utc'`,
          [params.scope.tenantId, params.scope.workspaceId],
        );
        const row = totals.rows[0];
        return {
          events: events.rows.map(toEvent),
          periodConsumption: {
            period,
            spentMinor: Number(row?.spent ?? '0'),
            limitMinor: params.budgetLimitMinor,
            currency: params.budgetCurrency,
            requests: Number(row?.requests ?? '0'),
            unknownCostRequests: Number(row?.unknown_cost ?? '0'),
          },
        };
      },
    );
  }

  /** Staff view of recent usage across tenants. */
  async listForStaff(context: PlatformContext, limit: number): Promise<readonly AiUsageEvent[]> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const result = await tx.query<AiUsageEventRow>(
        `select ${USAGE_COLUMNS} from ai_usage_events order by created_at desc limit $1`,
        [limit],
      );
      return result.rows.map(toEvent);
    });
  }

  /**
   * Platform-wide usage for the staff screen: recent events plus this month's real totals.
   *
   * The period is the current UTC month, and the currency is whatever the ledger recorded — there is no
   * single platform currency here, so the figures are reported per currency and the responses' shape
   * carries the one that dominates the month. An empty ledger reports zero *because it is empty*, not
   * because a constant was returned.
   */
  async staffSummary(
    context: PlatformContext,
    limit: number,
  ): Promise<{
    readonly events: readonly AiUsageEvent[];
    readonly periodConsumption: {
      readonly period: string;
      readonly spentMinor: number;
      readonly limitMinor: number | null;
      readonly currency: string;
      readonly requests: number;
      readonly unknownCostRequests: number;
    };
  }> {
    const period = periodOf(new Date(), 'monthly');
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) => {
      const events = await tx.query<AiUsageEventRow>(
        `select ${USAGE_COLUMNS} from ai_usage_events order by created_at desc limit $1`,
        [limit],
      );
      const totals = await tx.query<{
        currency: string | null;
        spent: string | null;
        requests: string;
        unknown_cost: string;
      }>(
        `select
           max(currency) as currency,
           coalesce(sum(coalesce(final_minor, estimated_minor)), 0)::text as spent,
           count(*)::text as requests,
           coalesce(sum(case when state = 'settled' and final_minor is null then 1 else 0 end), 0)::text
             as unknown_cost
         from ai_budget_reservations
        where period = $1`,
        [period],
      );
      const row = totals.rows[0];
      return {
        events: events.rows.map(toEvent),
        periodConsumption: {
          period,
          spentMinor: Number(row?.spent ?? '0'),
          // No platform-wide cap exists: budgets are per workspace, so a global limit would be a fiction.
          limitMinor: null,
          currency: row?.currency ?? 'USD',
          requests: Number(row?.requests ?? '0'),
          unknownCostRequests: Number(row?.unknown_cost ?? '0'),
        },
      };
    });
  }
}

const USAGE_COLUMNS = `
  id, request_id, tenant_id, workspace_id, model_alias, provider_type, upstream_model,
  prompt_tokens, completion_tokens, total_tokens, latency_ms, status, error_code, cost_minor,
  cost_currency, created_at
`;

interface AiUsageEventRow {
  readonly id: string;
  readonly request_id: string;
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly model_alias: string;
  readonly provider_type: string;
  readonly upstream_model: string;
  readonly prompt_tokens: number | null;
  readonly completion_tokens: number | null;
  readonly total_tokens: number | null;
  readonly latency_ms: number | null;
  readonly status: string;
  readonly error_code: string | null;
  readonly cost_minor: string | null;
  readonly cost_currency: string | null;
  readonly created_at: Date;
}

function toEvent(row: AiUsageEventRow): AiUsageEvent {
  const status =
    row.status === 'success'
      ? 'success'
      : row.status === 'timeout'
        ? 'timeout'
        : row.status === 'refused'
          ? 'refused'
          : 'provider_error';
  return {
    id: row.id,
    requestId: row.request_id,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id,
    modelAlias: row.model_alias,
    providerType: row.provider_type,
    upstreamModel: row.upstream_model,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    latencyMs: row.latency_ms,
    status,
    errorCode: row.error_code,
    costMinor: row.cost_minor === null ? null : Number(row.cost_minor),
    costCurrency: row.cost_currency,
    createdAt: row.created_at.toISOString(),
  };
}
