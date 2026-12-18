import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  aiAccessKeyListResponseSchema,
  aiModelListResponseSchema,
  aiProviderConnectionTestResponseSchema,
  aiProviderListResponseSchema,
  aiUsageListResponseSchema,
  createAiModelPriceRequestSchema,
  createAiModelRequestSchema,
  createAiProviderRequestSchema,
  issueAiAccessKeyRequestSchema,
  issuedAiAccessKeyResponseSchema,
  updateAiModelRequestSchema,
  updateAiProviderRequestSchema,
  upsertAiWorkspacePolicyRequestSchema,
  type AiAccessKeyListResponse,
  type AiModelListResponse,
  type AiProviderConnectionTestResponse,
  type AiProviderListResponse,
  type AiProviderSummary,
  type AiModelSummary,
  type AiUsageListResponse,
  type CreateAiModelPriceRequest,
  type CreateAiModelRequest,
  type CreateAiProviderRequest,
  type IssueAiAccessKeyRequest,
  type IssuedAiAccessKeyResponse,
  type UpdateAiModelRequest,
  type UpdateAiProviderRequest,
  type UpsertAiWorkspacePolicyRequest,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { CsrfGuard } from '../auth/csrf';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import {
  CurrentPlatformContext,
  PlatformStaff,
  RequirePermission,
} from '../authorization/decorators';
import type { PlatformContext } from '../authorization/contexts';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { AiConfigService } from './ai-config.service';
import { AiGatewayClient } from './ai-gateway.client';
import { AiAccessKeyService } from './ai-keys.service';
import { AiPolicyResolver } from './ai-policy.service';
import { AiUsageService } from './ai-usage.service';

/**
 * The AI control plane, for platform staff only.
 *
 * Three rules hold for every route here, and they are the reason the request path can trust the
 * catalogue at all:
 *
 *  1. `@PlatformStaff()` + `@RequirePermission('platform.ai.*')` — a tenant administrator cannot see or
 *     change any of this. Model access, budgets, and credentials are platform decisions.
 *  2. `CsrfGuard` on every mutating route, because these are cookie-authenticated `POST`s from the admin
 *     UI: without it, a foreign page could reconfigure the gateway on a staff member's behalf.
 *  3. Every response is `.parse`d against its contract schema. A field the contract does not declare —
 *     above all a secret — cannot leak through a select-star query, because it would fail the parse.
 */
@ApiTags('ai-admin')
@Controller('admin/ai')
@UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
@PlatformStaff()
export class AiAdminController {
  constructor(
    @Inject(AiConfigService) private readonly config: AiConfigService,
    @Inject(AiAccessKeyService) private readonly keys: AiAccessKeyService,
    @Inject(AiPolicyResolver) private readonly policies: AiPolicyResolver,
    @Inject(AiUsageService) private readonly usage: AiUsageService,
    @Inject(AiGatewayClient) private readonly gateway: AiGatewayClient,
  ) {}

  // ── providers ─────────────────────────────────────────────────────────────

  @Get('providers')
  @RequirePermission('platform.ai.providers.manage')
  @ApiOperation({ summary: 'List configured AI providers' })
  async listProviders(
    @CurrentPlatformContext() context: PlatformContext,
  ): Promise<AiProviderListResponse> {
    return aiProviderListResponseSchema.parse({
      providers: await this.config.listProviders(context),
      gatewayConfigured: this.gateway.configured,
    });
  }

