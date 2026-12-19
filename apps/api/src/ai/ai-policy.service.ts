import { Inject, Injectable } from '@nestjs/common';
import type { UpsertAiWorkspacePolicyRequest, AiWorkspaceAccessResponse } from '@saas/contracts';
import type { Transaction } from '../database/transaction';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import { AuditService } from '../audit/audit.service';
import type { PlatformContext } from '../authorization/contexts';
import type { AiPriceRate } from './ai.cost';
import { aiAccessDisabled, aiModelNotAllowed, aiModelNotAllowedReason } from './ai.errors';
import { priceRateOf, type PriceRow } from './ai-config.service';
import { effectiveRpm } from '../entitlements/entitlement.resolver';
import { AiEntitlementPort } from './ai-entitlement.port';

/**
 * The policy layer: the one place that decides whether a request may reach a provider.
 *
 * Every check here happens **before** the gateway is called, and every check fails closed. If the
 * policy row cannot be read, the model is not in the allow-list, or the alias is disabled, the caller
 * gets a typed refusal and no provider is contacted. That ordering is the security property; the
 * reservation and the usage ledger come after it because they cost money to run.
 */

/** The model the request resolved to, from the catalogue. */
export interface AiResolvedModel {
  readonly alias: string;
  readonly providerType: string;
  readonly gatewayProvider: string;
  readonly upstreamModel: string;
  readonly maxOutputTokens: number | null;
  readonly price: AiPriceRate | null;
}

/** The full answer the runtime needs. Immutable and server-derived. */
export interface AiResolvedPolicy {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly enabled: boolean;
  readonly requestsPerMinute: number;
  readonly maxOutputTokens: number;
  readonly budgetPeriod: 'daily' | 'monthly';
  readonly budgetLimitMinor: number | null;
  readonly budgetCurrency: string;
  readonly model: AiResolvedModel;
}

interface PolicyRow {
  readonly enabled: boolean;
  readonly allowed_model_aliases: unknown;
  readonly default_model_alias: string | null;
  readonly requests_per_minute: number;
  readonly max_output_tokens: number;
  readonly budget_period: string;
  readonly budget_limit_minor: string | null;
  readonly budget_currency: string;
}

/** The catalogue row, before the provider row is joined in by hand. */
interface ModelRow {
  readonly id: string;
  readonly alias: string;
  readonly provider_config_id: string;
  readonly upstream_model: string;
  readonly max_output_tokens: number | null;
}

/** The provider columns the request path needs: type, gateway mapping. No secret material. */
interface RuntimeProviderRow {
  readonly provider_type: string;
  readonly gateway_provider: string;
}

