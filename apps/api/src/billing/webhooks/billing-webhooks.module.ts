import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { SubscriptionsModule } from '../../subscriptions/subscriptions.module';
import { PaymentProviderModule } from '../provider/payment-provider.module';
import { WebhookController } from './webhook.controller';
import { WebhookService } from './webhook.service';

/**
 * Webhook ingestion wiring. Not imported by `app.module.ts` here; the wiring task owns that.
 * Starts without provider credentials: `RazorpayProvider` reads them lazily and answers 503
 * to a webhook while unconfigured.
 */
@Module({
  imports: [AuthModule, SubscriptionsModule, PaymentProviderModule],
  controllers: [WebhookController],
  providers: [WebhookService],
})
export class BillingWebhooksModule {}
