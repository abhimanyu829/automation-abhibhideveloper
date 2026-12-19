import { Module } from '@nestjs/common';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { BillingCatalogModule } from './catalog/billing-catalog.module';
import { BillingCheckoutModule } from './checkout/checkout.module';
import { PaymentProviderModule } from './provider/payment-provider.module';
import { BillingWebhooksModule } from './webhooks/billing-webhooks.module';

/** Aggregates the billing route trees: catalogue, checkout, subscriptions, webhooks, entitlements. */
@Module({
  imports: [
    PaymentProviderModule,
    BillingCatalogModule,
    BillingCheckoutModule,
    SubscriptionsModule,
    BillingWebhooksModule,
    EntitlementsModule,
  ],
})
export class BillingModule {}
