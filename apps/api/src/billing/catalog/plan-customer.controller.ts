import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { publishedPlanListResponseSchema, type PublishedPlanListResponse } from '@saas/contracts';
import { AuthGuard } from '../../auth/auth.guard';
import { AUTHORIZATION_GUARDS } from '../../authorization/authorization.module';
import type { TenantContext } from '../../authorization/contexts';
import {
  CurrentTenantContext,
  RequirePermission,
  TenantScoped,
} from '../../authorization/decorators';
import { DatabaseService } from '../../database/database.service';
import { runScoped } from '../../tenancy/scoped-transaction';
import { PlanCatalogService } from './plan-catalog.service';

/**
 * The customer plan list: published, non-archived plans only, plus the statement of what no plan
 * provides. The tenant is selected with `x-tenant-id` and verified against membership by the guards.
 */
@ApiTags('billing')
@Controller('billing/plans')
export class PlanCustomerController {
  constructor(
    @Inject(PlanCatalogService) private readonly plans: PlanCatalogService,
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.billing.read')
  @ApiOperation({ summary: 'List purchasable plans' })
  async list(@CurrentTenantContext() context: TenantContext): Promise<PublishedPlanListResponse> {
    const result = await runScoped(
      this.database,
      { userId: context.userId, tenantId: context.tenantId },
      (tx) => this.plans.listPublished(tx),
    );
    return publishedPlanListResponseSchema.parse(result);
  }
}
