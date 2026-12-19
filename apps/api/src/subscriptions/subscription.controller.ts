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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  adminSubscriptionListResponseSchema,
  adminSubscriptionQuerySchema,
  billingPageQuerySchema,
  cancelSubscriptionRequestSchema,
  currentSubscriptionEnvelopeSchema,
  paymentListResponseSchema,
  providerStatusDtoSchema,
  staffCancelSubscriptionRequestSchema,
  subscriptionDtoSchema,
  webhookEventListResponseSchema,
  type AdminSubscriptionListResponse,
  type AdminSubscriptionQuery,
  type BillingPageQuery,
  type CancelSubscriptionRequest,
  type CurrentSubscriptionEnvelope,
  type PaymentListResponse,
  type ProviderStatusDto,
  type StaffCancelSubscriptionRequest,
  type SubscriptionDto,
  type WebhookEventListResponse,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { CsrfGuard } from '../auth/csrf';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import type { PlatformContext, TenantContext } from '../authorization/contexts';
import {
  CurrentPlatformContext,
  CurrentTenantContext,
  PlatformStaff,
  RequirePermission,
  TenantScoped,
} from '../authorization/decorators';
import { PAYMENT_PROVIDER, type PaymentProvider } from '../billing/provider/payment-provider';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { BillingAdminReadService, BillingReadService } from './billing-read.service';
import { SubscriptionNotFoundError } from './subscription.errors';
import { SubscriptionService } from './subscription.service';

/**
 * Customer billing routes. The tenant comes from the verified `x-tenant-id` selector (membership is
 * checked by `TenantGuard`); no body carries a tenant, amount or currency.
 */
@ApiTags('billing')
@Controller('billing')
export class BillingSubscriptionController {
  constructor(
    @Inject(SubscriptionService) private readonly subscriptions: SubscriptionService,
    @Inject(BillingReadService) private readonly reads: BillingReadService,
  ) {}

  @Get('subscription')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.billing.read')
  @ApiOperation({ summary: 'Read the current subscription of the selected tenant' })
  async current(
    @CurrentTenantContext() context: TenantContext,
  ): Promise<CurrentSubscriptionEnvelope> {
    return currentSubscriptionEnvelopeSchema.parse({
      subscription: await this.reads.getCurrentSubscription(context.tenantId, context.userId),
    });
  }

  @Post('subscription/cancel')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.billing.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel the active subscription at the end of the paid period' })
  async cancel(
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(cancelSubscriptionRequestSchema, 'body'))
    _body: CancelSubscriptionRequest,
  ): Promise<SubscriptionDto> {
    const current = await this.reads.getCurrentSubscription(context.tenantId, context.userId);
    if (current === null) throw new SubscriptionNotFoundError();
    return subscriptionDtoSchema.parse(
      await this.subscriptions.requestCancellation(context, current.id),
    );
  }

  @Get('payments')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.billing.read')
  @ApiOperation({ summary: 'List payment records of the selected tenant, newest first' })
  async payments(
    @CurrentTenantContext() context: TenantContext,
    @Query(new ZodValidationPipe(billingPageQuerySchema, 'query')) query: BillingPageQuery,
  ): Promise<PaymentListResponse> {
    return paymentListResponseSchema.parse(
      await this.reads.listPayments(context.tenantId, context.userId, query),
    );
  }
}

/** Platform staff billing routes. Mutations also pass `CsrfGuard`. */
@ApiTags('admin-billing')
@Controller('admin/billing')
@PlatformStaff()
export class AdminBillingSubscriptionController {
  constructor(
    @Inject(SubscriptionService) private readonly subscriptions: SubscriptionService,
    @Inject(BillingAdminReadService) private readonly reads: BillingAdminReadService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('subscriptions')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @RequirePermission('platform.billing.subscriptions.read')
  @ApiOperation({ summary: 'List subscriptions across tenants (filter by tenant and status)' })
  async list(
    @CurrentPlatformContext() context: PlatformContext,
    @Query(new ZodValidationPipe(adminSubscriptionQuerySchema, 'query'))
    query: AdminSubscriptionQuery,
  ): Promise<AdminSubscriptionListResponse> {
    return adminSubscriptionListResponseSchema.parse(
      await this.reads.listSubscriptions(context.userId, query),
    );
  }

  @Get('webhook-events')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @RequirePermission('platform.billing.subscriptions.read')
  @ApiOperation({ summary: 'List the verified webhook ledger (no payloads)' })
  async webhookEvents(
    @CurrentPlatformContext() context: PlatformContext,
    @Query(new ZodValidationPipe(billingPageQuerySchema, 'query')) query: BillingPageQuery,
  ): Promise<WebhookEventListResponse> {
    return webhookEventListResponseSchema.parse(
      await this.reads.listWebhookEvents(context.userId, query),
    );
  }

  @Get('provider-status')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @RequirePermission('platform.billing.subscriptions.read')
  @ApiOperation({ summary: 'Whether the payment provider is configured, and in which mode' })
  providerStatus(): ProviderStatusDto {
    const keyId = this.config.billing.razorpay?.keyId ?? '';
    const mode = keyId.startsWith('rzp_live_')
      ? 'live'
      : keyId.startsWith('rzp_test_')
        ? 'test'
        : null;
    return providerStatusDtoSchema.parse({
      provider: 'razorpay',
      status: this.provider.status,
      mode: this.provider.status === 'configured' ? mode : null,
    });
  }

  @Post('subscriptions/:id/cancel')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @RequirePermission('platform.billing.subscriptions.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a tenant subscription at period end, with a recorded reason' })
  async cancel(
    @CurrentPlatformContext() context: PlatformContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(staffCancelSubscriptionRequestSchema, 'body'))
    body: StaffCancelSubscriptionRequest,
  ): Promise<SubscriptionDto> {
    return subscriptionDtoSchema.parse(
      await this.subscriptions.staffCancel(context, id, body.reason),
    );
  }
}
