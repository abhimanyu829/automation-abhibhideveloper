import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AiModelSummary,
  AiProviderConnectionTestResponse,
  AiProviderSummary,
  CreateAiModelPriceRequest,
  CreateAiModelRequest,
  CreateAiProviderRequest,
  UpdateAiModelRequest,
  UpdateAiProviderRequest,
} from '@saas/contracts';
import type { Transaction } from '../database/transaction';
import { DatabaseService } from '../database/database.service';
import { runScoped } from '../tenancy/scoped-transaction';
import { AuditService } from '../audit/audit.service';
import type { PlatformContext } from '../authorization/contexts';
import type { AiGatewayClient } from './ai-gateway.client';
import { aiConflict, aiModelNotFound, aiProviderNotFound } from './ai.errors';
import type { AiPriceRate } from './ai.cost';

/**
 * The provider and model catalogue.
 *
 * Two facts shape this service:
 *
 *  1. **No secret is stored here.** A provider row carries a credential *reference* — the name of the
 *     environment variable the gateway process resolves. That is why nothing in this file needs to
 *     encrypt, decrypt, or redact: the material never arrives. Rotation is therefore "point at a new
 *     reference, then prove it works", and the raw key stays in the gateway's own environment.
 *  2. **Enabled is a separate axis from existing.** A model row can exist for a provider that is
 *     disabled, and a disabled row is invisible to the request path by policy (see migration 0011), so
 *     disabling is immediate and needs no cache invalidation.
 *
 * Staff scope: every statement runs as platform staff (`tenantId: null`), which is what the policies on
 * the global tables require. The request path never calls into this service.
 */

interface ProviderRow {
  readonly id: string;
  readonly provider_type: string;
  readonly display_name: string;
  readonly gateway_provider: string;
  readonly credential_reference: string;
  readonly status: string;
  readonly last_validation_status: string;
  readonly last_validated_at: Date | null;
  readonly last_validation_detail: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly model_count: string;
}

interface ModelRow {
  readonly id: string;
  readonly alias: string;
  readonly provider_config_id: string;
  readonly provider_type: string;
  readonly upstream_model: string;
  readonly enabled: boolean;
  readonly features: unknown;
  readonly max_output_tokens: number | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface PriceRow {
  readonly id: string;
  readonly model_id: string;
  readonly currency: string;
  readonly input_per_million_minor: string;
  readonly output_per_million_minor: string;
  readonly minor_units_per_major: number;
  readonly source: string;
  readonly verified: boolean;
  readonly effective_from: Date;
}

const PROVIDER_COLUMNS = `
  p.id, p.provider_type, p.display_name, p.gateway_provider, p.credential_reference, p.status,
  p.last_validation_status, p.last_validated_at, p.last_validation_detail, p.created_at, p.updated_at,
  (select count(*) from ai_model_catalog m where m.provider_config_id = p.id) as model_count
`;

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  return 0;
}

function featuresOf(value: unknown): AiModelSummary['features'] {
  if (!Array.isArray(value)) return ['chat'];
  return value.filter((entry): entry is 'chat' => entry === 'chat');
}

