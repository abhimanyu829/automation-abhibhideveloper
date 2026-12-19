import { Body, Controller, HttpCode, HttpStatus, Inject, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  checkoutRequestSchema,
  checkoutResponseSchema,
  type CheckoutRequest,
  type CheckoutResponse,
} from '@saas/contracts';
import { AuthGuard } from '../../auth/auth.guard';
import { CsrfGuard } from '../../auth/csrf';
import { AUTHORIZATION_GUARDS } from '../../authorization/authorization.module';
import type { TenantContext } from '../../authorization/contexts';
import {
  CurrentTenantContext,
  RequirePermission,
  TenantScoped,
} from '../../authorization/decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CheckoutService } from './checkout.service';

/**
 * `POST /billing/checkout`.
 *
 * The tenant comes from the verified membership (`x-tenant-id` selector, re-read by `TenantGuard`),
 * never from the body. The body schema is strict, so a `tenantId`, `amount` or `currency` field is a
 * 400. A caller without `tenant.billing.manage` is refused by `PermissionGuard`, which records the
 * `authorization.permission_denied` audit event; business refusals (unpurchasable price, existing
 * subscription) are audited by `CheckoutService`.
 */
@ApiTags('billing')
@Controller('billing')
export class CheckoutController {
  constructor(@Inject(CheckoutService) private readonly checkout: CheckoutService) {}

  @Post('checkout')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.billing.manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Start a hosted checkout for a published price',
    description:
      'Amount, currency and interval come from the stored price. Repeating the same idempotency key returns the same checkout; a failed attempt is retried.',
  })
  @ApiResponse({ status: 201, description: 'The checkout and its hosted payment URL' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR' })
  @ApiResponse({ status: 403, description: 'FORBIDDEN' })
  @ApiResponse({ status: 409, description: 'PRICE_NOT_PURCHASABLE or SUBSCRIPTION_EXISTS' })
  @ApiResponse({ status: 502, description: 'BILLING_PROVIDER_UNAVAILABLE' })
  @ApiResponse({ status: 503, description: 'BILLING_NOT_CONFIGURED' })
  async start(
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(checkoutRequestSchema)) body: CheckoutRequest,
  ): Promise<CheckoutResponse> {
    return checkoutResponseSchema.parse(
      await this.checkout.start(
        context.tenantId,
        context.userId,
        body.priceId,
        body.idempotencyKey,
      ),
    );
  }
}
