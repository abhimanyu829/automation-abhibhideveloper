import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  marketplaceTemplateDetailSchema,
  marketplaceTemplateListQuerySchema,
  marketplaceTemplateListResponseSchema,
  marketplaceTemplateVersionSchema,
  templateDeploymentPreflightResponseSchema,
  templateSemverSchema,
  templateSlugSchema,
  type MarketplaceTemplateDetail,
  type MarketplaceTemplateListQuery,
  type MarketplaceTemplateListResponse,
  type MarketplaceTemplateVersion,
  type TemplateDeploymentPreflightResponse,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import { readRequestAuth } from '../authorization/request-context';
import type { RequestWithAuthorization } from '../authorization/request-context';
import { Req } from '@nestjs/common';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { TemplateService } from './template.service';

/**
 * The customer marketplace.
 *
 * Read-only, and published-only. Three deliberate choices:
 *
 *  - **No generic authorization guard on the catalogue reads.** A customer is any authenticated user,
 *    and the marketplace is platform content rather than tenant content, so there is no workspace or
 *    tenant membership to assert. `AuthGuard` authenticates; the row policies in migration 0010 answer
 *    what may be read. Adding a `workspace.read` requirement here would tie the marketplace to a
 *    workspace the customer may not have chosen yet.
 *  - **No staff preview route on this path.** An administrator reviewing a draft uses `/admin/...`.
 *    Keeping the two audiences on separate paths means a customer response can never contain a draft
 *    by accident, and the schemas differ so it could not carry the extra fields even if it tried.
 *  - **No download route.** A package that cannot be imported is not something a customer can use, and
 *    serving bytes would be the one place a private object key could leak. The deployment preflight is
 *    the honest answer instead.
 */
@ApiTags('templates')
@Controller('templates')
export class TemplateMarketplaceController {
  constructor(@Inject(TemplateService) private readonly templates: TemplateService) {}

  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @ApiOperation({ summary: 'Browse published templates' })
  @ApiResponse({ status: 200, description: 'Published catalogue page' })
  async list(
    @Req() request: RequestWithAuthorization,
    @Query(new ZodValidationPipe(marketplaceTemplateListQuerySchema, 'query'))
    query: MarketplaceTemplateListQuery,
  ): Promise<MarketplaceTemplateListResponse> {
    const auth = readRequestAuth(request);
    return marketplaceTemplateListResponseSchema.parse(
      await this.templates.listPublished(auth.userId, query),
    );
  }

  /**
   * Deployment readiness for this environment.
   *
   * Deliberately not parameterised by template: the answer is the same for every template, because
   * what is missing is the capability to import *anything*. A per-template answer would suggest that
   * some other template might work.
   */
  @Get('deployment-preflight')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @ApiOperation({ summary: 'Report whether template deployment is available in this environment' })
  @ApiResponse({ status: 200, description: 'Readiness, with the blocked capabilities named' })
  async deploymentPreflight(): Promise<TemplateDeploymentPreflightResponse> {
    return templateDeploymentPreflightResponseSchema.parse(this.templates.preflight());
  }

  @Get(':slug')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @ApiOperation({ summary: 'Read a published template' })
  @ApiResponse({ status: 404, description: 'No published template answers to this slug' })
  async detail(
    @Req() request: RequestWithAuthorization,
    @Param('slug', new ZodValidationPipe(templateSlugSchema, 'param')) slug: string,
  ): Promise<MarketplaceTemplateDetail> {
    const auth = readRequestAuth(request);
    return marketplaceTemplateDetailSchema.parse(
      await this.templates.getPublishedDetail(auth.userId, slug, 'customer'),
    );
  }

  @Get(':slug/versions/:version')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @ApiOperation({ summary: 'Read the currently published version of a template' })
  @ApiResponse({ status: 404, description: 'That version is not the published one' })
  async version(
    @Req() request: RequestWithAuthorization,
    @Param('slug', new ZodValidationPipe(templateSlugSchema, 'param')) slug: string,
    @Param('version', new ZodValidationPipe(templateSemverSchema, 'param')) version: string,
  ): Promise<MarketplaceTemplateVersion> {
    const auth = readRequestAuth(request);
    return marketplaceTemplateVersionSchema.parse(
      await this.templates.getPublishedVersion(auth.userId, slug, version, 'customer'),
    );
  }

  /**
   * The preflight for a specific template.
   *
   * The brief lists it as `POST .../deployment-preflight`. It is a `POST` and not a `GET` because it
   * is an *intent* ("could this be deployed for me?") rather than a document, and because a future
   * implementation may need a workspace to answer. Today it neither writes nor reads customer data, so
   * it needs no CSRF guard — but it does not pretend to be a read of a resource either.
   */
  @Post(':slug/deployment-preflight')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Check whether this template can be deployed in this environment' })
  async templatePreflight(
    @Req() request: RequestWithAuthorization,
    @Param('slug', new ZodValidationPipe(templateSlugSchema, 'param')) slug: string,
  ): Promise<TemplateDeploymentPreflightResponse> {
    const auth = readRequestAuth(request);
    // Resolving the template first keeps the answer scoped to something real: an unknown slug is a
    // 404, not a global capability report served to anyone who asks.
    const detail = await this.templates.getPublishedDetail(auth.userId, slug, 'customer');
    return templateDeploymentPreflightResponseSchema.parse(detail.deployment);
  }
}
