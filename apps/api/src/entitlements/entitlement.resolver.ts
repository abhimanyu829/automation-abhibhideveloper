import { Inject, Injectable } from '@nestjs/common';
import type { Capability, EntitlementDecision, SubscriptionStatus } from '@saas/contracts';
import { ConfigService } from '../config/config.module';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import { accessDecision } from './access-decision';
import { throwForDecision } from './entitlement.errors';

/**
 * The one place that answers "may this tenant do this, under its plan?" (Requirement 11).
 *
 * Depends on `database` and `config` only: it never imports billing, ai or a provider, so the AI and
 * tenancy modules can depend on it without a cycle and AI start-up never needs provider credentials.
 */

/** The smaller of the policy RPM and the plan RPM. A null/absent plan value leaves the policy alone. */
export function effectiveRpm(policyRpm: number, entitlementRpm: number | null | undefined): number {
  return entitlementRpm === null || entitlementRpm === undefined
    ? policyRpm
    : Math.min(policyRpm, entitlementRpm);
}

/** The AI view of a plan: the decision for `ai.enabled` plus the restrictions the plan carries. */
export interface AiPlanEntitlement {
  readonly decision: EntitlementDecision;
  /** null = the plan sets no model restriction. */
  readonly allowedModels: readonly string[] | null;
  readonly rpmLimit: number | null;
}

interface SubscriptionRow {
  readonly plan_version_id: string;
  readonly status: SubscriptionStatus;
  readonly cancel_at_period_end: boolean;
  readonly current_period_start: Date | null;
  readonly current_period_end: Date | null;
  readonly past_due_since: Date | null;
}

interface Loaded {
  readonly subscription: SubscriptionRow | null;
  readonly values: ReadonlyMap<string, unknown>;
  readonly workspaceCount: number | null;
}

const iso = (d: Date | null): string | null =>
  d !== null && Number.isFinite(d.getTime()) ? d.toISOString() : null;

@Injectable()
export class EntitlementResolver {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  private get enforced(): boolean {
    return this.config.config.billing.enforcement === 'on';
  }

  async resolve(
    tenantId: string,
    capability: Capability,
    now: Date = new Date(),
  ): Promise<EntitlementDecision> {
    return (await this.evaluate(tenantId, capability, now, false)).decision;
  }

  /** Resolves, and throws the typed error when the decision denies. */
  async assertAllowed(
    tenantId: string,
    capability: Capability,
    _context?: Record<string, unknown>,
  ): Promise<EntitlementDecision> {
    const decision = await this.resolve(tenantId, capability);
    if (!decision.allowed) throwForDecision(decision);
    return decision;
  }