  @Post('providers')
  @RequirePermission('platform.ai.providers.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register an AI provider' })
  async createProvider(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(createAiProviderRequestSchema, 'body'))
    body: CreateAiProviderRequest,
  ): Promise<AiProviderSummary> {
    return await this.config.createProvider(context, body);
  }

  @Put('providers/:providerId')
  @RequirePermission('platform.ai.providers.manage')
  @ApiOperation({ summary: 'Update an AI provider, its credential reference, or its status' })
  async updateProvider(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('providerId', new ParseUUIDPipe()) providerId: string,
    @Body(new ZodValidationPipe(updateAiProviderRequestSchema, 'body'))
    body: UpdateAiProviderRequest,
  ): Promise<AiProviderSummary> {
    return await this.config.updateProvider(context, providerId, body);
  }

  /**
   * Tests the credential by making one real, one-token completion.
   *
   * This is a `POST` because it spends money and has an external effect — not a `GET`, even though it
   * reads nothing. The result is recorded on the provider row, so an operator can see the last check
   * without re-running it.
   */
  @Post('providers/:providerId/test')
  @RequirePermission('platform.ai.providers.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify a provider by performing one bounded upstream call' })
  async testProvider(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('providerId', new ParseUUIDPipe()) providerId: string,
  ): Promise<AiProviderConnectionTestResponse> {
    const result = await this.config.testProvider(context, providerId, this.gateway);
    return aiProviderConnectionTestResponseSchema.parse(result);
  }

  // ── models and prices ─────────────────────────────────────────────────────

  @Get('models')
  @RequirePermission('platform.ai.models.manage')
  @ApiOperation({ summary: 'List model aliases with the price currently in force' })
  async listModels(
    @CurrentPlatformContext() context: PlatformContext,
  ): Promise<AiModelListResponse> {
    return aiModelListResponseSchema.parse({ models: await this.config.listModels(context) });
  }

  @Post('models')
  @RequirePermission('platform.ai.models.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a model alias for a provider' })
  async createModel(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(createAiModelRequestSchema, 'body')) body: CreateAiModelRequest,
  ): Promise<AiModelSummary> {
    return await this.config.createModel(context, body);
  }

  @Put('models/:modelId')
  @RequirePermission('platform.ai.models.manage')
  @ApiOperation({ summary: 'Enable, disable, or rename a model alias' })
  async updateModel(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('modelId', new ParseUUIDPipe()) modelId: string,
    @Body(new ZodValidationPipe(updateAiModelRequestSchema, 'body')) body: UpdateAiModelRequest,
  ): Promise<AiModelSummary> {
    return await this.config.updateModel(context, modelId, body);
  }

  /**
   * Appends a price and closes the previous one.
   *
   * Append-only by design: a usage row must keep pointing at the rate it was charged under, so a price
   * change rewrites the future, never the past.
   */
  @Post('models/:modelId/prices')
  @RequirePermission('platform.ai.models.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Record a new price for a model alias' })
  async createPrice(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('modelId', new ParseUUIDPipe()) modelId: string,
    @Body(new ZodValidationPipe(createAiModelPriceRequestSchema, 'body'))
    body: CreateAiModelPriceRequest,
  ): Promise<AiModelSummary> {
    return await this.config.createPrice(context, modelId, body);
  }

  // ── workspace policies ────────────────────────────────────────────────────

  @Put('policies')
  @RequirePermission('platform.ai.policies.manage')
  @ApiOperation({ summary: 'Create or replace the AI policy for one workspace' })
  async upsertPolicy(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(upsertAiWorkspacePolicyRequestSchema, 'body'))
    body: UpsertAiWorkspacePolicyRequest,
  ): Promise<{ readonly updated: true }> {
    await this.policies.upsert(context, body);
    return { updated: true };
  }

  // ── access keys ───────────────────────────────────────────────────────────

  @Get('keys')
  @RequirePermission('platform.ai.policies.manage')
  @ApiOperation({ summary: 'List issued workspace access keys' })
  async listKeys(
    @CurrentPlatformContext() context: PlatformContext,
  ): Promise<AiAccessKeyListResponse> {
    return aiAccessKeyListResponseSchema.parse({ keys: await this.keys.list(context) });
  }

  /**
   * Issues a key. The response is the only time the secret exists in a readable form, and the schema
   * says so (`warning: 'shown_once'`) rather than leaving a client to guess.
   */
  @Post('keys')
  @RequirePermission('platform.ai.policies.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Issue a workspace-scoped AI access key' })
  async issueKey(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(issueAiAccessKeyRequestSchema, 'body'))
    body: IssueAiAccessKeyRequest,
  ): Promise<IssuedAiAccessKeyResponse> {
    const issued = await this.keys.issue(context, body);
    return issuedAiAccessKeyResponseSchema.parse(issued);
  }

  @Post('keys/:keyId/revoke')
  @RequirePermission('platform.ai.policies.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke a workspace access key' })
  async revokeKey(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('keyId', new ParseUUIDPipe()) keyId: string,
  ): Promise<{ readonly revoked: true }> {
    await this.keys.revoke(context, keyId);
    return { revoked: true };
  }

  // ── usage ─────────────────────────────────────────────────────────────────

  @Get('usage')
  @RequirePermission('platform.ai.usage.read')
  @ApiOperation({ summary: 'Read recent AI usage across tenants' })
  async listUsage(
    @CurrentPlatformContext() context: PlatformContext,
  ): Promise<AiUsageListResponse> {
    // Every figure here is read from the ledger. There is no "unknown" placeholder: a staff screen that
    // shows a fabricated zero is the exact failure this phase exists to avoid.
    return aiUsageListResponseSchema.parse(await this.usage.staffSummary(context, 100));
  }
}
