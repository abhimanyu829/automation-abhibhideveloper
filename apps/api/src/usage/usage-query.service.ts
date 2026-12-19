import { Inject, Injectable } from '@nestjs/common';
import {
  usageSummarySchema,
  type Capability,
  type EntitlementDecision,
  type UsageItem,
  type UsageResourceType,
  type UsageSummary,
  type UsageUnit,
} from '@saas/contracts';
import { DatabaseService } from '../database/database.service';
import { EntitlementResolver } from '../entitlements/entitlement.resolver';
import { runScoped } from '../tenancy/scoped-transaction';
import { limitState } from './limit-state';
import { resolvePeriod, type UsagePeriod } from './period';
import { UsageRangeInvalidError, UsageTargetNotFoundError } from './usage.errors';

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 366;

export interface UsageSummaryInput {
  /** Verified caller. For staff this is the staff user id. */
  readonly userId: string;
  /** Verified (customer) or explicitly targeted (staff) tenant. */
  readonly tenantId: string;
  readonly workspaceId?: string | undefined;
  /** Staff only. Bounded to 366 days. */
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
  /** True when a staff member reads another tenant; unknown tenants are then a 404. */
  readonly staff?: boolean | undefined;
  readonly now?: Date | undefined;
}

type Source<T> = { ok: true; value: T } | { ok: false };

async function guarded<T>(work: () => Promise<T>): Promise<Source<T>> {
  try {
    return { ok: true, value: await work() };
  } catch {
    return { ok: false };
  }
}

interface Limit {
  /** True when the resolver could not answer; the limit is then unknown, not absent. */
  readonly unknown: boolean;
  readonly value: bigint | null;
}

const UNMETERED: ReadonlyArray<{ resourceType: UsageResourceType; unit: UsageUnit }> = [
  { resourceType: 'workflow_execution', unit: 'count' },
  { resourceType: 'worker_runtime_ms', unit: 'milliseconds' },
  { resourceType: 'storage_bytes', unit: 'bytes' },
  { resourceType: 'active_concurrency', unit: 'count' },
];

function toLimit(decision: EntitlementDecision | null): Limit {
  if (decision === null || decision.code === 'entitlement_unavailable') {
    return { unknown: true, value: null };
  }
  const raw = decision.limit;
  return {
    unknown: false,
    value: typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? BigInt(raw) : null,
  };
}