@Injectable()
export class AiConfigService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private run<T>(context: PlatformContext, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, work);
  }

  /** The provider catalogue, with a model count so the list can warn before a delete attempt. */
  async listProviders(context: PlatformContext): Promise<readonly AiProviderSummary[]> {
    const rows = await this.run(context, async (tx) => {
      const result = await tx.query<ProviderRow>(
        `select ${PROVIDER_COLUMNS} from ai_provider_configs p order by p.provider_type`,
      );
      return result.rows;
    });
    return rows.map((row) => this.toProviderSummary(row));
  }

  async createProvider(
    context: PlatformContext,
    input: CreateAiProviderRequest,
  ): Promise<AiProviderSummary> {
    return this.run(context, async (tx) => {
      const id = randomUUID();
      const result = await tx.query<{ id: string }>(
        `insert into ai_provider_configs
           (id, provider_type, display_name, gateway_provider, credential_reference,
            created_by_user_id, updated_by_user_id)
         values ($1, $2, $3, $4, $5, $6, $6)
         on conflict (provider_type) do nothing
         returning id`,
        [
          id,
          input.providerType,
          input.displayName,
          input.gatewayProvider,
          input.credentialReference,
          context.userId,
        ],
      );
      if (result.rowCount !== 1) {
        throw aiConflict('provider_type_taken');
      }
      await this.audit.record(tx, {
        action: 'ai.provider.created',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_provider_config',
        targetId: id,
        // The reference is recorded; the secret it names never is.
        metadata: {
          providerType: input.providerType,
          gatewayProvider: input.gatewayProvider,
          credentialReference: input.credentialReference,
        },
      });
      const created = await tx.query<ProviderRow>(
        `select ${PROVIDER_COLUMNS} from ai_provider_configs p where p.id = $1`,
        [id],
      );
      const row = created.rows[0];
      if (row === undefined) throw aiProviderNotFound();
      return this.toProviderSummary(row);
    });
  }

  /**
   * Updates the display name, the credential reference, or the status.
   *
   * Changing the reference resets the validation result to `never`: the previous "ok" was evidence
   * about the previous reference, and keeping it would assert something nobody checked.
   */
  async updateProvider(
    context: PlatformContext,
    providerId: string,
    input: UpdateAiProviderRequest,
  ): Promise<AiProviderSummary> {
    return this.run(context, async (tx) => {
      const referenceChanged = input.credentialReference !== undefined ? true : false;
      const result = await tx.query(
        `update ai_provider_configs p
            set display_name = coalesce($2, p.display_name),
                credential_reference = coalesce($3, p.credential_reference),
                status = coalesce($4, p.status),
                last_validation_status = case when $5 then 'never' else p.last_validation_status end,
                last_validated_at = case when $5 then null else p.last_validated_at end,
                last_validation_detail = case when $5 then null else p.last_validation_detail end,
                updated_by_user_id = $6,
                updated_at = now()
          where p.id = $1`,
        [
          providerId,
          input.displayName ?? null,
          input.credentialReference ?? null,
          input.status ?? null,
          referenceChanged,
          context.userId,
        ],
      );
      if (result.rowCount !== 1) {
        throw aiProviderNotFound();
      }
      await this.audit.record(tx, {
        action: 'ai.provider.updated',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_provider_config',
        targetId: providerId,
        metadata: {
          ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
          ...(input.status === undefined ? {} : { status: input.status }),
          credentialReferenceChanged: referenceChanged,
        },
      });
      const updated = await tx.query<ProviderRow>(
        `select ${PROVIDER_COLUMNS} from ai_provider_configs p where p.id = $1`,
        [providerId],
      );
      const row = updated.rows[0];
      if (row === undefined) throw aiProviderNotFound();
      return this.toProviderSummary(row);
    });
  }

  /**
   * Runs one real, bounded probe against the gateway and records the outcome.
   *
   * The probe happens *outside* the transaction: a network call must not hold a row lock. The result is
   * then written in its own transaction, so a slow provider cannot make the admin screen hang inside an
   * open transaction.
   */
  async testProvider(
    context: PlatformContext,
    providerId: string,
    gateway: AiGatewayClient,
  ): Promise<AiProviderConnectionTestResponse> {
    const target = await this.run(context, async (tx) => {
      const provider = await tx.query<{ provider_type: string; status: string }>(
        `select provider_type, status from ai_provider_configs where id = $1`,
        [providerId],
      );
      const row = provider.rows[0];
      if (row === undefined) throw aiProviderNotFound();
      // The cheapest enabled model of this provider is the probe target: a one-token call on the model
      // an operator would least mind paying for.
      const model = await tx.query<{ upstream_model: string }>(
        `select m.upstream_model
           from ai_model_catalog m
           left join lateral (
             select pr.output_per_million_minor
               from ai_model_prices pr
              where pr.model_id = m.id and pr.effective_to is null
              order by pr.effective_from desc
              limit 1
           ) price on true
          where m.provider_config_id = $1 and m.enabled
          order by price.output_per_million_minor nulls last
          limit 1`,
        [providerId],
      );
      return { providerType: row.provider_type, upstream: model.rows[0]?.upstream_model ?? null };
    });

    if (target.upstream === null) {
      const detail = 'no_enabled_model';
      await this.recordValidation(context, providerId, 'failed', detail);
      return this.probeResponse(false, null, 'failed', detail);
    }

    const probe = await gateway.probe({
      upstreamModel: target.upstream,
      providerType: target.providerType,
    });
    const status = probe.ok ? 'ok' : 'failed';
    await this.recordValidation(context, providerId, status, probe.detail);
    return this.probeResponse(probe.ok, probe.latencyMs, status, probe.detail);
  }

  private async recordValidation(
    context: PlatformContext,
    providerId: string,
    status: 'ok' | 'failed',
    detail: string,
  ): Promise<void> {
    await this.run(context, async (tx) => {
      const result = await tx.query(
        `update ai_provider_configs
            set last_validation_status = $2,
                last_validated_at = now(),
                last_validation_detail = $3,
                updated_by_user_id = $4,
                updated_at = now()
          where id = $1`,
        [providerId, status, detail.slice(0, 300), context.userId],
      );
      if (result.rowCount !== 1) throw aiProviderNotFound();
      await this.audit.record(tx, {
        action: 'ai.provider.validated',
        outcome: status === 'ok' ? 'success' : 'failure',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_provider_config',
        targetId: providerId,
        reason: status === 'ok' ? null : detail,
        metadata: { status, detail },
      });
    });
  }

  private probeResponse(
    ok: boolean,
    latencyMs: number | null,
    status: 'never' | 'ok' | 'failed',
    detail: string,
  ): AiProviderConnectionTestResponse {
    return {
      ok,
      status,
      checkedAt: new Date().toISOString(),
      latencyMs,
      detail: detail.slice(0, 300),
    };
  }

  // ── models ────────────────────────────────────────────────────────────────

  async listModels(context: PlatformContext): Promise<readonly AiModelSummary[]> {
    const { models, prices } = await this.run(context, async (tx) => {
      const modelRows = await tx.query<ModelRow>(
        `select m.id, m.alias, m.provider_config_id, p.provider_type, m.upstream_model, m.enabled,
                m.features, m.max_output_tokens, m.created_at, m.updated_at
           from ai_model_catalog m
           join ai_provider_configs p on p.id = m.provider_config_id
          order by m.alias`,
      );
      const priceRows = await tx.query<PriceRow>(
        `select distinct on (model_id)
                id, model_id, currency, input_per_million_minor, output_per_million_minor,
                minor_units_per_major, source, verified, effective_from
           from ai_model_prices
          where effective_to is null and effective_from <= now()
          order by model_id, effective_from desc`,
      );
      return { models: modelRows.rows, prices: priceRows.rows };
    });
    const byModel = new Map(prices.map((row) => [row.model_id, row]));
    return models.map((row) => this.toModelSummary(row, byModel.get(row.id) ?? null));
  }

  async createModel(
    context: PlatformContext,
    input: CreateAiModelRequest,
  ): Promise<AiModelSummary> {
    return this.run(context, async (tx) => {
      const provider = await tx.query<{ id: string }>(
        `select id from ai_provider_configs where id = $1`,
        [input.providerConfigId],
      );
      if (provider.rows[0] === undefined) throw aiProviderNotFound();

      const id = randomUUID();
      const inserted = await tx.query<{ id: string }>(
        `insert into ai_model_catalog
           (id, alias, provider_config_id, upstream_model, enabled, features, max_output_tokens,
            created_by_user_id)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         on conflict (alias) do nothing
         returning id`,
        [
          id,
          input.alias,
          input.providerConfigId,
          input.upstreamModel,
          input.enabled,
          JSON.stringify(input.features),
          input.maxOutputTokens,
          context.userId,
        ],
      );
      if (inserted.rowCount !== 1) {
        throw aiConflict('model_alias_taken');
      }
      await this.audit.record(tx, {
        action: 'ai.model.created',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_model',
        targetId: id,
        metadata: { alias: input.alias, enabled: input.enabled },
      });
      const created = await tx.query<ModelRow>(
        `select m.id, m.alias, m.provider_config_id, p.provider_type, m.upstream_model, m.enabled,
                m.features, m.max_output_tokens, m.created_at, m.updated_at
           from ai_model_catalog m
           join ai_provider_configs p on p.id = m.provider_config_id
          where m.id = $1`,
        [id],
      );
      const row = created.rows[0];
      if (row === undefined) throw aiModelNotFound();
      return this.toModelSummary(row, null);
    });
  }

  async updateModel(
    context: PlatformContext,
    modelId: string,
    input: UpdateAiModelRequest,
  ): Promise<AiModelSummary> {
    return this.run(context, async (tx) => {
      const result = await tx.query(
        `update ai_model_catalog m
            set enabled = coalesce($2, m.enabled),
                alias = coalesce($3, m.alias),
                updated_at = now()
          where m.id = $1`,
        [modelId, input.enabled ?? null, input.alias ?? null],
      );
      if (result.rowCount !== 1) throw aiModelNotFound();
      await this.audit.record(tx, {
        action: 'ai.model.updated',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_model',
        targetId: modelId,
        metadata: {
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.alias === undefined ? {} : { alias: input.alias }),
        },
      });
      const updated = await tx.query<ModelRow>(
        `select m.id, m.alias, m.provider_config_id, p.provider_type, m.upstream_model, m.enabled,
                m.features, m.max_output_tokens, m.created_at, m.updated_at
           from ai_model_catalog m
           join ai_provider_configs p on p.id = m.provider_config_id
          where m.id = $1`,
        [modelId],
      );
      const row = updated.rows[0];
      if (row === undefined) throw aiModelNotFound();
      const price = await tx.query<PriceRow>(
        `select id, model_id, currency, input_per_million_minor, output_per_million_minor,
                minor_units_per_major, source, verified, effective_from
           from ai_model_prices
          where model_id = $1 and effective_to is null and effective_from <= now()
          order by effective_from desc limit 1`,
        [modelId],
      );
      return this.toModelSummary(row, price.rows[0] ?? null);
    });
  }

  /**
   * Appends a price.
   *
   * The previous open-ended rate is closed (`effective_to = now()`) in the same transaction, so there is
   * never a moment with two rates in force and never a gap. History is preserved: a usage row keeps
   * pointing at the price it was charged under.
   */
  async createPrice(
    context: PlatformContext,
    modelId: string,
    input: CreateAiModelPriceRequest,
  ): Promise<AiModelSummary> {
    return this.run(context, async (tx) => {
      const model = await tx.query<ModelRow>(
        `select m.id, m.alias, m.provider_config_id, p.provider_type, m.upstream_model, m.enabled,
                m.features, m.max_output_tokens, m.created_at, m.updated_at
           from ai_model_catalog m
           join ai_provider_configs p on p.id = m.provider_config_id
          where m.id = $1`,
        [modelId],
      );
      const row = model.rows[0];
      if (row === undefined) throw aiModelNotFound();

      await tx.query(
        `update ai_model_prices
            set effective_to = now()
          where model_id = $1 and effective_to is null and effective_from <= now()`,
        [modelId],
      );
      const priceId = randomUUID();
      await tx.query(
        `insert into ai_model_prices
           (id, model_id, currency, input_per_million_minor, output_per_million_minor,
            minor_units_per_major, verified, created_by_user_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          priceId,
          modelId,
          input.currency,
          input.inputPerMillionMinor,
          input.outputPerMillionMinor,
          input.minorUnitsPerMajor,
          input.verified,
          context.userId,
        ],
      );
      await this.audit.record(tx, {
        action: 'ai.model.price_recorded',
        outcome: 'success',
        actorType: 'platform_staff',
        actorId: context.userId,
        targetType: 'ai_model',
        targetId: modelId,
        metadata: {
          priceId,
          currency: input.currency,
          inputPerMillionMinor: input.inputPerMillionMinor,
          outputPerMillionMinor: input.outputPerMillionMinor,
          verified: input.verified,
        },
      });
      const price = await tx.query<PriceRow>(
        `select id, model_id, currency, input_per_million_minor, output_per_million_minor,
                minor_units_per_major, source, verified, effective_from
           from ai_model_prices where id = $1`,
        [priceId],
      );
      const priceRow = price.rows[0];
      return this.toModelSummary(row, priceRow ?? null);
    });
  }

  private toProviderSummary(row: ProviderRow): AiProviderSummary {
    return {
      id: row.id,
      providerType: row.provider_type,
      displayName: row.display_name,
      gatewayProvider: row.gateway_provider,
      credentialReference: row.credential_reference,
      status: row.status === 'disabled' ? 'disabled' : 'active',
      lastValidationStatus:
        row.last_validation_status === 'ok'
          ? 'ok'
          : row.last_validation_status === 'failed'
            ? 'failed'
            : 'never',
      lastValidatedAt: row.last_validated_at === null ? null : row.last_validated_at.toISOString(),
      lastValidationDetail: row.last_validation_detail,
      modelCount: toNumber(row.model_count),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private toModelSummary(row: ModelRow, price: PriceRow | null): AiModelSummary {
    return {
      id: row.id,
      alias: row.alias,
      providerConfigId: row.provider_config_id,
      providerType: row.provider_type,
      upstreamModel: row.upstream_model,
      enabled: row.enabled,
      features: featuresOf(row.features),
      maxOutputTokens: row.max_output_tokens,
      currentPrice:
        price === null
          ? null
          : {
              priceId: price.id,
              currency: price.currency,
              inputPerMillionMinor: toNumber(price.input_per_million_minor),
              outputPerMillionMinor: toNumber(price.output_per_million_minor),
              minorUnitsPerMajor: price.minor_units_per_major,
              verified: price.verified,
              effectiveFrom: price.effective_from.toISOString(),
            },
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}

/** Re-exported for the runtime path: the same effective-dating rule, read inside a tenant scope. */
export function priceRateOf(row: PriceRow): AiPriceRate {
  return {
    priceId: row.id,
    currency: row.currency,
    minorUnitsPerMajor: row.minor_units_per_major,
    inputPerMillionMinor: toNumber(row.input_per_million_minor),
    outputPerMillionMinor: toNumber(row.output_per_million_minor),
    source: row.source === 'provider_reported' ? 'provider_reported' : 'platform_rate',
  };
}

export type { PriceRow };