  /**
   * Refuses a new workspace when the tenant is at `workspace.max_count`. A no-op while enforcement is
   * off. Counts non-archived workspaces.
   */
  async assertWorkspaceCapacity(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<EntitlementDecision> {
    if (!this.enforced) {
      return {
        allowed: true,
        code: 'enforcement_disabled',
        capability: 'workspace.max_count',
        planVersionId: null,
        limit: null,
        remaining: null,
        validFrom: null,
        validUntil: null,
      };
    }
    const { decision } = await this.evaluate(tenantId, 'workspace.max_count', now, true);
    if (!decision.allowed) throwForDecision(decision);
    return decision;
  }

  /** The `ai.enabled` decision plus the model allow-list and RPM cap the plan carries. */
  async resolveAi(tenantId: string, now: Date = new Date()): Promise<AiPlanEntitlement> {
    const { decision, values } = await this.evaluate(tenantId, 'ai.enabled', now, false);
    const models = values.get('ai.allowed_models');
    const rpm = values.get('ai.rpm_limit');
    return {
      decision,
      allowedModels:
        Array.isArray(models) && models.every((m) => typeof m === 'string')
          ? (models as string[])
          : null,
      rpmLimit: typeof rpm === 'number' && Number.isFinite(rpm) ? rpm : null,
    };
  }

  private async load(tenantId: string, countWorkspaces: boolean): Promise<Loaded> {
    return runScoped(this.database, { userId: '', tenantId }, async (tx) => {
      const sub = (
        await tx.query<SubscriptionRow>(
          `select plan_version_id, status, cancel_at_period_end, current_period_start,
                  current_period_end, past_due_since
             from billing_subscriptions
            where tenant_id = $1
            order by (status in ('canceled', 'expired')) asc, created_at desc, id desc
            limit 1`,
          [tenantId],
        )
      ).rows[0];
      if (sub === undefined) {
        return { subscription: null, values: new Map(), workspaceCount: null };
      }
      const entitlements = await tx.query<{ capability: string; value_json: unknown }>(
        `select capability, value_json from billing_plan_entitlements where plan_version_id = $1`,
        [sub.plan_version_id],
      );
      let workspaceCount: number | null = null;
      if (countWorkspaces) {
        const counted = await tx.query<{ n: number }>(
          `select count(*)::int as n from workspaces where tenant_id = $1 and status <> 'archived'`,
          [tenantId],
        );
        workspaceCount = counted.rows[0]?.n ?? 0;
      }
      return {
        subscription: sub,
        values: new Map(entitlements.rows.map((r) => [r.capability, r.value_json])),
        workspaceCount,
      };
    });
  }

  private async evaluate(
    tenantId: string,
    capability: Capability,
    now: Date,
    countWorkspaces: boolean,
  ): Promise<{ decision: EntitlementDecision; values: ReadonlyMap<string, unknown> }> {
    const enforced = this.enforced;
    const base = {
      capability,
      planVersionId: null,
      limit: null,
      remaining: null,
      validFrom: null,
      validUntil: null,
    } as const;
    const empty: ReadonlyMap<string, unknown> = new Map();

    let loaded: Loaded;
    try {
      loaded = await this.load(tenantId, countWorkspaces && enforced);
    } catch {
      return {
        decision: { ...base, allowed: false, code: 'entitlement_unavailable' },
        values: empty,
      };
    }

    const sub = loaded.subscription;
    if (sub === null) {
      return {
        decision: enforced
          ? { ...base, allowed: false, code: 'no_subscription' }
          : { ...base, allowed: true, code: 'enforcement_disabled' },
        values: empty,
      };
    }

    const access = accessDecision({
      status: sub.status,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      currentPeriodEnd: sub.current_period_end,
      pastDueSince: sub.past_due_since,
      now,
      graceDays: this.config.config.billing.pastDueGraceDays,
    });

    const value = loaded.values.get(capability);
    const inPlan =
      value !== undefined && value !== null && !(capability === 'ai.enabled' && value === false);
    const limit =
      (capability === 'workspace.max_count' ||
        capability === 'ai.rpm_limit' ||
        capability === 'ai.period_tokens') &&
      typeof value === 'number'
        ? value
        : null;
    const reported = {
      capability,
      planVersionId: sub.plan_version_id,
      limit,
      remaining: null as number | null,
      validFrom: iso(sub.current_period_start),
      validUntil: access.validUntil,
    };

    if (!enforced) {
      return {
        decision: { ...reported, allowed: true, code: 'enforcement_disabled' },
        values: loaded.values,
      };
    }
    if (!access.allowed) {
      return {
        decision: { ...reported, allowed: false, code: access.code },
        values: loaded.values,
      };
    }
    if (!inPlan) {
      return {
        decision: { ...reported, allowed: false, code: 'capability_not_in_plan' },
        values: loaded.values,
      };
    }
    if (capability === 'workspace.max_count' && limit !== null && loaded.workspaceCount !== null) {
      const remaining = Math.max(0, limit - loaded.workspaceCount);
      return {
        decision:
          loaded.workspaceCount >= limit
            ? { ...reported, remaining: 0, allowed: false, code: 'limit_reached' }
            : { ...reported, remaining, allowed: true, code: 'allowed' },
        values: loaded.values,
      };
    }
    return { decision: { ...reported, allowed: true, code: 'allowed' }, values: loaded.values };
  }
}