@Injectable()
export class UsageQueryService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(EntitlementResolver) private readonly resolver: EntitlementResolver,
  ) {}

  async getSummary(input: UsageSummaryInput): Promise<UsageSummary> {
    const now = input.now ?? new Date();
    const scope = { userId: input.userId, tenantId: input.tenantId };
    const workspaceId = input.workspaceId ?? null;

    // Target and period are prerequisites: a failure here is a real error, not an item failure.
    const period = await runScoped(this.database, scope, async (tx) => {
      if (input.staff === true) {
        const tenant = await tx.query(`select 1 from tenants where id = $1`, [input.tenantId]);
        if ((tenant.rowCount ?? 0) !== 1) throw new UsageTargetNotFoundError();
      }
      if (workspaceId !== null) {
        const ws = await tx.query(`select 1 from workspaces where id = $1 and tenant_id = $2`, [
          workspaceId,
          input.tenantId,
        ]);
        if ((ws.rowCount ?? 0) !== 1) throw new UsageTargetNotFoundError();
      }
      const sub = await tx.query<{ s: Date; e: Date }>(
        `select current_period_start as s, current_period_end as e
           from billing_subscriptions
          where tenant_id = $1 and status in ('active', 'past_due')
            and current_period_start is not null and current_period_end is not null
          order by created_at desc, id desc
          limit 1`,
        [input.tenantId],
      );
      const row = sub.rows[0];
      return resolvePeriod(row === undefined ? null : { start: row.s, end: row.e }, now);
    });
    const window = this.applyRange(period, input.from, input.to);

    const [tokens, workspaces, tokenLimit, workspaceLimit] = await Promise.all([
      guarded(() =>
        runScoped(this.database, scope, async (tx) => {
          const params: unknown[] = [input.tenantId, window.start, window.end];
          let filter = '';
          if (workspaceId !== null) {
            params.push(workspaceId);
            filter = ' and workspace_id = $4';
          }
          const res = await tx.query<{ input: string; output: string }>(
            `select coalesce(sum(prompt_tokens), 0)::text as input,
                    coalesce(sum(completion_tokens), 0)::text as output
               from ai_usage_events
              where tenant_id = $1 and created_at >= $2 and created_at < $3${filter}`,
            params,
          );
          const row = res.rows[0];
          return { input: BigInt(row?.input ?? '0'), output: BigInt(row?.output ?? '0') };
        }),
      ),
      guarded(() =>
        runScoped(this.database, scope, async (tx) => {
          const res = await tx.query<{ n: string }>(
            `select count(*)::text as n from workspaces where tenant_id = $1 and status <> 'archived'`,
            [input.tenantId],
          );
          return BigInt(res.rows[0]?.n ?? '0');
        }),
      ),
      this.limitFor(input.tenantId, 'ai.period_tokens', now),
      this.limitFor(input.tenantId, 'workspace.max_count', now),
    ]);

    const items: UsageItem[] = [];
    if (tokens.ok) {
      items.push(
        this.metered('ai_input_tokens', 'tokens', tokens.value.input, {
          unknown: false,
          value: null,
        }),
        this.metered('ai_output_tokens', 'tokens', tokens.value.output, {
          unknown: false,
          value: null,
        }),
        this.metered(
          'ai_tokens_total',
          'tokens',
          tokens.value.input + tokens.value.output,
          tokenLimit,
        ),
      );
    } else {
      items.push(
        this.failed('ai_input_tokens', 'tokens'),
        this.failed('ai_output_tokens', 'tokens'),
        this.failed('ai_tokens_total', 'tokens'),
      );
    }
    items.push(
      workspaces.ok
        ? this.metered('workspaces', 'count', workspaces.value, workspaceLimit)
        : this.failed('workspaces', 'count'),
    );
    for (const u of UNMETERED) {
      items.push({
        resourceType: u.resourceType,
        unit: u.unit,
        status: 'unavailable',
        reason: 'BLOCKED_SOURCE_NOT_AVAILABLE',
        quantity: null,
        limit: null,
        limitState: 'not_supported',
      });
    }

    return usageSummarySchema.parse({
      tenantId: input.tenantId,
      workspaceId,
      period: {
        start: window.start.toISOString(),
        end: window.end.toISOString(),
        source: window.source,
      },
      items,
    });
  }

  private applyRange(period: UsagePeriod, from?: Date, to?: Date): UsagePeriod {
    if (from === undefined && to === undefined) return period;
    const start = from ?? period.start;
    const end = to ?? period.end;
    const span = end.getTime() - start.getTime();
    if (!(span > 0) || span > MAX_RANGE_DAYS * DAY_MS) throw new UsageRangeInvalidError();
    return { start, end, source: period.source };
  }

  private async limitFor(tenantId: string, capability: Capability, now: Date): Promise<Limit> {
    const decision = await guarded(() => this.resolver.resolve(tenantId, capability, now));
    return toLimit(decision.ok ? decision.value : null);
  }

  private metered(
    resourceType: UsageResourceType,
    unit: UsageUnit,
    quantity: bigint,
    limit: Limit,
  ): UsageItem {
    const base = {
      resourceType,
      unit,
      quantity: quantity.toString(),
      limit: limit.value === null ? null : limit.value.toString(),
    };
    if (limit.unknown) {
      // The quantity is real; only the limit could not be resolved, so it is never presented as
      // "no limit" or as a state derived from one.
      return {
        ...base,
        status: 'unavailable',
        reason: 'SOURCE_ERROR',
        limitState: 'not_configured',
      };
    }
    return {
      ...base,
      status: 'measured',
      limitState: limitState(quantity, limit.value, true),
    };
  }

  private failed(resourceType: UsageResourceType, unit: UsageUnit): UsageItem {
    return {
      resourceType,
      unit,
      status: 'unavailable',
      reason: 'SOURCE_ERROR',
      quantity: null,
      limit: null,
      limitState: 'not_configured',
    };
  }
}
