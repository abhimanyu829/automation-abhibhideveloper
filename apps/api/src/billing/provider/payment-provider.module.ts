import { Module } from '@nestjs/common';
import { PAYMENT_PROVIDER } from './payment-provider';
import { RazorpayProvider } from './razorpay.provider';

/**
 * The single place that binds `PAYMENT_PROVIDER` to the Razorpay adapter, so one instance is shared
 * by checkout, subscriptions and webhooks. The adapter reads credentials lazily, so the API boots
 * without Razorpay variables.
 */
@Module({
  providers: [RazorpayProvider, { provide: PAYMENT_PROVIDER, useExisting: RazorpayProvider }],
  exports: [PAYMENT_PROVIDER],
})
export class PaymentProviderModule {}