@Injectable()
export class AiPolicyResolver {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AiEntitlementPort) private readonly entitlements: AiEntitlementPort,
  ) {}

  /**
   * Resolves policy + model for one request.
   *
   * Runs in a **tenant-scoped** transaction with the requesting principal, so the RLS policies on
   * `ai_workspace_policies` apply exactly as they do for tenancy: a row from another tenant is
   * invisible, not merely unselected.
   */
  async resolve(params: {
    readonly userId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly requestedModel: string;
    readonly requestId: string;
  }): Promise<AiResolvedPolicy> {
    const resolved = await runScoped(
      this.database,
      { userId: params.userId, tenantId: params.tenantId },
      async (tx) => {
        const policy = await tx.query<PolicyRow>(
          `select enabled, allowed_model_aliases, default_model_alias, requests_per_minute,
                  max_output_tokens, budget_period, budget_limit_minor, budget_currency
             from ai_workspace_policies
            where tenant_id = $1 and workspace_id = $2`,
          [params.tenantId, params.workspaceId],
        );
        const policyRow = policy.rows[0];
        if (policyRow === undefined) {
          // No policy is not "allow": it is an unconfigured workspace.
          throw aiAccessDisabled('policy_missing');
        }

        const allowed = Array.isArray(policyRow.allowed_model_aliases)
          ? policyRow.allowed_model_aliases.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];

        // The workspace must be active as well: an archived workspace keeps its policy row, and
        // honouring requests for it would let a retired workspace keep spending.
        const workspace = await tx.query<{ status: string }>(
          `select status from workspaces where id = $1 and tenant_id = $2`,
          [params.workspaceId, params.tenantId],
        );
        const workspaceStatus = workspace.rows[0]?.status;
        if (workspaceStatus !== 'active') {
          throw aiAccessDisabled(`workspace_${workspaceStatus ?? 'missing'}`);
        }

        if (!policyRow.enabled) {
          throw aiAccessDisabled('policy_disabled');
        }
        if (!allowed.includes(params.requestedModel)) {
          throw aiModelNotAllowedReason('model_not_in_policy');
        }

        // Two reads rather than one join, because the two failures mean different things and a join
        // would collapse them. The catalogue row is visible to a tenant-scoped transaction when it is
        // enabled (0011); the provider row is visible when it is active (0012). A missing catalogue row
        // is a configuration fault, while a missing provider row means an administrator disabled that
        // provider — a policy state the caller is told apart from it.
        const model = await tx.query<ModelRow>(
          `select id, alias, provider_config_id, upstream_model, max_output_tokens
             from ai_model_catalog
            where alias = $1 and enabled`,
          [params.requestedModel],
        );
        const modelRow = model.rows[0];
        if (modelRow === undefined) {
          throw aiModelNotAllowedReason('model_not_in_catalogue');
        }

        const provider = await tx.query<RuntimeProviderRow>(
          `select provider_type, gateway_provider
             from ai_provider_configs
            where id = $1 and status = 'active'`,
          [modelRow.provider_config_id],
        );
        const providerRow = provider.rows[0];
        if (providerRow === undefined) {
          throw aiAccessDisabled('provider_disabled');
        }

        const price = await tx.query<PriceRow>(
          `select id, model_id, currency, input_per_million_minor, output_per_million_minor,
                  minor_units_per_major, source, verified, effective_from
             from ai_model_prices
            where model_id = $1 and effective_to is null and effective_from <= now()
            order by effective_from desc
            limit 1`,
          [modelRow.id],
        );

        return {
          policy: policyRow,
          model: { ...modelRow, ...providerRow },
          price: price.rows[0] ?? null,
        };
      },
    );

    // Phase 8 plugs subscription entitlements in here. Until it exists the port answers `allowed` with
    // `reason: 'no_policy'`, and this call therefore cannot change the decision — but the seam is real
    // and is exercised by a test, so the wiring is proven rather than promised.
    const entitlement = await this.entitlements.check({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      capability: 'ai.chat',
    });
    if (!entitlement.allowed) {
      throw aiAccessDisabled(`entitlement_${entitlement.reason}`);
    }

    // A plan may restrict which model aliases a tenant can use; the policy allow-list cannot widen it.
    if (
      entitlement.allowedModels !== undefined &&
      !entitlement.allowedModels.includes(params.requestedModel)
    ) {
      throw aiModelNotAllowedReason('model_not_in_plan');
    }

    const requested = params.requestedModel;
    const catalogueMax = resolved.model.max_output_tokens;
    const policyMax = resolved.policy.max_output_tokens;
    return {
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      enabled: true,
      requestsPerMinute: effectiveRpm(resolved.policy.requests_per_minute, entitlement.rpmLimit),
      // The smaller of the two caps wins: a policy cannot widen a catalogue limit.
      maxOutputTokens: catalogueMax === null ? policyMax : Math.min(policyMax, catalogueMax),
      budgetPeriod: resolved.policy.budget_period === 'daily' ? 'daily' : 'monthly',
      budgetLimitMinor:
        resolved.policy.budget_limit_minor === null
          ? null
          : Number(resolved.policy.budget_limit_minor),
      budgetCurrency: resolved.policy.budget_currency,
      model: {
        alias: requested,
        providerType: resolved.model.provider_type,
        gatewayProvider: resolved.model.gateway_provider,
        upstreamModel: resolved.model.upstream_model,
        maxOutputTokens: catalogueMax,
        price: resolved.price === null ? null : priceRateOf(resolved.price),
      },
    };
  }

  // ── staff administration ──────────────────────────────────────────────────

  /**
   * Verifies that this caller may act on this workspace, before anything is read or spent.
   *
   * A **service key** is bound to one workspace: naming a different one is refused, because the binding
   * is the whole point of the credential.
   *
   * A **session caller** must hold an active `workspace_memberships` row. The check is a query against
   * tenancy data, not a header, which is why a caller cannot reach another tenant's workspace by editing
   * a body.
   */
  async assertWorkspaceAccess(params: {
    readonly actorType: 'user' | 'service_key';
    readonly scopeUserId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    /** The workspace the credential itself is bound to, when it is a service key. */
    readonly boundWorkspaceId?: string;
  }): Promise<void> {
    if (params.actorType === 'service_key') {
      if (params.boundWorkspaceId !== undefined && params.boundWorkspaceId !== params.workspaceId) {
        throw aiAccessDisabled('key_workspace_mismatch');
      }
      return;
    }
    const status = await runScoped(
      this.database,
      { userId: params.scopeUserId, tenantId: params.tenantId },
      async (tx) => {
        const result = await tx.query<{ status: string }>(
          `select wm.status
             from workspace_memberships wm
             join workspaces w on w.id = wm.workspace_id and w.tenant_id = wm.tenant_id
            where wm.user_id = $1 and wm.workspace_id = $2 and wm.tenant_id = $3`,
          [params.scopeUserId, params.workspaceId, params.tenantId],
        );
        return result.rows[0]?.status ?? null;
      },
    );
    if (status !== 'active') {
      // A non-member learns nothing about whether the workspace exists.
      throw aiAccessDisabled(status === null ? 'membership_missing' : `membership_${status}`);
    }
  }

  /** The workspace's own view of its AI policy, for the runtime `GET /ai/access` route. */
  async accessForCaller(
    principal: {
      readonly actorType: 'user' | 'service_key';
      readonly scopeUserId: string;
      readonly tenantId: string;
      readonly workspaceId: string | null;
    },
    workspaceId: string,
  ): Promise<AiWorkspaceAccessResponse> {
    await this.assertWorkspaceAccess({
      actorType: principal.actorType,
      scopeUserId: principal.scopeUserId,
      tenantId: principal.tenantId,
      workspaceId,
      ...(principal.workspaceId === null ? {} : { boundWorkspaceId: principal.workspaceId }),
    });

    const row = await runScoped(
      this.database,
      { userId: principal.scopeUserId, tenantId: principal.tenantId },
      async (tx) => this.readPolicy(tx, principal.tenantId, workspaceId),
    );
    if (row === null) {
      throw aiAccessDisabled('policy_missing');
    }
    return {
      tenantId: principal.tenantId,
      workspaceId,
      enabled: row.enabled,
      allowedModelAliases: Array.isArray(row.allowed_model_aliases)
        ? row.allowed_model_aliases.filter((entry): entry is string => typeof entry === 'string')
        : [],
      defaultModelAlias: row.default_model_alias,
      requestsPerMinute: row.requests_per_minute,
      maxOutputTokens: row.max_output_tokens,
      budgetPeriod: row.budget_period === 'daily' ? 'daily' : 'monthly',
      budgetLimitMinor: row.budget_limit_minor === null ? null : Number(row.budget_limit_minor),
      budgetCurrency: row.budget_currency,
    };
  }

  async upsert(context: PlatformContext, input: UpsertAiWorkspacePolicyRequest): Promise<void> {
    // Tenant-scoped for the same reason as key issuance: `workspaces` is readable only inside its own
    // tenant, and verifying the binding is what stops a policy being attached to a workspace that does not
    // belong to the tenant an administrator named.
    await runScoped(
      this.database,
      { userId: context.userId, tenantId: input.tenantId },
      async (tx) => {
        const workspace = await tx.query<{ id: string }>(
          `select id from workspaces where id = $1 and tenant_id = $2`,
          [input.workspaceId, input.tenantId],
        );
        if (workspace.rows[0] === undefined) {
          throw aiAccessDisabled('workspace_not_in_tenant');
        }
        // Every allowed alias must exist in the catalogue, or a policy could name a model that can never
        // resolve and the refusal would blame the caller on every request.
        if (input.allowedModelAliases.length > 0) {
          const known = await tx.query<{ alias: string }>(
            `select alias from ai_model_catalog where alias = any($1::text[])`,
            [input.allowedModelAliases],
          );
          const knownAliases = new Set(known.rows.map((row) => row.alias));
          const unknown = input.allowedModelAliases.filter(
            (alias: string) => !knownAliases.has(alias),
          );
          if (unknown.length > 0) {
            throw aiModelNotAllowed();
          }
        }
        await tx.query(
          `insert into ai_workspace_policies
           (tenant_id, workspace_id, enabled, allowed_model_aliases, default_model_alias,
            requests_per_minute, max_output_tokens, budget_period, budget_limit_minor, budget_currency)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
         on conflict (tenant_id, workspace_id) do update
           set enabled = excluded.enabled,
               allowed_model_aliases = excluded.allowed_model_aliases,
               default_model_alias = excluded.default_model_alias,
               requests_per_minute = excluded.requests_per_minute,
               max_output_tokens = excluded.max_output_tokens,
               budget_period = excluded.budget_period,
               budget_limit_minor = excluded.budget_limit_minor,
               budget_currency = excluded.budget_currency,
               updated_at = now()`,
          [
            input.tenantId,
            input.workspaceId,
            input.enabled,
            JSON.stringify(input.allowedModelAliases),
            input.defaultModelAlias,
            input.requestsPerMinute,
            input.maxOutputTokens,
            input.budgetPeriod,
            input.budgetLimitMinor,
            input.budgetCurrency,
          ],
        );
        await this.audit.record(tx, {
          action: 'ai.policy.updated',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          targetType: 'ai_workspace_policy',
          targetId: input.workspaceId,
          metadata: {
            enabled: input.enabled,
            allowedModelAliases: input.allowedModelAliases,
            requestsPerMinute: input.requestsPerMinute,
            maxOutputTokens: input.maxOutputTokens,
            budgetPeriod: input.budgetPeriod,
            budgetLimitMinor: input.budgetLimitMinor,
          },
        });
      },
    );
  }

  async list(context: PlatformContext): Promise<readonly Record<string, unknown>[]> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, async (tx) =>
      (await tx.query(`select * from ai_workspace_policies order by created_at desc`)).rows.map(
        (row) => ({ ...(row as Record<string, unknown>) }),
      ),
    );
  }

  /** Reads one policy without the request-path refusals: staff use only. */
  async readPolicy(
    tx: Transaction,
    tenantId: string,
    workspaceId: string,
  ): Promise<PolicyRow | null> {
    const result = await tx.query<PolicyRow>(
      `select enabled, allowed_model_aliases, default_model_alias, requests_per_minute,
              max_output_tokens, budget_period, budget_limit_minor, budget_currency
         from ai_workspace_policies
        where tenant_id = $1 and workspace_id = $2`,
      [tenantId, workspaceId],
    );
    return result.rows[0] ?? null;
  }
}
