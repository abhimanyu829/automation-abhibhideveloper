import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  adminTemplateDetailSchema,
  adminTemplateListQuerySchema,
  adminTemplateListResponseSchema,
  adminTemplateSummarySchema,
  adminTemplateVersionListResponseSchema,
  createTemplateRequestSchema,
  publishTemplateRequestSchema,
  templatePackageUploadResponseSchema,
  updateTemplateRequestSchema,
  type AdminTemplateDetail,
  type AdminTemplateListQuery,
  type AdminTemplateListResponse,
  type AdminTemplateSummary,
  type AdminTemplateVersionListResponse,
  type CreateTemplateRequest,
  type PublishTemplateRequest,
  type TemplatePackageUploadResponse,
  type UpdateTemplateRequest,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { CsrfGuard } from '../auth/csrf';
import { RateLimitService } from '../auth/rate-limit.service';
import { rateLimited } from '../auth/auth-errors';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import type { PlatformContext } from '../authorization/contexts';
import {
  CurrentPlatformContext,
  PlatformStaff,
  RequirePermission,
} from '../authorization/decorators';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { TemplateService } from './template.service';

/**
 * The administrator's surface for the catalogue.
 *
 * Three properties are worth stating where the routes are:
 *
 *  1. `@PlatformStaff()` is load-bearing. It requires an active staff membership *and* a stepped-up
 *     (`auth_level = 'mfa'`) session, so a password-only session cannot publish customer-visible
 *     content. This is the first controller in the system to use the decorator; the guard has been
 *     waiting for a resource worth protecting.
 *  2. `platform.templates.draft.manage` and `platform.templates.publish` are separate, so preparing a
 *     release and releasing it are different authorities. Support staff hold neither.
 *  3. The package upload reads `application/zip` from the raw body, not JSON. A workflow export is
 *     binary, and base64 inside JSON would inflate it by a third and blur the size limit.
 */
@ApiTags('admin-templates')
@Controller('admin/templates')
export class TemplateAdminController {
  constructor(
    @Inject(TemplateService) private readonly templates: TemplateService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
  ) {}

  @Post()
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.draft.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a template draft' })
  @ApiResponse({ status: 201, description: 'Draft created' })
  @ApiResponse({ status: 409, description: 'Slug already in use' })
  async create(
    @CurrentPlatformContext() context: PlatformContext,
    @Body(new ZodValidationPipe(createTemplateRequestSchema, 'body')) body: CreateTemplateRequest,
  ): Promise<AdminTemplateDetail> {
    return adminTemplateDetailSchema.parse(await this.templates.createTemplate(context, body));
  }

  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.read')
  @ApiOperation({ summary: 'List templates, drafts included' })
  async list(
    @CurrentPlatformContext() context: PlatformContext,
    @Query(new ZodValidationPipe(adminTemplateListQuerySchema, 'query'))
    query: AdminTemplateListQuery,
  ): Promise<AdminTemplateListResponse> {
    return adminTemplateListResponseSchema.parse(
      await this.templates.listTemplates(context, query),
    );
  }

  @Get(':templateId')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.read')
  @ApiOperation({ summary: 'Read a template with its versions and validation state' })
  async detail(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
  ): Promise<AdminTemplateDetail> {
    return adminTemplateDetailSchema.parse(
      await this.templates.getAdminTemplate(context, templateId),
    );
  }

  @Get(':templateId/versions')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.read')
  @ApiOperation({ summary: 'List stored versions with checksums and validation outcomes' })
  async versions(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
  ): Promise<AdminTemplateVersionListResponse> {
    return adminTemplateVersionListResponseSchema.parse(
      await this.templates.listVersions(context, templateId),
    );
  }

  @Patch(':templateId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.draft.manage')
  @ApiOperation({ summary: 'Edit draft metadata' })
  @ApiResponse({ status: 409, description: 'The template is no longer editable' })
  async update(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
    @Body(new ZodValidationPipe(updateTemplateRequestSchema, 'body')) body: UpdateTemplateRequest,
  ): Promise<AdminTemplateDetail> {
    return adminTemplateDetailSchema.parse(
      await this.templates.updateDraft(context, templateId, body),
    );
  }

