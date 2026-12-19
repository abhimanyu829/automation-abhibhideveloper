import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { PaymentProviderModule } from '../billing/provider/payment-provider.module';
import { DatabaseModule } from '../database/database.module';
import { BillingAdminReadService, BillingReadService } from './billing-read.service';
import {
  AdminBillingSubscriptionController,
  BillingSubscriptionController,
} from './subscription.controller';
import { SubscriptionService } from './subscription.service';

/**
 * Subscription state, payments and the customer/staff billing read routes.
 *
 * `PAYMENT_PROVIDER` is not provided here: the billing module that owns the provider adapter
 * exports it, and the root wiring imports both. `app.module.ts` is edited by the wiring task.
 */
@Module({
  imports: [DatabaseModule, AuditModule, AuthModule, AuthorizationModule, PaymentProviderModule],
  controllers: [BillingSubscriptionController, AdminBillingSubscriptionController],
  providers: [SubscriptionService, BillingReadService, BillingAdminReadService],
  exports: [SubscriptionService, BillingReadService, BillingAdminReadService],
})
export class SubscriptionsModule {}
