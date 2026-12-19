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
  createPlanRequestSchema,
  emptyBillingRequestSchema,
  planDtoSchema,
  planListResponseSchema,
  publishedPlanListResponseSchema,
  updatePlanVersionRequestSchema,
  type CreatePlanRequest,
  type PlanDto,
  type PlanListResponse,
  type PublishedPlanListResponse,
  type UpdatePlanVersionRequest,
} from '@saas/contracts';
import { AuthGuard } from '../../auth/auth.guard';
import { CsrfGuard } from '../../auth/csrf';
import { AUTHORIZATION_GUARDS } from '../../authorization/authorization.module';
import type { PlatformContext } from '../../authorization/contexts';
import {
  CurrentPlatformContext,
  PlatformStaff,
  RequirePermission,
} from '../../authorization/decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { NOT_PROVIDED_STATEMENTS, PlanCatalogService } from './plan-catalog.service';

/**
 * The plan catalogue, for platform staff only.
 *
 * `@PlatformStaff()` plus a `platform.billing.plans.*` permission gates every route, `CsrfGuard` covers
 * the cookie-authenticated writes, and every response is parsed against its contract schema so a column
 * the contract does not declare cannot leak. Published versions are immutable: editing one is done with
 * `POST /plans/:planId/versions`, which copies it into a new draft.
 */
@ApiTags('billing-admin')
@Controller('admin/billing/plans')
@UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
@PlatformStaff()
export class PlanAdminController {
  constructor(@Inject(PlanCatalogService) private readonly plans: PlanCatalogService) {}

  @Get()
  @RequirePermission('platform.billing.plans.read')
  @ApiOperation({ summary: 'List every plan with all of its versions' })
  async list(@CurrentPlatformContext() context: PlatformContext): Promise<PlanListResponse> {
    return planListResponseSchema.parse({ plans: await this.plans.listPlans(context) });
  }

  @Post()
  @RequirePermission('platform.billing.plans.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a plan with its first draft version' })
  async create(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(createPlanRequestSchema, 'body')) body: CreatePlanRequest,
  ): Promise<PlanDto> {
    return planDtoSchema.parse(
      await this.plans.createDraft(context, {
        slug: body.slug,
        name: body.name,
        ...(body.description === undefined || body.description === null
          ? {}
          : { description: body.description }),
        prices: body.prices,
        entitlements: body.entitlements,
      }),
    );
  }

  @Put(':planId/versions/:versionId')
  @RequirePermission('platform.billing.plans.manage')
  @ApiOperation({ summary: 'Edit a draft version (published versions are immutable)' })
  async updateDraft(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('planId', new ParseUUIDPipe()) planId: string,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
    @Body(new ZodValidationPipe(updatePlanVersionRequestSchema, 'body'))
    body: UpdatePlanVersionRequest,
  ): Promise<PlanDto> {
    return planDtoSchema.parse(
      await this.plans.updateDraft(context, planId, versionId, {
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.description === undefined || body.description === null
          ? {}
          : { description: body.description }),
        ...(body.prices === undefined ? {} : { prices: body.prices }),
        ...(body.entitlements === undefined ? {} : { entitlements: body.entitlements }),
      }),
    );
  }

  @Post(':planId/versions/:versionId/publish')
  @RequirePermission('platform.billing.plans.publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Publish a draft version, superseding the previous published one' })
  async publish(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('planId', new ParseUUIDPipe()) planId: string,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
    @Body(new ZodValidationPipe(emptyBillingRequestSchema, 'body')) _body: unknown,
  ): Promise<PlanDto> {
    return planDtoSchema.parse(await this.plans.publish(context, planId, versionId));
  }

  @Post(':planId/archive')
  @RequirePermission('platform.billing.plans.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive a plan; existing subscriptions keep their prices' })
  async archive(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('planId', new ParseUUIDPipe()) planId: string,
    @Body(new ZodValidationPipe(emptyBillingRequestSchema, 'body')) _body: unknown,
  ): Promise<PlanDto> {
    return planDtoSchema.parse(await this.plans.archive(context, planId));
  }

  @Get(':planId/versions/:versionId/preview')
  @RequirePermission('platform.billing.plans.read')
  @ApiOperation({ summary: 'Preview exactly what a customer would see for this version' })
  async preview(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('planId', new ParseUUIDPipe()) planId: string,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
  ): Promise<PublishedPlanListResponse> {
    return publishedPlanListResponseSchema.parse({
      plans: [await this.plans.preview(context, planId, versionId)],
      notProvided: [...NOT_PROVIDED_STATEMENTS],
    });
  }

  @Post(':planId/versions')
  @RequirePermission('platform.billing.plans.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Start an edit: a new draft copied from the published version' })
  async newDraft(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('planId', new ParseUUIDPipe()) planId: string,
    @Body(new ZodValidationPipe(emptyBillingRequestSchema, 'body')) _body: unknown,
  ): Promise<PlanDto> {
    return planDtoSchema.parse(await this.plans.newDraftFromPublished(context, planId));
  }
}