  /**
   * Uploads a new immutable version.
   *
   * The bytes arrive as `application/zip` (or an explicit `application/octet-stream`, which some
   * clients send for a file), bounded by the raw-body middleware the module installs for exactly this
   * route. Rate limited because an upload is the most expensive request in the marketplace.
   */
  @Post(':templateId/versions')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.draft.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Upload and validate a new package version' })
  @ApiResponse({ status: 201, description: 'Stored and validated; warnings may still be present' })
  @ApiResponse({ status: 400, description: 'The package failed validation' })
  @ApiResponse({ status: 413, description: 'The package exceeds the size limit' })
  @ApiResponse({ status: 409, description: 'That version already exists' })
  @ApiResponse({ status: 429, description: 'Rate limited' })
  async addVersion(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
    @Req() request: Request,
  ): Promise<TemplatePackageUploadResponse> {
    const decision = await this.rateLimits.consume(
      this.rateLimits.sensitiveBucket('template-package-upload', context.userId, clientIp(request)),
    );
    if (!decision.allowed) {
      throw rateLimited(decision.retryAfterSeconds);
    }
    return templatePackageUploadResponseSchema.parse(
      await this.templates.addVersion(context, templateId, readRawBody(request)),
    );
  }

  @Post(':templateId/submit')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.draft.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit a draft for review' })
  async submit(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
  ): Promise<AdminTemplateSummary> {
    return adminTemplateSummarySchema.parse(
      await this.templates.submitForReview(context, templateId),
    );
  }

  @Post(':templateId/publish')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Publish a validated version' })
  @ApiResponse({ status: 200, description: 'Published' })
  @ApiResponse({ status: 429, description: 'Rate limited' })
  async publish(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
    @Body(new ZodValidationPipe(publishTemplateRequestSchema, 'body')) body: PublishTemplateRequest,
    @Req() request: Request,
  ): Promise<AdminTemplateDetail> {
    const decision = await this.rateLimits.consume(
      this.rateLimits.sensitiveBucket('template-publish', context.userId, clientIp(request)),
    );
    if (!decision.allowed) {
      throw rateLimited(decision.retryAfterSeconds);
    }
    return adminTemplateDetailSchema.parse(await this.templates.publish(context, templateId, body));
  }

  @Post(':templateId/unpublish')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a template from the customer listing' })
  async unpublish(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
  ): Promise<AdminTemplateSummary> {
    return adminTemplateSummarySchema.parse(await this.templates.unpublish(context, templateId));
  }

  @Post(':templateId/archive')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @PlatformStaff()
  @RequirePermission('platform.templates.publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive a template, preserving its version history' })
  async archive(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('templateId') templateId: string,
  ): Promise<AdminTemplateSummary> {
    return adminTemplateSummarySchema.parse(await this.templates.archive(context, templateId));
  }
}

/**
 * The caller's address, for the rate-limit key.
 *
 * Express reports `undefined` when the socket has no address. The subject (the staff user) already
 * makes the bucket per-caller, so this dimension only separates one staff account's devices; a
 * placeholder keeps the key well-formed rather than making the limiter throw.
 */
export function clientIp(request: Request): string {
  return request.ip ?? 'unknown';
}

/**
 * Reads the raw upload body.
 *
 * The module installs `express.raw` for this route, so `req.body` is a Buffer. Anything else means the
 * middleware did not run; answering "empty upload" would hide a wiring defect, so the request is
 * refused as an unusable upload instead — with a code the client already knows how to read.
 */
export function readRawBody(request: Request): Buffer {
  const body: unknown = request.body;
  if (Buffer.isBuffer(body)) {
    return body;
  }
  throw new BadRequestException({
    code: 'TEMPLATE_PACKAGE_INVALID',
    message: 'The uploaded package could not be read',
    reason: 'upload_body_unreadable',
    details: [{ path: 'package', message: 'upload_body_unreadable' }],
  });
}
