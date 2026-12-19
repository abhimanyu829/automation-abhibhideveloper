import { Module } from '@nestjs/common';
import { AuditModule } from '../../audit/audit.module';
import { AuthModule } from '../../auth/auth.module';
import { AuthorizationModule } from '../../authorization/authorization.module';
import { PlanCatalogService } from '../catalog/plan-catalog.service';
import { PaymentProviderModule } from '../provider/payment-provider.module';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';

/**
 * Checkout wiring. Not imported by `app.module.ts` here; the root module owns wiring.
 *
 * `DatabaseModule` and the configuration module are global. `PAYMENT_PROVIDER` is bound to the
 * Razorpay adapter; a test replaces it with `overrideProvider(PAYMENT_PROVIDER)`.
 */
@Module({
  imports: [AuditModule, AuthModule, AuthorizationModule, PaymentProviderModule],
  controllers: [CheckoutController],
  providers: [CheckoutService, PlanCatalogService],
  exports: [CheckoutService],
})
export class BillingCheckoutModule {}
