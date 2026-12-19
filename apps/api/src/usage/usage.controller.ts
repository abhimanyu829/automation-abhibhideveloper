import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  adminUsageQuerySchema,
  usageSummaryQuerySchema,
  usageSummarySchema,
  type AdminUsageQuery,
  type UsageSummary,
  type UsageSummaryQuery,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import type { PlatformContext, TenantContext } from '../authorization/contexts';
import {
  CurrentPlatformContext,
  CurrentTenantContext,
  PlatformStaff,
  RequirePermission,
  TenantScoped,
} from '../authorization/decorators';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { UsageQueryService } from './usage-query.service';

/**
 * Customer usage. The tenant is the verified `x-tenant-id` membership; the query carries no tenant.
 */
@ApiTags('usage')
@Controller('usage')
export class UsageController {
  constructor(@Inject(UsageQueryService) private readonly usage: UsageQueryService) {}

  @Get('summary')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.read')
  @ApiOperation({ summary: 'Usage and limits of the selected tenant for the current period' })
  async summary(
    @CurrentTenantContext() context: TenantContext,
    @Query(new ZodValidationPipe(usageSummaryQuerySchema, 'query')) query: UsageSummaryQuery,
  ): Promise<UsageSummary> {
    return usageSummarySchema.parse(
      await this.usage.getSummary({
        userId: context.userId,
        tenantId: context.tenantId,
        workspaceId: query.workspaceId,
      }),
    );
  }
}

/** Staff usage lookup across tenants, read through the existing staff RLS policies. */
@ApiTags('admin-usage')
@Controller('admin/usage')
@PlatformStaff()
export class AdminUsageController {
  constructor(@Inject(UsageQueryService) private readonly usage: UsageQueryService) {}

  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @RequirePermission('platform.ai.usage.read')
  @ApiOperation({ summary: 'Usage and limits of a tenant, with optional workspace and date range' })
  async summary(
    @CurrentPlatformContext() context: PlatformContext,
    @Query(new ZodValidationPipe(adminUsageQuerySchema, 'query')) query: AdminUsageQuery,
  ): Promise<UsageSummary> {
    return usageSummarySchema.parse(
      await this.usage.getSummary({
        userId: context.userId,
        tenantId: query.tenantId,
        workspaceId: query.workspaceId,
        from: query.from === undefined ? undefined : new Date(query.from),
        to: query.to === undefined ? undefined : new Date(query.to),
        staff: true,
      }),
    );
  }
}
